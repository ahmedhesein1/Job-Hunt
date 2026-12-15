import { fetch as undiciFetch, ProxyAgent } from 'undici';
import type { FetchLike } from './http-client';

/**
 * Outbound proxy for one source's requests (owner decision 2026-11-19: LinkedIn through a
 * rotating residential proxy). Only the HttpClient built with this fetch uses the proxy;
 * every other source, DynamoDB and Telegram stay direct. The SSRF guard still checks
 * every target URL before the request is made.
 *
 * `proxyUrl` is `http(s)://user:password@host:port` as given by the proxy provider; with a
 * rotating gateway the provider picks a new exit IP per connection.
 */
export function proxiedFetch(proxyUrl: string): FetchLike {
  // One agent per proxy for the life of a warm Lambda, so connections to a proxy are reused
  // and never left behind cycle after cycle (retainProxies closes the ones no longer used).
  const existing = agents.get(proxyUrl);
  if (existing) return existing.fetch;
  const created = createProxiedFetch(proxyUrl);
  agents.set(proxyUrl, created);
  return created.fetch;
}

/** Closes the agents of proxies not in `keep` (a changed setting or proxy list). */
export function retainProxies(keep: Iterable<string>): void {
  const wanted = new Set(keep);
  for (const [url, entry] of agents) {
    if (wanted.has(url)) continue;
    agents.delete(url);
    void entry.agent.close().catch(() => undefined);
  }
}

const agents = new Map<string, { agent: ProxyAgent; fetch: FetchLike }>();

function createProxiedFetch(proxyUrl: string): { agent: ProxyAgent; fetch: FetchLike } {
  const url = parseProxyUrl(proxyUrl);
  const dispatcher = new ProxyAgent({
    uri: `${url.protocol}//${url.host}`,
    token: url.username ? `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}` : undefined,
    // A fresh connection per request lets a rotating gateway assign a new exit IP.
    connections: 1,
    pipelining: 0,
  });
  const fetch: FetchLike = (input, init) =>
    undiciFetch(input, { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher }) as unknown as Promise<Response>;
  return { agent: dispatcher, fetch };
}

/** Validates the configured proxy URL; never echoes credentials in errors. */
export function parseProxyUrl(proxyUrl: string): URL {
  let url: URL;
  try {
    url = new URL(proxyUrl.trim());
  } catch {
    throw new Error('LinkedIn proxy URL is not a valid URL (expected http://user:password@host:port)');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`LinkedIn proxy URL must be http:// or https:// (got ${url.protocol})`);
  // An explicit port, or the scheme's default (URL drops :80 / :443).
  if (!url.hostname) throw new Error('LinkedIn proxy URL needs a host');
  return url;
}

/** The proxy host for logs and status lines, without credentials. */
export function proxyLabel(proxyUrl: string): string {
  const url = parseProxyUrl(proxyUrl);
  return `${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
}
