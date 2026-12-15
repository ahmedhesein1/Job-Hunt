import { limits } from '../../config/limits';
import { logger } from '../lib/logger';
import type { FetchLike } from './http-client';
import { parseProxyUrl, proxiedFetch, proxyLabel } from './proxy';

/**
 * A proxy list downloaded from the owner's proxy provider (e.g. Webshare's "download
 * proxy list" API link, including on its free plan), used in rotation for linkedin.com.
 * The list URL carries the provider's token, so it is kept in SSM. Only lists the owner's
 * own provider account serves are used: public "free proxy" lists are deliberately not
 * supported (many are other people's machines relaying traffic without consent).
 */

/**
 * Parses one proxy per line: `http(s)://user:pass@host:port`, `host:port:user:pass` or
 * `host:port`. Blank lines and `#` comments are skipped; invalid lines are dropped.
 */
export function parseProxyList(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let candidate: string | undefined;
    if (/^https?:\/\//i.test(line)) candidate = line;
    else if (line.includes('://')) continue; // another scheme (e.g. socks5): not supported
    else {
      const parts = line.split(':');
      if (parts.length === 2) candidate = `http://${parts[0]}:${parts[1]}`;
      else if (parts.length === 4) candidate = `http://${encodeURIComponent(parts[2]!)}:${encodeURIComponent(parts[3]!)}@${parts[0]}:${parts[1]}`;
    }
    if (!candidate) continue;
    try {
      parseProxyUrl(candidate);
      out.add(candidate);
    } catch {
      // An unusable line is skipped; the rest of the list still works.
    }
    if (out.size >= limits.linkedinSearch.transport.proxyListMaxEntries) break;
  }
  return [...out];
}

let cachedList: { listUrl: string; proxies: string[]; loadedAt: number } | undefined;

/** `webshare:<API key>`: the list comes from Webshare's API instead of a download link. */
const WEBSHARE_PREFIX = 'webshare:';
const WEBSHARE_LIST_API = 'https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=1&page_size=100';

/** Proxy URLs from Webshare API results; proxies Webshare marks invalid are skipped. */
export function parseWebshareResults(body: unknown): string[] {
  const results = (body as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) throw new Error('Webshare API answer has no proxy results');
  const lines = results
    .map((r) => r as { proxy_address?: unknown; port?: unknown; username?: unknown; password?: unknown; valid?: unknown })
    .filter((r) => r.valid !== false && typeof r.proxy_address === 'string' && r.port !== undefined)
    .map((r) => (typeof r.username === 'string' && typeof r.password === 'string' ? `${r.proxy_address}:${String(r.port)}:${r.username}:${r.password}` : `${r.proxy_address}:${String(r.port)}`));
  return parseProxyList(lines.join('\n'));
}

/** Downloads the proxy list for a setting: a download link, or `webshare:<API key>`. */
async function downloadList(setting: string, fetchImpl: typeof fetch): Promise<string[]> {
  const t = limits.linkedinSearch.transport;
  const signal = AbortSignal.timeout(15_000);
  if (setting.startsWith(WEBSHARE_PREFIX)) {
    const key = setting.slice(WEBSHARE_PREFIX.length).trim();
    if (!key) throw new Error('Webshare API key is empty');
    const res = await fetchImpl(WEBSHARE_LIST_API, { signal, headers: { authorization: `Token ${key}`, accept: 'application/json' } });
    // The key is never echoed: only the status reaches logs and run records.
    if (!res.ok) throw new Error(`Webshare API refused the proxy list request: HTTP ${res.status}${res.status === 401 ? ' (check the API key)' : ''}`);
    return parseWebshareResults(await res.json());
  }
  const url = new URL(setting);
  if (url.protocol !== 'https:') throw new Error('proxy list URL must be https://');
  const res = await fetchImpl(url, { signal, headers: { accept: 'text/plain, */*' } });
  if (!res.ok) throw new Error(`proxy list download failed: HTTP ${res.status}${res.status === 400 ? ' (download link expired? store a fresh one or use webshare:<API key>)' : ''}`);
  const text = await res.text();
  if (text.length > t.proxyListMaxBytes) throw new Error('proxy list is larger than proxyListMaxBytes');
  return parseProxyList(text);
}

/**
 * The proxies for `listUrl` (a download link, or `webshare:<API key>`), fetched at most
 * every `proxyListRefreshMs`. When a refresh fails, the last good list keeps being used;
 * with none, the error is thrown.
 */
export async function loadProxyList(listUrl: string, nowMs: number, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const t = limits.linkedinSearch.transport;
  if (cachedList?.listUrl === listUrl && nowMs - cachedList.loadedAt < t.proxyListRefreshMs) return cachedList.proxies;
  try {
    const proxies = await downloadList(listUrl, fetchImpl);
    if (proxies.length === 0) throw new Error('proxy list has no usable proxies');
    cachedList = { listUrl, proxies, loadedAt: nowMs };
    return proxies;
  } catch (err) {
    if (cachedList?.listUrl === listUrl) {
      logger.warn('proxy list refresh failed; using the last good list', { error: err, proxies: cachedList.proxies.length });
      return cachedList.proxies;
    }
    throw err;
  }
}

/** Test hook: forget the downloaded list. */
export function resetProxyListCache(): void {
  cachedList = undefined;
}

const restingUntil = new Map<string, number>();

/**
 * A fetch that sends each request through the next proxy of the list (round robin from a
 * random start). A proxy that fails to connect rests for `badProxyRestMs`; the request
 * error is passed on, so the caller's retry goes through another proxy.
 */
export function pooledFetch(proxies: readonly string[], clock: () => number = Date.now, random: () => number = Math.random): FetchLike {
  if (proxies.length === 0) throw new Error('proxy list is empty');
  let next = Math.floor(random() * proxies.length);
  const pick = (): string => {
    const now = clock();
    for (let i = 0; i < proxies.length; i++) {
      const candidate = proxies[(next + i) % proxies.length]!;
      if ((restingUntil.get(candidate) ?? 0) <= now) {
        next = (next + i + 1) % proxies.length;
        return candidate;
      }
    }
    // Every proxy is resting: use the one that rests the shortest.
    return [...proxies].sort((a, b) => (restingUntil.get(a) ?? 0) - (restingUntil.get(b) ?? 0))[0]!;
  };
  return async (input, init) => {
    const proxy = pick();
    try {
      return await proxiedFetch(proxy)(input, init);
    } catch (err) {
      if (!(init.signal as AbortSignal | undefined)?.aborted) {
        restingUntil.set(proxy, clock() + limits.linkedinSearch.transport.badProxyRestMs);
        logger.warn('proxy failed; resting it', { proxy: proxyLabel(proxy) });
      }
      throw err;
    }
  };
}
