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
  // One agent per proxy setting for the life of a warm Lambda; a changed setting closes the
  // old agent, so connections to the proxy are never left behind cycle after cycle.
  if (cached?.proxyUrl === proxyUrl) return cached.fetch;
  const previous = cached;
  cached = undefined;
  if (previous) void previous.agent.close().catch(() => undefined);
  const { agent, fetch } = createProxiedFetch(proxyUrl);
  cached = { proxyUrl, agent, fetch };
  return fetch;
}

let cached: { proxyUrl: string; agent: ProxyAgent; fetch: FetchLike } | undefined;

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
  if (!url.hostname || !url.port) throw new Error('LinkedIn proxy URL needs a host and a port');
  return url;
}

/** The proxy host for logs and status lines, without credentials. */
export function proxyLabel(proxyUrl: string): string {
  const url = parseProxyUrl(proxyUrl);
  return `${url.hostname}:${url.port}`;
}
