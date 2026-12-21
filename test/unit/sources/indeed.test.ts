/**
 * The fixture pages were captured from eg.indeed.com on 2026-12-21 by
 * scripts/indeed-extract.js; NOW is shortly after, outside quiet hours. Four jobs are in
 * both searches, and the two jobs that pass the filter and the profile are older than
 * the 72 h alert window, so they are stored for /top without an alert.
 */
import { describe, expect, it, vi } from 'vitest';
import { canonicalizeUrl } from '../../../src/core/url';
import { PROCESSING_FAILED, processJobs, type PipelineContext } from '../../../src/core/pipeline';
import type { IndeedInboxRow } from '../../../src/data/indeed-inbox';
import { defaultSettings } from '../../../src/data/settings';
import { toSourceState } from '../../../src/data/sources';
import {
  indeedCardToExternalJob,
  indeedFilterReason,
  indeedJobId,
  indeedJobUrl,
  parseIndeedCapture,
  parseIndeedCard,
  parseIndeedSalary,
  type IndeedCard,
} from '../../../src/sources/indeed/cards';
import { inboxRowsFromCaptures, processIndeedInbox, type InboxDeps } from '../../../src/sources/indeed/inbox';
import { FakeStore } from '../../helpers/fake-store';
import { fixtureJson } from '../../helpers/fixtures';

const CAPTURES = fixtureJson<unknown[]>('indeed-captures-2026-12-21.json');
const NOW = Date.parse('2026-12-21T14:20:00Z');

function okCapture(index: number) {
  const capture = parseIndeedCapture(CAPTURES[index]);
  if (capture.status !== 'ok') throw new Error(`fixture capture ${index} is ${capture.status}`);
  return capture;
}

const allCards = () => [...okCapture(0).cards, ...okCapture(1).cards];

function card(overrides: Partial<IndeedCard> = {}): IndeedCard {
  return {
    title: 'Backend Developer (Node.js)',
    company: 'Acme',
    location: 'Cairo',
    country: 'EG',
    remote: false,
    snippet: 'Build Node.js and NestJS services.',
    createdAtMs: NOW - 2 * 60 * 60 * 1000,
    jobTypes: ['Full-time'],
    easyApply: true,
    ...overrides,
  };
}

describe('Indeed captures', () => {
  it('reads every card of both real result pages', () => {
    // Arrange / Act
    const [software, backend] = [okCapture(0), okCapture(1)];

    // Assert
    expect(software).toMatchObject({ query: 'software engineer', malformed: 0, expired: 0 });
    expect(backend).toMatchObject({ query: 'backend developer', malformed: 0, expired: 0 });
    expect(software.cards).toHaveLength(15);
    expect(backend.cards).toHaveLength(15);
    expect(software.cards.find((c) => c.company === 'Nerva')).toEqual({
      title: 'Full-stack Software Engineer',
      company: 'Nerva',
      location: 'Alexandria',
      country: 'EG',
      remote: false,
      snippet: expect.stringContaining('software development best practices') as string,
      createdAtMs: 1797520714564,
      salary: 'From EGP 25,000 a month',
      jobTypes: ['Full-time', 'Contract'],
      easyApply: true,
    });
  });

  it('accepts only the searches in config/indeed.ts', () => {
    const capture = { ...(CAPTURES[0] as object), query: 'frontend developer' };
    expect(parseIndeedCapture(capture)).toEqual({ status: 'invalid', reason: 'search "frontend developer" in "egypt" is not in config/indeed.ts' });
  });

  it('rejects a capture with more cards than one results page holds', () => {
    const capture = { ...(CAPTURES[0] as object), cards: Array.from({ length: 101 }, () => ({})) };
    expect(parseIndeedCapture(capture).status).toBe('invalid');
  });

  it('reports a page without job cards (security check) as no results', () => {
    expect(parseIndeedCapture({ status: 'no-results', pageTitle: 'Security Check - Indeed.com' })).toEqual({ status: 'no-results', pageTitle: 'Security Check - Indeed.com' });
  });

  it('drops expired cards and counts unreadable ones', () => {
    const base = CAPTURES[0] as { cards: object[] };
    const capture = { ...base, cards: [{ ...base.cards[0], expired: true }, { ...base.cards[1], title: '' }, base.cards[2]] };
    const parsed = parseIndeedCapture(capture);
    expect(parsed).toMatchObject({ status: 'ok', expired: 1, malformed: 1 });
    expect(parsed.status === 'ok' && parsed.cards.map((c) => c.company)).toEqual(['Globant']);
  });

  it('rejects cards without an index time', () => {
    expect(parseIndeedCard({ title: 'Backend Developer', company: 'Acme' })).toBeUndefined();
  });
});

describe('Indeed job identity and links', () => {
  it('gives the same job the same ID in both searches', () => {
    const fromSoftware = okCapture(0).cards.find((c) => c.company === 'Nerva')!;
    const fromBackend = okCapture(1).cards.find((c) => c.company === 'Nerva')!;
    expect(indeedJobId(fromSoftware)).toBe(indeedJobId(fromBackend));
  });

  it('tells apart two postings with the same title and company', () => {
    expect(indeedJobId(card())).not.toBe(indeedJobId(card({ createdAtMs: card().createdAtMs + 1 })));
  });

  it('links each job to its own Indeed search, which canonicalisation keeps distinct', () => {
    const a = card();
    const b = card({ company: 'Other Co' });
    expect(indeedJobUrl(a)).toBe('https://eg.indeed.com/jobs?q=Backend+Developer+%28Node.js%29+Acme&l=Cairo');
    expect(canonicalizeUrl(indeedJobUrl(a))).not.toBe(canonicalizeUrl(indeedJobUrl(b)));
  });
});

describe('Indeed filter', () => {
  it('keeps only software engineer and backend roles in Egypt from the real pages', () => {
    const kept = [...new Set(allCards().filter((c) => indeedFilterReason(c) === undefined).map((c) => `${c.title} · ${c.company}`))];
    expect(kept.sort()).toEqual(
      [
        'Full-stack Software Engineer · Nerva',
        'Software Development Engineer · Siemens',
        '2027 Software Dev Engineer Intern - Cairo, Egypt · Payfort Egypt LLC',
        'Senior Software Developer (PHP/Laravel) · Uniparticle',
      ].sort(),
    );
  });

  it('drops a role outside Egypt and a title that names none of the roles', () => {
    expect(indeedFilterReason(card({ country: 'AE' }))).toBe('not in EG');
    expect(indeedFilterReason(card({ title: 'SW QA Engineer' }))).toBe('title names none of the Indeed roles');
    expect(indeedFilterReason(card({ title: 'Back-End Engineer' }))).toBeUndefined();
  });
});

describe('Indeed salary text', () => {
  it.each([
    ['From EGP 25,000 a month', { min: 25000, currency: 'EGP', period: 'month' }],
    ['Up to EGP 40,000 a month', { max: 40000, currency: 'EGP', period: 'month' }],
    ['EGP 20,000 - EGP 30,000 a month', { min: 20000, max: 30000, currency: 'EGP', period: 'month' }],
    ['$1,500 a month', { min: 1500, max: 1500, currency: 'USD', period: 'month' }],
  ])('reads "%s"', (text, expected) => {
    expect(parseIndeedSalary(text)).toEqual({ ...expected, origin: 'Indeed' });
  });

  it('ignores text without an amount, currency or period', () => {
    expect(parseIndeedSalary('Competitive')).toBeUndefined();
    expect(parseIndeedSalary('EGP 25,000')).toBeUndefined();
  });
});

describe('Indeed card → pipeline', () => {
  it('maps a card onto the source contract', () => {
    const job = indeedCardToExternalJob(card({ salary: 'From EGP 25,000 a month' }), ['backend developer']);
    expect(job).toMatchObject({
      sourceId: 'indeed',
      sourceJobId: indeedJobId(card()),
      countryCode: 'EG',
      remote: false,
      descriptionIsHtml: false,
      applyUrl: indeedJobUrl(card()),
      sourceUrl: indeedJobUrl(card()),
      publishedAt: new Date(card().createdAtMs).toISOString(),
      salary: { min: 25000, currency: 'EGP', period: 'month', origin: 'Indeed' },
      employmentType: 'Full-time',
      via: 'Indeed (Easily apply)',
      matchedSearches: ['backend developer'],
    });
  });
});

describe('Indeed captures → inbox rows', () => {
  it('writes a job both searches returned once, with both queries and its latest capture', () => {
    // Arrange
    const captures = [okCapture(0), okCapture(1)];

    // Act
    const rows = inboxRowsFromCaptures(captures);

    // Assert
    expect(rows).toHaveLength(26);
    expect(new Set(rows.map((r) => r.sourceJobId)).size).toBe(26);
    expect(rows.filter((r) => r.queries.length === 2).map((r) => r.card.company).sort()).toEqual(['Advansys', 'FlairsTech', 'Nerva', 'Payfort Egypt LLC']);
    const nerva = rows.find((r) => r.card.company === 'Nerva');
    expect(nerva).toMatchObject({ queries: ['software engineer', 'backend developer'], capturedAt: captures[1]!.capturedAtMs });
    expect(nerva?.card.snippet).toBe(captures[1]!.cards.find((c) => c.company === 'Nerva')?.snippet);
  });
});

function row(c: IndeedCard, overrides: Partial<IndeedInboxRow> = {}): IndeedInboxRow {
  return { sk: `JOB#${indeedJobId(c)}`, sourceJobId: indeedJobId(c), queries: ['backend developer'], capturedAt: NOW - 60_000, card: c, ...overrides };
}

function inboxDeps(rows: IndeedInboxRow[], options: { bootstrapped?: boolean; store?: FakeStore; locked?: boolean } = {}) {
  const store = options.store ?? new FakeStore();
  const deps = {
    listIndeedInbox: vi.fn(async () => rows),
    deleteIndeedInboxRow: vi.fn(async () => undefined),
    processJobs: vi.fn((jobs: Parameters<typeof processJobs>[0], ctx: PipelineContext) => processJobs(jobs, ctx, store)),
    getSettings: vi.fn(async () => defaultSettings()),
    getSourceState: vi.fn(async (id: string) => toSourceState(id, options.bootstrapped ? { bootstrappedAt: '2026-12-20T00:00:00.000Z' } : undefined)),
    saveSourceState: vi.fn(async () => undefined),
    recordRun: vi.fn(async () => undefined),
    acquireLock: vi.fn(async () => !options.locked),
    releaseLock: vi.fn(async () => undefined),
    putTextNotification: vi.fn(async () => true),
  } satisfies InboxDeps;
  return { deps, store };
}

describe('process-indeed-inbox', () => {
  it('stores the first batch without alerting and says the source is connected', async () => {
    // Arrange
    const rows = [row(card())];
    const { deps, store } = inboxDeps(rows);

    // Act
    const run = await processIndeedInbox(NOW, deps);

    // Assert
    expect(run).toMatchObject({ status: 'SUCCESS', found: 1, kept: 1, alerts: 0 });
    expect(store.jobs.size).toBe(1);
    expect(store.outbox.size).toBe(0);
    expect(deps.putTextNotification).toHaveBeenCalledWith('bootstrap:indeed', expect.stringContaining('Indeed Egypt</b> connected: 1 matching job stored'), expect.any(Number));
    expect(deps.saveSourceState).toHaveBeenCalledWith('indeed', expect.objectContaining({ success: true, bootstrappedAt: new Date(NOW).toISOString() }), expect.any(Number));
    expect(deps.deleteIndeedInboxRow).toHaveBeenCalledWith(rows[0]);
    expect(deps.releaseLock).toHaveBeenCalledOnce();
  });

  it('alerts a fresh matching job once bootstrapped, and never twice', async () => {
    // Arrange
    const store = new FakeStore();
    const first = inboxDeps([row(card())], { bootstrapped: true, store });
    const again = inboxDeps([row(card(), { capturedAt: NOW })], { bootstrapped: true, store });

    // Act
    const run = await processIndeedInbox(NOW, first.deps);
    const rerun = await processIndeedInbox(NOW + 600_000, again.deps);

    // Assert
    expect(run).toMatchObject({ alerts: 1 });
    expect(rerun).toMatchObject({ alerts: 0, duplicates: 1 });
    expect(store.outbox.size).toBe(1);
    expect(first.deps.putTextNotification).not.toHaveBeenCalled();
  });

  it('drops cards outside the Indeed filter before the pipeline and deletes their rows', async () => {
    // Arrange
    const qa = card({ title: 'SW QA Engineer' });
    const rows = [row(card()), row(qa)];
    const { deps } = inboxDeps(rows, { bootstrapped: true });

    // Act
    const run = await processIndeedInbox(NOW, deps);

    // Assert
    expect(deps.processJobs.mock.calls[0]?.[0].map((j) => j.title)).toEqual(['Backend Developer (Node.js)']);
    expect(run?.detail).toBe('2 inbox row(s): 1 outside the Indeed filter, 0 kept for retry');
    expect(deps.deleteIndeedInboxRow).toHaveBeenCalledTimes(2);
  });

  it('treats a row whose key does not match its card as malformed and deletes it', async () => {
    // Arrange
    const rows = [row(card(), { sourceJobId: 'not-the-card' })];
    const { deps } = inboxDeps(rows, { bootstrapped: true });

    // Act
    const run = await processIndeedInbox(NOW, deps);

    // Assert
    expect(run).toMatchObject({ found: 0, malformed: 1 });
    expect(deps.deleteIndeedInboxRow).toHaveBeenCalledWith(rows[0]);
  });

  it('keeps the row of a job that failed while being stored', async () => {
    // Arrange
    const ok = card();
    const failing = card({ company: 'Throttled Co' });
    const rows = [row(ok), row(failing)];
    const { deps } = inboxDeps(rows, { bootstrapped: true });
    deps.processJobs.mockImplementationOnce(async (jobs, ctx) => {
      for (const job of jobs) {
        ctx.onOutcome?.({ sourceJobId: job.sourceJobId, title: job.title, company: job.company, ...(job.company === 'Throttled Co' ? { result: 'malformed', explanation: PROCESSING_FAILED } : { result: 'stored' }) });
      }
      return { found: 2, kept: 1, stored: 1, alerts: 0, digest: 0, duplicates: 0, malformed: 1, rejected: 0, outOfWindow: 0, boardCandidates: [] };
    });

    // Act
    const run = await processIndeedInbox(NOW, deps);

    // Assert
    expect(deps.deleteIndeedInboxRow).toHaveBeenCalledOnce();
    expect(deps.deleteIndeedInboxRow).toHaveBeenCalledWith(rows[0]);
    expect(run?.detail).toBe('2 inbox row(s): 0 outside the Indeed filter, 1 kept for retry');
  });

  it('records nothing when the inbox is empty', async () => {
    // Arrange
    const { deps } = inboxDeps([]);

    // Act
    const run = await processIndeedInbox(NOW, deps);

    // Assert
    expect(run).toBeUndefined();
    expect(deps.getSourceState).not.toHaveBeenCalled();
    expect(deps.recordRun).not.toHaveBeenCalled();
    expect(deps.releaseLock).toHaveBeenCalledOnce();
  });

  it('leaves the inbox alone while another run holds the lock', async () => {
    // Arrange
    const { deps } = inboxDeps([row(card())], { locked: true });

    // Act
    const run = await processIndeedInbox(NOW, deps);

    // Assert
    expect(run).toBeUndefined();
    expect(deps.listIndeedInbox).not.toHaveBeenCalled();
    expect(deps.releaseLock).not.toHaveBeenCalled();
  });

  it('runs the real pages through the filter and the search profile', async () => {
    // Arrange
    const byId = new Map(allCards().map((c) => [indeedJobId(c), c]));
    const rows = [...byId.values()].map((c) => row(c, { capturedAt: NOW }));
    const outcomes: Array<{ title: string; result: string; delivery?: string | undefined }> = [];
    const { deps, store } = inboxDeps(rows, { bootstrapped: true });
    deps.processJobs.mockImplementationOnce((jobs, ctx) =>
      processJobs(jobs, { ...ctx, onOutcome: (o) => { outcomes.push({ title: o.title, result: o.result, delivery: o.delivery }); ctx.onOutcome?.(o); } }, store),
    );

    // Act
    const run = await processIndeedInbox(NOW, deps);

    // Assert
    expect(run?.detail).toBe(`${rows.length} inbox row(s): ${rows.length - 4} outside the Indeed filter, 0 kept for retry`);
    expect([...outcomes].sort((a, b) => a.title.localeCompare(b.title))).toEqual([
      { title: '2027 Software Dev Engineer Intern - Cairo, Egypt', result: 'rejected', delivery: undefined },
      { title: 'Full-stack Software Engineer', result: 'stored', delivery: 'NONE' },
      { title: 'Senior Software Developer (PHP/Laravel)', result: 'rejected', delivery: undefined },
      { title: 'Software Development Engineer', result: 'stored', delivery: 'NONE' },
    ]);
    expect(deps.deleteIndeedInboxRow).toHaveBeenCalledTimes(rows.length);
  });
});
