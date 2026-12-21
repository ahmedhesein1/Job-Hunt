/**
 * One scheduled run over the Indeed inbox: drop cards outside the Indeed filter, run the
 * rest through the shared pipeline and delete the rows it finished with. A card that
 * failed while being stored keeps its row for the next run. An empty inbox records no
 * run, so /status shows when the browser job last delivered cards. The first batch is
 * stored without alerts, with one "connected" message.
 */
import { randomUUID } from 'node:crypto';
import { limits } from '../../../config/limits';
import { sources } from '../../../config/sources';
import { PROCESSING_FAILED, processJobs, type PipelineStats } from '../../core/pipeline';
import { deleteIndeedInboxRow, listIndeedInbox, type IndeedInboxRow, type IndeedInboxWrite } from '../../data/indeed-inbox';
import { putTextNotification } from '../../data/outbox';
import { getSettings } from '../../data/settings';
import { acquireLock, getSourceState, recordRun, releaseLock, saveSourceState, type RunSummary } from '../../data/sources';
import { logger } from '../../lib/logger';
import { DAY_MS, iso } from '../../lib/time';
import { escapeHtml } from '../../notifications/formatting';
import type { ExternalJob } from '../contract';
import { indeedCardToExternalJob, indeedFilterReason, indeedJobId, parseIndeedCard, type OkIndeedCapture } from './cards';

const policy = sources.indeed;
const LOCK = 'source:indeed';

export interface InboxDeps {
  listIndeedInbox: typeof listIndeedInbox;
  deleteIndeedInboxRow: typeof deleteIndeedInboxRow;
  processJobs: typeof processJobs;
  getSettings: typeof getSettings;
  getSourceState: typeof getSourceState;
  saveSourceState: typeof saveSourceState;
  recordRun: typeof recordRun;
  acquireLock: typeof acquireLock;
  releaseLock: typeof releaseLock;
  putTextNotification: typeof putTextNotification;
}

const defaultDeps: InboxDeps = {
  listIndeedInbox,
  deleteIndeedInboxRow,
  processJobs,
  getSettings,
  getSourceState,
  saveSourceState,
  recordRun,
  acquireLock,
  releaseLock,
  putTextNotification,
};

export function inboxRowsFromCaptures(captures: readonly OkIndeedCapture[]): IndeedInboxWrite[] {
  const rows = new Map<string, IndeedInboxWrite>();
  for (const capture of captures) {
    for (const card of capture.cards) {
      const sourceJobId = indeedJobId(card);
      const existing = rows.get(sourceJobId);
      if (!existing) {
        rows.set(sourceJobId, { sourceJobId, queries: [capture.query], capturedAt: capture.capturedAtMs, card });
        continue;
      }
      if (!existing.queries.includes(capture.query)) existing.queries.push(capture.query);
      if (capture.capturedAtMs > existing.capturedAt) {
        existing.card = card;
        existing.capturedAt = capture.capturedAtMs;
      }
    }
  }
  return [...rows.values()];
}

interface Sorted {
  jobs: ExternalJob[];
  malformed: number;
  filtered: number;
}

function sortRows(rows: readonly IndeedInboxRow[]): Sorted {
  const sorted: Sorted = { jobs: [], malformed: 0, filtered: 0 };
  for (const row of rows) {
    const card = parseIndeedCard(row.card);
    if (!card || indeedJobId(card) !== row.sourceJobId) {
      sorted.malformed += 1;
      continue;
    }
    if (indeedFilterReason(card) !== undefined) {
      sorted.filtered += 1;
      continue;
    }
    sorted.jobs.push(indeedCardToExternalJob(card, row.queries));
  }
  return sorted;
}

function summary(runId: string, startedAt: number, stats: PipelineStats, detail: string): RunSummary {
  return {
    runId,
    startedAt: iso(startedAt),
    status: 'SUCCESS',
    found: stats.found,
    kept: stats.kept,
    alerts: stats.alerts,
    digest: stats.digest,
    duplicates: stats.duplicates,
    malformed: stats.malformed,
    durationMs: Date.now() - startedAt,
    detail,
  };
}

export async function processIndeedInbox(nowMs: number, deps: InboxDeps = defaultDeps): Promise<RunSummary | undefined> {
  if (!policy.enabled) return undefined;
  const runId = randomUUID();
  if (!(await deps.acquireLock(LOCK, runId, nowMs))) {
    logger.info('indeed inbox run already in progress');
    return undefined;
  }
  try {
    const rows = await deps.listIndeedInbox(limits.indeed.maxRowsPerRun);
    if (rows.length === 0) return undefined;

    const state = await deps.getSourceState(policy.id);
    const bootstrapped = Boolean(state.bootstrappedAt);
    const { jobs, malformed, filtered } = sortRows(rows);
    const settings = await deps.getSettings();
    const failed = new Set<string>();
    const stats = await deps.processJobs(jobs, {
      policy,
      settings,
      bootstrapped,
      sinceMs: nowMs - limits.indeed.maxAgeDays * DAY_MS,
      nowMs,
      onOutcome: (outcome) => {
        if (outcome.explanation === PROCESSING_FAILED) failed.add(outcome.sourceJobId);
      },
    });
    stats.malformed += malformed;

    for (const row of rows) {
      if (!failed.has(row.sourceJobId)) await deps.deleteIndeedInboxRow(row);
    }

    const run = summary(runId, nowMs, stats, `${rows.length} inbox row(s): ${filtered} outside the Indeed filter, ${failed.size} kept for retry`);
    await deps.saveSourceState(
      policy.id,
      { breaker: state.breaker, success: true, changed: stats.stored > 0, bootstrappedAt: bootstrapped ? undefined : iso(nowMs), matched: stats.kept, run },
      Date.now(),
    );
    await deps.recordRun(policy.id, run, Date.now()).catch((err: unknown) => logger.warn('recordRun failed', { error: err }));

    if (!bootstrapped) {
      await deps.putTextNotification(
        `bootstrap:${policy.id}`,
        `🔌 <b>${escapeHtml(policy.name)}</b> connected: ${stats.stored} matching job${stats.stored === 1 ? '' : 's'} stored. Use /top to see them. New matches will alert from now on.`,
        Date.now(),
      );
    }
    logger.info('indeed inbox processed', { rows: rows.length, filtered, malformed, stored: stats.stored, alerts: stats.alerts, retry: failed.size });
    return run;
  } finally {
    await deps.releaseLock(LOCK, runId);
  }
}
