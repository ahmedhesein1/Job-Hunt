import type { LinkedInSearch } from "../../../config/linkedin-searches";
import { limits, type LinkedInPacing } from "../../../config/limits";
import { DynamoDomainGateStore } from "../../data/domains";
import { dynamoSeenStore } from "../../data/seen";
import { DomainGate, namespacedGateStore, type DomainGateStore } from "../../scraping/domain-gate";
import type { BreakerState } from "../../scraping/circuit-breaker";
import { loadProxyList, pooledFetch } from "../../scraping/proxy-pool";
import { orderedTransports, type Transport } from "./transport";
import { Fetcher } from "../../scraping/fetcher";
import { HttpClient } from "../../scraping/http-client";
import { proxiedFetch, proxyLabel, retainProxies } from "../../scraping/proxy";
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

/** How long a warm Lambda reuses the proxy settings before reading SSM again. */
const PROXY_SETTING_TTL_MS = 10 * 60_000;
const settingCache = new Map<string, { value: string | undefined; readAt: number }>();

/**
 * An optional proxy setting from SSM (the parameter named by `envName`), or undefined when
 * it is absent or "none" (lets the owner switch it off without deleting the parameter).
 * Any other SSM error fails the cycle.
 */
async function proxySetting(envName: string, nowMs: number): Promise<string | undefined> {
  const cached = settingCache.get(envName);
  if (cached && nowMs - cached.readAt < PROXY_SETTING_TTL_MS) return cached.value;
  const raw = (await getOptionalSecretFromEnv(envName))?.trim();
  const value = raw && raw.toLowerCase() !== "none" ? raw : undefined;
  settingCache.set(envName, { value, readAt: nowMs });
  return value;
}

/** SSM settings behind each transport (template.yaml parameters). */
const PROXY_URL_ENV = "LINKEDIN_PROXY_PARAM";
const PROXY_LIST_ENV = "LINKEDIN_PROXY_LIST_PARAM";

/** The transports the owner has configured, in chain order; direct always. */
export async function configuredTransports(nowMs: number): Promise<Transport[]> {
  const [list, url] = await Promise.all([proxySetting(PROXY_LIST_ENV, nowMs), proxySetting(PROXY_URL_ENV, nowMs)]);
  return orderedTransports([...(list ? (["proxy-list"] as const) : []), ...(url ? (["proxy"] as const) : [])]);
}

/** Each transport keeps its own linkedin.com spacing and breaker (direct: the plain record). */
export function transportGateStore(transport: Transport, inner: DomainGateStore = new DynamoDomainGateStore()): DomainGateStore {
  return transport === "direct" ? inner : namespacedGateStore(inner, transport);
}

/** linkedin.com's host breaker for one transport. */
export async function linkedinHostBreaker(transport: Transport): Promise<BreakerState | undefined> {
  return (await transportGateStore(transport).get(LINKEDIN_HOSTS[0]))?.breaker;
}

/** The HTTP client for a transport, and a label for run records. */
async function transportClient(transport: Transport, nowMs: number): Promise<{ http: HttpClient; label: string }> {
  if (transport === "proxy") {
    const url = await proxySetting(PROXY_URL_ENV, nowMs);
    if (!url) throw new Error("LinkedIn proxy URL is not configured");
    retainProxies([url, ...(lastList ?? [])]);
    return { http: new HttpClient({ fetchImpl: proxiedFetch(url) }), label: `via proxy ${proxyLabel(url)}` };
  }
  if (transport === "proxy-list") {
    const listUrl = await proxySetting(PROXY_LIST_ENV, nowMs);
    if (!listUrl) throw new Error("LinkedIn proxy list URL is not configured");
    const proxies = await loadProxyList(listUrl, nowMs);
    lastList = proxies;
    const url = await proxySetting(PROXY_URL_ENV, nowMs);
    retainProxies([...proxies, ...(url ? [url] : [])]);
    return { http: new HttpClient({ fetchImpl: pooledFetch(proxies) }), label: `via proxy list (${proxies.length} proxies)` };
  }
  return { http: new HttpClient(), label: "" };
}
let lastList: string[] | undefined;

/**
 * The provider for the 3-minute search cycle over one transport (transport.ts). Its
 * requests share the persisted domain gate of that transport, so linkedin.com spacing and
 * breaker state carry across cycles and invocations. Through a proxy it may search harder
 * (pacing.proxied: requests are spread over many IPs).
 */
export async function linkedinProvider(cycleId: string, transport: Transport = "direct"): Promise<LinkedInSearchProvider> {
  const { http, label } = await transportClient(transport, Date.now());
  const pacing: LinkedInPacing = transport === "direct" ? limits.linkedinSearch.pacing.direct : limits.linkedinSearch.pacing.proxied;
  const gap = pacing.requestGapMs;
  const fetcher = new Fetcher(
    new DomainGate(transportGateStore(transport), cycleId, {
      // A fixed minimum (gap.min) plus a random extra on each release: no fixed rhythm.
      minGapMs: (host) => (isLinkedInHost(host) ? gap.min : limits.domainGate.defaultMinGapMs),
      gapJitterMs: (host) => (isLinkedInHost(host) ? linkedinRequestGapMs(Math.random, gap) - gap.min : 0),
      // The cycle waits out its own randomized gap between requests instead of deferring.
      maxInlineWaitMs: gap.max + 1_000,
      rateLimitPolicy: (host) => (isLinkedInHost(host) ? LINKEDIN_RATE_LIMIT : undefined),
    }),
    http,
  );
  const provider = linkedInWebSearchProvider(fetcher, {
    seen: dynamoSeenStore,
    pageBudget: pacing.searchPagesPerCycle,
    searchesPerCycle: pacing.maxSearchesPerCycle,
    detailFetches: pacing.detailFetchesPerCycle,
  });
  return { ...provider, pacing, id: label ? `${provider.id} ${label}` : provider.id };
}

/** A random gap between two requests to linkedin.com: no fixed rhythm (pacing requestGapMs). */
export function linkedinRequestGapMs(random: () => number = Math.random, range: { min: number; max: number } = limits.linkedinSearch.pacing.direct.requestGapMs): number {
  const { min, max } = range;
  return Math.round(min + random() * (max - min));
}
