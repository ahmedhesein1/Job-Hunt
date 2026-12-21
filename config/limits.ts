/**
 * Every tunable number in one place. Source-specific policy (cadence, attribution,
 * allowed hosts) lives in config/sources.ts; these are cross-cutting limits.
 */
export const limits = {
  http: {
    /** §5.2: 15–20 s timeout */
    timeoutMs: 18_000,
    /** Default response-size cap for JSON APIs. */
    maxJsonBytes: 8 * 1024 * 1024,
    /** Cap for streamed XML feeds (each item is parsed incrementally). */
    maxStreamBytes: 40 * 1024 * 1024,
    maxRedirects: 3,
    /** §5.5: retry idempotent GET up to 3 times on 5xx/network errors. */
    maxTransientRetries: 3,
    /** §5.5: ~1 s, 2 s, 4 s plus jitter, strictly bounded. */
    backoffBaseMs: 1_000,
    backoffMaxMs: 8_000,
    /** Never honour a Retry-After longer than this without pausing for review. */
    maxRetryAfterMs: 24 * 60 * 60 * 1000,
  },
  domainGate: {
    /** §5.4: internal starting setting, not a claimed provider limit. */
    defaultMinGapMs: 1_500,
    leaseMs: 90_000,
    /** Max time a run waits for its *own* host spacing before deferring. */
    maxInlineWaitMs: 3_000,
  },
  breaker: {
    transientFailuresToOpen: 3,
    firstPauseMs: 60 * 60 * 1000,
    maxPauseMs: 24 * 60 * 60 * 1000,
    /** 429 cooldown when Retry-After is absent: 15 min, doubling. */
    rateLimitBaseCooldownMs: 15 * 60 * 1000,
    /** After this many consecutive 429s, reduce polling frequency and alert once. */
    rateLimitsBeforeSlowdown: 3,
    maxIntervalMultiplier: 8,
  },
  sync: {
    leaseMs: 5 * 60 * 1000,
    /** §8 step 8: reprocess the last 48 h to catch late edits/reordering. */
    watermarkOverlapMs: 48 * 60 * 60 * 1000,
    /** §8 bootstrap backfill window. */
    bootstrapBackfillDays: 7,
    /** §8 step 7: abort the run if more than this share of items is malformed. */
    maxMalformedRatio: 0.5,
    /** Stop starting new work when the Lambda has less than this left. */
    minRemainingMs: 30_000,
  },
  boards: {
    /**
     * The dispatcher runs every minute (owner decision 2026-11-11, replacing §4.2's
     * 5-minute tick and 60/30-minute cadence). One conditional request per board per
     * interval; unchanged boards answer 304 or a small JSON. No provider publishes a limit.
     */
    batchSize: 15,
    /** Watchlist boards with priority 'normal'. */
    defaultIntervalMinutes: 15,
    /** Watchlist boards with priority 'high' (Egypt-based employers). */
    highPriorityIntervalMinutes: 5,
    /** Stop starting new board checks with this much of the 60 s budget left (no overlap). */
    minRemainingMs: 12_000,
    /** §4.1: newly discovered companies enter a low-frequency queue. */
    discoveredIntervalMinutes: 180,
    maxIntervalMinutes: 24 * 60,
    maxActiveBoards: 150,
    /** Age out boards that keep returning nothing useful. */
    emptyChecksBeforeSlowdown: 14,
    /** 404 must persist this long before the board is retired. */
    notFoundRetireAfterMs: 3 * 24 * 60 * 60 * 1000,
  },
  notifications: {
    /** §10.1 step 6 / §10.4: ≥1.1 s between messages to the private chat. */
    telegramGapMs: 1_100,
    instantMinScore: 80,
    digestMinScore: 60,
    minConfidence: 0.5,
    defaultInstantDailyCap: 30,
    staleAfterPublishMs: 72 * 60 * 60 * 1000,
    /** No quiet hours (owner decision 2026-11-17): strong matches alert day and night. Equal hours = off. */
    quietHours: { startHour: 0, endHour: 0 },
    digestMaxJobs: 20,
    digestJobsPerMessage: 5,
    /** A friend added with /friends first gets the best jobs of this many days… */
    friendCatchUpDays: 7,
    /** …at most this many, best score first, in as few messages as fit. */
    friendCatchUpMaxJobs: 30,
    reconcileMinAgeMs: 2 * 60 * 1000,
    reconcileMaxItems: 50,
    outboxPendingAlertCount: 10,
    outboxPendingAlertAgeMs: 30 * 60 * 1000,
  },
  ttlDays: {
    job: 60,
    dedupe: 60,
    notification: 30,
    sourceRun: 30,
    telegramUpdate: 2,
    jobEvent: 60,
  },
  linkedinSearch: {
    /** One cycle every 3 minutes; each runs the searches that are due (pacing.*.searchIntervalMinutes). */
    cycleMinutes: 3,
    /** A search counts as due this long before its interval ends (cycle start jitter). */
    dueSlackMs: 60_000,
    /**
     * How hard LinkedIn is searched: `direct` from AWS's own IPs, `proxied` once a rotating
     * proxy is configured (SSM /jobfinder/linkedin/proxy-url; src/sources/linkedin/provider.ts).
     * Measured direct: ~12 requests/min drew HTTP 429 after 2–3 cycles (2026-11-13); 100–150
     * requests/hour ran 11 hours, then LinkedIn blocked nearly every cycle for days, letting
     * ~15–20 requests an hour through (2026-11-16 to 19).
     */
    pacing: {
      /**
       * No proxy, free (owner decision 2026-11-19): only the 6 scraped searches
       * (linkedin-searches.ts `scrape: true`). Egypt past hour every 10 min and its 24 h
       * sweep every 2 h; remote past hour every 15 min and its 24 h sweep every 3 h; the two
       * weekly sweeps every 12 h. ~11 search runs an hour, ~25 requests with extra pages
       * and job pages, at most 5 per cycle (3 results pages + 2 job pages).
       */
      direct: {
        searchIntervalMinutes: {
          egypt: { 'past-hour': 10, 'past-24h': 120, 'past-week': 720, 'past-month': 1440, any: 1440 },
          other: { 'past-hour': 15, 'past-24h': 180, 'past-week': 720, 'past-month': 1440, any: 1440 },
        },
        maxSearchesPerCycle: 2,
        searchPagesPerCycle: 3,
        detailFetchesPerCycle: 2,
        requestGapMs: { min: 2_000, max: 6_000 },
      },
      /**
       * Through the proxy (owner decision 2026-11-19): every scraped Egypt search every 15
       * minutes, every other one hourly: 3 × 4 + 3 × 1 = 15 search runs an hour, far under
       * the 100 the cycle allows (5 × 20). At most 11 requests per cycle (7 results pages +
       * 4 job pages) 1–2.5 s apart, which fits the 32 s / 50 s deadlines at ~2 s per request.
       */
      proxied: {
        searchIntervalMinutes: {
          egypt: { 'past-hour': 15, 'past-24h': 15, 'past-week': 15, 'past-month': 15, any: 15 },
          other: { 'past-hour': 60, 'past-24h': 60, 'past-week': 60, 'past-month': 60, any: 60 },
        },
        maxSearchesPerCycle: 5,
        searchPagesPerCycle: 7,
        detailFetchesPerCycle: 4,
        requestGapMs: { min: 1_000, max: 2_500 },
      },
    },
    /** Cycle-wide cap on searches in flight (the scraper allows one at a time). */
    concurrency: 4,
    /**
     * No search starts or continues after this, 32 s into the 60 s invocation; the job
     * detail requests run until detailDeadlineMs, then the pipeline stores the results.
     */
    deadlineMs: 32_000,
    /** Job detail requests (descriptions) stop this long into the invocation. */
    detailDeadlineMs: 50_000,
    /**
     * Whole-search retries by the cycle. 0: the scraper's HTTP retries
     * (scrapeTransientRetries) are the only retry layer, so a failing search costs at most
     * 1 + scrapeTransientRetries requests per page.
     */
    maxRetries: 0,
    backoffBaseMs: 1_000,
    /**
     * Results pages read per search, within the pacing profile's searchPagesPerCycle:
     * further pages only while a page still holds jobs not seen before (results are in
     * relevance order). Requests to linkedin.com go one at a time through the domain gate,
     * the profile's randomized requestGapMs apart.
     */
    scrapeMaxPagesPerSearch: 3,
    /** In-request retries of a 5xx/network failure (backoff ~1–2 s); the only retry layer. */
    scrapeTransientRetries: 1,
    /** Response cap for one guest results or job page (normally well under 200 KB). */
    scrapeMaxPageBytes: 2 * 1024 * 1024,
    /** Unreadable cards above this share of a cycle's cards (min. 10 cards) pause the source. */
    maxMalformedRatio: 0.5,
    /**
     * linkedin.com answers HTTP 429 at random even to a slow, single home connection
     * (~2 in 10 requests 4–8 s apart, measured 2026-11-19), so one 429 is routine: the cycle
     * stops and the host rests 4 minutes (about one cycle), doubling only while 429s keep
     * coming, at most 1 hour. The general 15-minute start left LinkedIn idle ~90% of the time.
     */
    rateLimitCooldownMs: { base: 4 * 60_000, max: 60 * 60_000 },
    /**
     * Retries of the same page after a 429, a random 4–7 s apart. Measured 2026-12-15 from
     * Lambda in five regions: LinkedIn refuses about half of all guest requests at random
     * (no Retry-After) and serves the next one, so 2 retries get ~88% of pages through
     * where stopping at the first 429 got almost none. Only a page refused 3 times starts
     * the host cooldown above.
     */
    rateLimitRetries: 2,
    rateLimitRetryDelayMs: { min: 4_000, max: 7_000 },
    /** The automatic transport chain (src/sources/linkedin/transport.ts). */
    /**
     * Telegram alert when linkedin.com stays refused for at least this long: a cooldown that
     * reaches it after a cycle (rateLimitCooldownMs tops out at 1 h), a long Retry-After,
     * or a manual-review pause. One alert per ban.
     */
    banAlertMinMs: 60 * 60_000,
    transport: {
      /** Cycles in a row with every request refused before moving to the next transport. */
      switchAfterFailedCycles: 3,
      /** While on a costlier transport, try the cheapest (direct) again this often. */
      probeCheapestEveryMs: 6 * 60 * 60_000,
      /** The downloaded proxy list is fetched again this often. */
      proxyListRefreshMs: 6 * 60 * 60_000,
      /** A proxy that fails to connect is skipped this long. */
      badProxyRestMs: 30 * 60_000,
      /** Size cap for the downloaded proxy list. */
      proxyListMaxBytes: 1024 * 1024,
      /** At most this many proxies from the list are used. */
      proxyListMaxEntries: 200,
    },
  },
  linkedinSnapshot: {
    /** Telegram lets bots download files up to 20 MB; saved result pages are far smaller. */
    maxFileBytes: 15 * 1024 * 1024,
    maxCards: 300,
    /** Cards posted earlier than this are ignored. */
    maxAgeDays: 14,
  },
  indeed: {
    inboxTtlDays: 7,
    maxRowsPerRun: 200,
    maxCardsPerCapture: 100,
    maxAgeDays: 14,
  },
  search: {
    windowDays: 30,
    maxItemsScanned: 300,
    maxResults: 10,
  },
  top: {
    windowDays: 14,
    maxItemsScanned: 200,
    count: 10,
  },
  health: {
    /** Warn after this many consecutive successful zero-match checks. */
    zeroMatchWarnAfter: 2,
  },
} as const;

/** One LinkedIn pacing profile (limits.linkedinSearch.pacing.direct / .proxied). */
export type LinkedInPacing = (typeof limits.linkedinSearch.pacing)[keyof typeof limits.linkedinSearch.pacing];
