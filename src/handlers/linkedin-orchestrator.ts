import { randomUUID } from 'node:crypto';
import { limits, type LinkedInPacing } from '../../config/limits';
import { LINKEDIN_GEO, linkedinSearches, scrapedSearches, type LinkedInSearch } from '../../config/linkedin-searches';
import { sources } from '../../config/sources';
import { PROCESSING_FAILED, processJobs, windowStart, type PipelineStats } from '../core/pipeline';
import { dynamoSeenStore, type SeenStore } from '../data/seen';
import { getSettings } from '../data/settings';
import { putTextNotification } from '../data/outbox';
import { getTransportState, saveTransportState } from '../data/transport';
import { acquireLock, getSourceState, recordRun, releaseLock, saveSourceState, type RunSummary } from '../data/sources';
import { logger } from '../lib/logger';
import { cairoClock } from '../lib/time';
import { withUsage } from '../lib/usage';
import { notifyBreakerTransition } from '../notifications/breaker-alert';
import { escapeHtml } from '../notifications/formatting';
import { applyOutcome, isBlocked, type BreakerState } from '../scraping/circuit-breaker';
import type { ExternalJob } from '../sources/contract';
import { runSearchCycle, summarize, type CycleResult } from '../sources/linkedin/orchestrator';
import { configuredTransports, linkedinHostBreaker, linkedinProvider, type EnrichResult, type LinkedInSearchProvider } from '../sources/linkedin/provider';
import {
  cycleSignal,
  initialTransport,
  nextTransport,
  pickTransport,
  TRANSPORT_LABELS,
  type Transport,
  type TransportState,
  type TransportSwitch,
} from '../sources/linkedin/transport';

const policy = sources['linkedin-search'];
const LOCK = 'source:linkedin-search';

export interface OrchestratorDeps {
  provider: (cycleId: string, transport: Transport) => LinkedInSearchProvider | undefined | Promise<LinkedInSearchProvider | undefined>;
  nowMs: () => number;
  /** Jobs processed in an earlier cycle (only new ones go through the pipeline). */
  seen: Pick<SeenStore, 'unseen' | 'markSeen'>;
  /** linkedin.com's host breaker for a transport: while it cools down, that transport waits. */
  hostBreaker: (transport: Transport) => Promise<BreakerState | undefined>;
  /** The automatic transport chain: what is configured, and where the chain stands. */
  transports: {
    available: (nowMs: number) => Promise<Transport[]>;
    load: () => Promise<TransportState | undefined>;
    save: (state: TransportState) => Promise<void>;
  };
  /** Tells the owner (Telegram) when the chain moves to another transport. */
  notify: (dedupeKey: string, text: string, nowMs: number) => Promise<unknown>;
}

const defaultDeps: OrchestratorDeps = {
  provider: linkedinProvider,
  nowMs: Date.now,
  seen: dynamoSeenStore,
  hostBreaker: linkedinHostBreaker,
  transports: {
    available: configuredTransports,
    load: () => getTransportState(policy.id),
    save: (state) => saveTransportState(policy.id, state),
  },
  notify: putTextNotification,
};

/** How often a search runs, from its date-posted window. */
export function searchIntervalMs(search: LinkedInSearch, pacing: LinkedInPacing = limits.linkedinSearch.pacing.direct): number {
  const intervals = pacing.searchIntervalMinutes[isEgyptSearch(search) ? 'egypt' : 'other'];
  return intervals[search.datePosted ?? 'any'] * 60_000;
}

/** Egypt searches first: any workplace qualifies there, so their jobs need no job page. */
export function isEgyptSearch(search: LinkedInSearch): boolean {
  return search.geoId === LINKEDIN_GEO.egypt || search.location?.trim().toLowerCase() === 'egypt';
}

/**
 * The searches due this cycle (interval elapsed, less `dueSlackMs`): Egypt searches
 * first, then the most overdue (never-run ones first, then shorter intervals), at most
 * the pacing's `maxSearchesPerCycle`. `lastRun` holds each search's last completed run (epoch ms) by ID.
 */
export function dueSearches(
  searches: readonly LinkedInSearch[],
  lastRun: Readonly<Record<string, string | number>>,
  nowMs: number,
  pacing: LinkedInPacing = limits.linkedinSearch.pacing.direct,
): LinkedInSearch[] {
  const elapsed = (s: LinkedInSearch) => {
    const last = Number(lastRun[s.id]);
    return Number.isFinite(last) && last > 0 ? nowMs - last : Number.POSITIVE_INFINITY;
  };
  // Explicit comparison: two never-run searches both have an infinite ratio (∞ − ∞ is NaN).
  const descending = (a: number, b: number) => (a === b ? 0 : a > b ? -1 : 1);
  return searches
    .map((search, index) => {
      const interval = searchIntervalMs(search, pacing);
      const since = elapsed(search);
      return { search, index, interval, elapsed: since, overdue: since / interval, egypt: isEgyptSearch(search) };
    })
    .filter((s) => s.elapsed >= s.interval - limits.linkedinSearch.dueSlackMs)
    .sort((a, b) => Number(b.egypt) - Number(a.egypt) || descending(a.overdue, b.overdue) || a.interval - b.interval || a.index - b.index)
    .slice(0, pacing.maxSearchesPerCycle)
    .map(({ search }) => search);
}

/** The configured transports; on a settings error, direct only (and the error is logged). */
async function availableTransports(deps: OrchestratorDeps, nowMs: number): Promise<Transport[]> {
  try {
    return await deps.transports.available(nowMs);
  } catch (err) {
    logger.error('linkedin transport settings unreadable; using direct only', { error: err });
    return ['direct'];
  }
}

/** Saves the chain state; tells the owner when it moved to another transport. */
async function recordTransport(deps: OrchestratorDeps, before: TransportState, after: TransportState, switched: TransportSwitch | undefined, nowMs: number): Promise<void> {
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (changed) await deps.transports.save(after).catch((err: unknown) => logger.warn('linkedin transport state not saved', { error: err }));
  if (!switched) return;
  logger.info('linkedin transport switched', { ...switched });
  const text = `🔀 <b>LinkedIn searches</b> now go ${TRANSPORT_LABELS[switched.to] === 'direct' ? 'direct (free)' : `through the ${TRANSPORT_LABELS[switched.to]}`}: ${escapeHtml(switched.reason)}.`;
  await deps.notify(`linkedin-transport:${switched.to}:${nowMs}`, text, nowMs).catch((err: unknown) => logger.warn('transport switch notice failed', { error: err }));
}

/**
 * Tells the owner when this cycle left linkedin.com refused for `banAlertMinMs` or more
 * (a long cooldown, or a manual-review pause). Checked right after the cycle, when the
 * cooldown has just been set; the outbox dedupe key (transport + cooldown end) sends one
 * message per ban, never one per cycle.
 */
async function alertLongBan(deps: OrchestratorDeps, transport: Transport, nowMs: number): Promise<void> {
  const host = await deps.hostBreaker(transport).catch(() => undefined);
  if (!host || !isBlocked(host, nowMs)) return;
  const paused = host.status === 'MANUAL_REVIEW' || host.status === 'UNAVAILABLE';
  // One minute of slack: the cooldown was set seconds ago, inside this cycle.
  const long = host.cooldownUntil !== undefined && host.cooldownUntil - nowMs >= limits.linkedinSearch.banAlertMinMs - 60_000;
  if (!paused && !long) return;
  const via = transport === 'direct' ? '' : ` through the ${TRANSPORT_LABELS[transport]}`;
  const text = paused
    ? `⛔ <b>LinkedIn searches</b> are paused${via}: ${escapeHtml(host.pausedReason ?? host.status)}. They stay off until you check and send /resume linkedin-search.`
    : `⛔ <b>LinkedIn</b> keeps refusing the bot${via} (${host.consecutive429}× in a row): searches pause until <b>${cairoClock(host.cooldownUntil!)}</b> Cairo, then resume by themselves.`;
  const key = `linkedin-ban:${transport}:${paused ? `paused:${host.pausedAt ?? ''}` : host.cooldownUntil}`;
  await deps.notify(key, text, nowMs).catch((err: unknown) => logger.warn('linkedin ban alert failed', { error: err }));
}

/** The DEFERRED reason while a transport's linkedin.com breaker blocks requests. */
function hostDeferral(host: BreakerState, transport: Transport): string {
  const until = host.cooldownUntil !== undefined ? ` until ${cairoClock(host.cooldownUntil)} Cairo` : '';
  const via = transport === 'direct' ? '' : ` (${TRANSPORT_LABELS[transport]})`;
  return `linkedin.com${via} ${host.status === 'COOLDOWN' ? `rate limit (${host.consecutive429}× in a row): cooling down` : `${host.status}${host.pausedReason ? `: ${host.pausedReason}` : ''}`}${until}`;
}

/** Last-run times after this cycle: searches that completed (any result) are stamped. */
function nextLastRun(previous: Readonly<Record<string, string | number>>, result: CycleResult, startedAt: number): Record<string, number> {
  const known = new Set(linkedinSearches.map((s) => s.id));
  const next: Record<string, number> = {};
  for (const [id, at] of Object.entries(previous)) if (known.has(id) && Number.isFinite(Number(at))) next[id] = Number(at);
  for (const o of result.outcomes) if (o.status === 'SUCCESS' || o.status === 'NO_RESULTS') next[o.id] = startedAt;
  return next;
}

function runStatus(result: CycleResult): RunSummary['status'] {
  return result.outcomes.some((o) => o.status === 'SUCCESS' || o.status === 'NO_RESULTS') ? 'SUCCESS' : 'FAILED';
}

/** Reason to pause the source for review: an unreadable page, or too many unreadable cards. */
function contentProblem(result: CycleResult): string | undefined {
  const unparseable = result.outcomes.find((o) => o.status === 'UNPARSEABLE');
  if (unparseable) return unparseable.detail ?? 'results page not understood';
  const malformed = result.malformed ?? 0;
  const total = (result.searched ?? 0) + malformed;
  if (total >= 10 && malformed / total > limits.linkedinSearch.maxMalformedRatio) return `${malformed}/${total} job cards unreadable`;
  return undefined;
}

/** Jobs among `jobs` not processed in an earlier cycle; on a store error, all of them. */
async function newJobsOnly(jobs: ExternalJob[], seen: OrchestratorDeps['seen']): Promise<ExternalJob[]> {
  if (jobs.length === 0) return [];
  try {
    const fresh = new Set(await seen.unseen(jobs.map((j) => j.sourceUrl)));
    return jobs.filter((j) => fresh.has(j.sourceUrl));
  } catch (err) {
    // The pipeline's own dedupe still prevents duplicate alerts.
    logger.warn('linkedin seen lookup failed; processing all jobs', { error: err });
    return jobs;
  }
}

/**
 * One 3-minute cycle over the saved LinkedIn searches that are due (one schedule, one
 * invocation). Overlapping cycles are prevented with a lease. Only jobs not seen in an
 * earlier cycle are completed with their job page and go through the pipeline; searches
 * that fail or miss the deadline stay due and run again next cycle.
 */
export async function runCycle(deps: OrchestratorDeps = defaultDeps): Promise<RunSummary | undefined> {
  const startedAt = deps.nowMs();
  const cycleId = randomUUID();
  const leaseMs = limits.linkedinSearch.cycleMinutes * 60_000 - 10_000;
  if (!(await acquireLock(LOCK, cycleId, startedAt, leaseMs))) {
    logger.info('linkedin cycle skipped: previous cycle still running', { cycleId });
    return undefined;
  }
  let run: RunSummary | undefined;
  const summaryOf = (status: RunSummary['status'], detail: string, stats?: Partial<PipelineStats>, extra?: Partial<RunSummary>): RunSummary => ({
    runId: cycleId,
    startedAt: new Date(startedAt).toISOString(),
    status,
    found: stats?.found ?? 0,
    kept: stats?.kept ?? 0,
    alerts: stats?.alerts ?? 0,
    digest: stats?.digest ?? 0,
    duplicates: stats?.duplicates ?? 0,
    malformed: stats?.malformed ?? 0,
    durationMs: deps.nowMs() - startedAt,
    detail,
    ...extra,
  });
  try {
    const state = await getSourceState(policy.id);
    // Paused for review (e.g. LinkedIn changed its page layout): nothing runs until /resume.
    if (isBlocked(state.breaker, startedAt)) {
      run = summaryOf('DEFERRED', `breaker ${state.breaker.status}${state.breaker.pausedReason ? `: ${state.breaker.pausedReason}` : ''}`);
      return run;
    }
    // The transport chain: the cheapest configured transport that works (transport.ts).
    const available = await availableTransports(deps, startedAt);
    const before = (await deps.transports.load().catch(() => undefined)) ?? initialTransport(startedAt);
    let { transport, probing } = pickTransport(before, available, startedAt);
    // A transport cooling down after rate limits waits; a probe of the cheapest one that is
    // still cooling down simply does not happen this cycle.
    let host = await deps.hostBreaker(transport);
    if (probing && host && isBlocked(host, startedAt)) {
      ({ transport } = pickTransport({ ...before, lastProbeAt: startedAt }, available, startedAt));
      probing = false;
      host = await deps.hostBreaker(transport);
    }
    if (host && isBlocked(host, startedAt)) {
      run = summaryOf('DEFERRED', hostDeferral(host, transport));
      return run;
    }
    // The provider decides the pace (direct, or harder through a proxy), so it comes first.
    // A provider that cannot be built (e.g. an unreadable proxy setting or list) counts as a
    // refused cycle for its transport, so the chain moves on; the run records why.
    let provider: LinkedInSearchProvider | undefined;
    try {
      provider = await deps.provider(cycleId, transport);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error('linkedin provider unavailable', { cycleId, transport, error: err });
      const next = nextTransport(before, transport, probing, 'refused', available, startedAt);
      await recordTransport(deps, before, next.state, next.switched, deps.nowMs());
      run = summaryOf('FAILED', `LinkedIn provider unavailable (${TRANSPORT_LABELS[transport]}): ${reason.slice(0, 200)}`);
      return run;
    }
    const lastRun = state.cursor ?? {};
    const due = dueSearches(scrapedSearches, lastRun, startedAt, provider?.pacing);
    if (due.length === 0) {
      run = summaryOf('SKIPPED', 'no search due');
      return run;
    }
    const finishTransport = async (result: Pick<CycleResult, 'outcomes'>) => {
      const next = nextTransport(before, transport, probing, cycleSignal(result), available, startedAt);
      await recordTransport(deps, before, next.state, next.switched, deps.nowMs());
    };

    const result = await runSearchCycle(due, provider, {
      concurrency: limits.linkedinSearch.concurrency,
      deadlineMs: startedAt + limits.linkedinSearch.deadlineMs,
      maxRetries: limits.linkedinSearch.maxRetries,
      backoffBaseMs: limits.linkedinSearch.backoffBaseMs,
      // The deadline is computed from this clock, so the cycle must use the same one.
      now: deps.nowMs,
    });

    // Only jobs not processed before: completed with their job page, then the pipeline.
    const fresh = await newJobsOnly(result.jobs, deps.seen);
    let enriched: EnrichResult = { jobs: fresh, fetched: 0, failed: 0 };
    const detailBudgetMs = startedAt + limits.linkedinSearch.detailDeadlineMs - deps.nowMs();
    if (provider?.enrich && fresh.length > 0 && detailBudgetMs > 0) {
      enriched = await provider.enrich(fresh, AbortSignal.timeout(detailBudgetMs));
    }

    const bootstrapped = Boolean(state.bootstrappedAt);
    let stats: PipelineStats | undefined;
    const failed = new Set<string>();
    if (enriched.jobs.length > 0) {
      stats = await processJobs(enriched.jobs, {
        policy,
        settings: await getSettings(),
        bootstrapped,
        sinceMs: windowStart(bootstrapped, state.watermark, startedAt),
        nowMs: startedAt,
        onOutcome: (o) => {
          if (o.explanation === PROCESSING_FAILED) failed.add(o.sourceJobId);
        },
      });
      // Remember processed jobs; ones that failed to store stay new and are retried.
      const done = enriched.jobs.filter((j) => !failed.has(j.sourceJobId)).map((j) => j.sourceUrl);
      if (done.length > 0) await deps.seen.markSeen(done, deps.nowMs()).catch((err: unknown) => logger.warn('linkedin markSeen failed', { error: err }));
    }

    await finishTransport(result);
    await alertLongBan(deps, transport, deps.nowMs());
    const counts = summarize(result.outcomes);
    const status = runStatus(result);
    const problem = contentProblem(result);
    let breaker = state.breaker;
    if (problem) {
      const applied = applyOutcome(state.breaker, { type: 'BAD_CONTENT', detail: problem }, deps.nowMs());
      breaker = applied.state;
      if (applied.transition) await notifyBreakerTransition(policy.name, applied.transition, deps.nowMs());
      logger.warn('linkedin results not understood; source paused for review', { cycleId, problem });
    }
    const pipeline = { ...(stats ?? {}), malformed: (stats?.malformed ?? 0) + (result.malformed ?? 0), duplicates: (stats?.duplicates ?? 0) + result.duplicates };
    const parts = [
      `${result.outcomes.length} due searches: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}`,
      `${result.searched ?? 0} cards, ${result.jobs.length} jobs, ${fresh.length} new`,
      enriched.fetched + enriched.failed > 0 ? `${enriched.fetched} descriptions${enriched.failed ? ` (${enriched.failed} failed)` : ''}` : undefined,
      (result.malformed ?? 0) > 0 ? `${result.malformed} unreadable cards` : undefined,
      enriched.stoppedBy ? `details stopped: ${enriched.stoppedBy}` : undefined,
      problem ? `paused: ${problem}` : undefined,
    ].filter(Boolean);
    run = summaryOf(status, `${parts.join(' | ')}${result.provider ? ` via ${result.provider}` : ''}`, pipeline, { outcomes: result.outcomes });
    await saveSourceState(
      policy.id,
      {
        breaker,
        success: status === 'SUCCESS' && !problem,
        changed: (stats?.stored ?? 0) > 0,
        watermark: status === 'SUCCESS' ? startedAt : undefined,
        bootstrappedAt: status === 'SUCCESS' && !bootstrapped ? new Date(startedAt).toISOString() : undefined,
        matched: status === 'SUCCESS' ? (stats?.kept ?? 0) : undefined,
        cursor: nextLastRun(lastRun, result, startedAt),
        run,
      },
      deps.nowMs(),
    );
    logger.info('linkedin cycle complete', {
      cycleId,
      status,
      counts,
      due: due.length,
      cards: result.searched,
      jobs: result.jobs.length,
      new: fresh.length,
      // Not `descriptions`: the logger redacts keys that look like job text.
      jobPages: enriched.fetched,
      malformed: result.malformed,
      durationMs: run.durationMs,
    });
    return run;
  } finally {
    if (run) await recordRun(policy.id, run, deps.nowMs()).catch((err: unknown) => logger.warn('recordRun failed', { error: err }));
    await releaseLock(LOCK, cycleId);
  }
}

async function handle(): Promise<RunSummary | undefined> {
  return runCycle();
}

/** §9: usage counters are flushed once per invocation. */
export const handler = withUsage(handle);
