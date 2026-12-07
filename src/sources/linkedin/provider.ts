import type { LinkedInSearch } from "../../../config/linkedin-searches";
import { limits, type LinkedInPacing } from "../../../config/limits";
import { DynamoDomainGateStore } from "../../data/domains";
import { dynamoSeenStore } from "../../data/seen";
import { DomainGate } from "../../scraping/domain-gate";
import { Fetcher } from "../../scraping/fetcher";
import { HttpClient } from "../../scraping/http-client";
import { proxiedFetch, proxyLabel } from "../../scraping/proxy";
import { getOptionalSecretFromEnv } from "../../lib/secrets";
import type { ExternalJob } from "../contract";
import { linkedInWebSearchProvider } from "./linkedIn-adapter";
import { LINKEDIN_HOSTS } from "./search-url";

/**
 * The provider that runs the saved LinkedIn searches. The orchestrator calls it for each
 * search due in a cycle; nothing else in the application depends on how it works. The
 * implementation scrapes LinkedIn's search results (linkedIn-adapter.ts).
 */
export interface LinkedInSearchProvider {
  /** Short name shown in /status and run records. */
  id: string;
  /** Max searches in flight at once for this provider (its rate limit). */
  concurrency: number;
  search(search: LinkedInSearch, signal: AbortSignal): Promise<ExternalJob[]>;
  /** Caveat recorded on a search's outcome, e.g. filters the provider cannot apply. */
  note?(search: LinkedInSearch): string | undefined;
  /** Number of jobs the provider searched this cycle (for run records). */
  searched?(): number | undefined;
  /** Items the provider could not read this cycle (a rising share signals a layout change). */
  malformed?(): number | undefined;
  /** Completes new jobs before the pipeline (e.g. with their description), within `signal`. */
  enrich?(newJobs: ExternalJob[], signal: AbortSignal): Promise<EnrichResult>;
  /** How hard this provider may search (default: limits.linkedinSearch.pacing.direct). */
  pacing?: LinkedInPacing;
}

export interface EnrichResult {
  /** The input jobs, in order, completed where possible. */
  jobs: ExternalJob[];
  fetched: number;
  failed: number;
  /** Why enrichment stopped early (rate limit, block), if it did. */
  stoppedBy?: string | undefined;
}

export type ProviderErrorKind =
  /** Network error or 5xx: retried with backoff within the cycle. */
  | "TRANSIENT"
  /** 429 / quota: stop this provider for the rest of the cycle. */
  | "RATE_LIMITED"
  /** 401/403, revoked key: stop, never retried in the cycle. */
  | "AUTH"
  /** Access refused or a challenge page: stop, never retried or bypassed. */
  | "BLOCKED"
  /** The response was not understood (e.g. the page layout changed): stop, needs review. */
  | "BAD_CONTENT";

export class ProviderError extends Error {
  override name = "ProviderError";
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
  ) {
    super(message);
  }
}

export const NO_PROVIDER_REASON = "no search provider configured";

const isLinkedInHost = (host: string) => (LINKEDIN_HOSTS as readonly string[]).includes(host);

/** Routine 429s from linkedin.com: short, doubling cooldowns (limits.linkedinSearch). */
const LINKEDIN_RATE_LIMIT = {
  baseCooldownMs: limits.linkedinSearch.rateLimitCooldownMs.base,
  maxCooldownMs: limits.linkedinSearch.rateLimitCooldownMs.max,
};

/** How long a warm Lambda reuses the proxy setting before reading SSM again. */
const PROXY_SETTING_TTL_MS = 10 * 60_000;
let proxySetting: { url: string | undefined; readAt: number } | undefined;

/**
 * The LinkedIn proxy URL from SSM (`LINKEDIN_PROXY_PARAM`), or undefined to connect
 * directly. A missing parameter means "no proxy"; any other SSM error fails the cycle.
 */
async function linkedinProxyUrl(nowMs: number): Promise<string | undefined> {
  if (proxySetting && nowMs - proxySetting.readAt < PROXY_SETTING_TTL_MS) return proxySetting.url;
  const value = (await getOptionalSecretFromEnv("LINKEDIN_PROXY_PARAM"))?.trim();
  // "none" lets the owner switch the proxy off without deleting the parameter.
  const url = value && value.toLowerCase() !== "none" ? value : undefined;
  proxySetting = { url, readAt: nowMs };
  return url;
}

/**
 * The provider for the 3-minute search cycle: the LinkedIn web search scraper. Its
 * requests share the persisted domain gate, so linkedin.com spacing and breaker state
 * carry across cycles and invocations. When a proxy is configured, requests to
 * linkedin.com go through it (src/scraping/proxy.ts).
 */
export async function linkedinProvider(cycleId: string): Promise<LinkedInSearchProvider> {
  const proxyUrl = await linkedinProxyUrl(Date.now());
  // A rotating proxy spreads requests over many IPs, so it may search harder (limits.ts).
  const pacing: LinkedInPacing = proxyUrl ? limits.linkedinSearch.pacing.proxied : limits.linkedinSearch.pacing.direct;
  const gap = pacing.requestGapMs;
  const fetcher = new Fetcher(
    new DomainGate(new DynamoDomainGateStore(), cycleId, {
      // A fixed minimum (gap.min) plus a random extra on each release: no fixed rhythm.
      minGapMs: (host) => (isLinkedInHost(host) ? gap.min : limits.domainGate.defaultMinGapMs),
      gapJitterMs: (host) => (isLinkedInHost(host) ? linkedinRequestGapMs(Math.random, gap) - gap.min : 0),
      // The cycle waits out its own randomized gap between requests instead of deferring.
      maxInlineWaitMs: gap.max + 1_000,
      rateLimitPolicy: (host) => (isLinkedInHost(host) ? LINKEDIN_RATE_LIMIT : undefined),
    }),
    new HttpClient(proxyUrl ? { fetchImpl: proxiedFetch(proxyUrl) } : {}),
  );
  const provider = linkedInWebSearchProvider(fetcher, {
    seen: dynamoSeenStore,
    pageBudget: pacing.searchPagesPerCycle,
    searchesPerCycle: pacing.maxSearchesPerCycle,
    detailFetches: pacing.detailFetchesPerCycle,
  });
  return { ...provider, pacing, id: proxyUrl ? `${provider.id} via proxy ${proxyLabel(proxyUrl)}` : provider.id };
}

/** A random gap between two requests to linkedin.com: no fixed rhythm (pacing requestGapMs). */
export function linkedinRequestGapMs(random: () => number = Math.random, range: { min: number; max: number } = limits.linkedinSearch.pacing.direct.requestGapMs): number {
  const { min, max } = range;
  return Math.round(min + random() * (max - min));
}
