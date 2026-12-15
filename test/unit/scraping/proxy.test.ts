import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseProxyUrl, proxiedFetch, proxyLabel } from '../../../src/scraping/proxy';
import { loadProxyList, parseProxyList, pooledFetch, resetProxyListCache } from '../../../src/scraping/proxy-pool';

/** A local target and a local CONNECT proxy that records what reached it. */
let target: Server;
let proxy: Server;
const seen: Array<{ url: string | undefined; auth: string | undefined }> = [];
const portOf = (s: Server) => (s.address() as AddressInfo).port;

beforeAll(async () => {
  target = createServer((_req, res) => res.end('hello from target'));
  proxy = createServer((_req, res) => res.writeHead(405).end());
  proxy.on('connect', (req, client, head) => {
    seen.push({ url: req.url, auth: req.headers['proxy-authorization'] });
    const [host, port] = (req.url ?? '').split(':');
    const upstream = connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
  });
  await Promise.all([new Promise<void>((r) => target.listen(0, '127.0.0.1', r)), new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))]);
});

const targetServer = () => target;

afterAll(async () => {
  await Promise.all([new Promise((r) => target.close(r)), new Promise((r) => proxy.close(r))]);
});

describe('LinkedIn proxy', () => {
  it('sends the request through the proxy with its credentials', async () => {
    const fetchVia = proxiedFetch(`http://us%40er:p%3Ass@127.0.0.1:${portOf(proxy)}`);
    const res = await fetchVia(`http://127.0.0.1:${portOf(target)}/jobs`, { method: 'GET', headers: { accept: 'text/html' } });
    expect(await res.text()).toBe('hello from target');
    expect(seen.at(-1)).toEqual({ url: `127.0.0.1:${portOf(target)}`, auth: `Basic ${Buffer.from('us@er:p:ss').toString('base64')}` });
  });

  it('reuses one proxy connection pool per setting across cycles', () => {
    const url = `http://u:p@127.0.0.1:${portOf(proxy)}`;
    expect(proxiedFetch(url)).toBe(proxiedFetch(url));
    expect(proxiedFetch(`http://u:other@127.0.0.1:${portOf(proxy)}`)).not.toBe(proxiedFetch(url));
  });

  it('rejects malformed settings without echoing credentials', () => {
    expect(() => parseProxyUrl('socks5://u:secret@host:1080')).toThrow('must be http:// or https://');
    expect(() => parseProxyUrl('http://u:secret@')).toThrow(/needs a host|not a valid URL/);
    expect(proxyLabel('http://u:secret@gate.example.com')).toBe('gate.example.com:80');
    expect(() => parseProxyUrl('not a url secret')).toThrow(/not a valid URL/);
    expect(() => parseProxyUrl('not a url secret')).not.toThrow(/secret/);
    expect(proxyLabel('http://u:secret@gate.example.com:7000')).toBe('gate.example.com:7000');
  });
});

describe('proxy list from the provider', () => {
  it('reads host:port:user:pass, host:port and URL lines; skips comments and junk', () => {
    const list = ['# provider list', '1.2.3.4:8080:alice:p@ss', '5.6.7.8:3128', 'http://bob:pw@9.9.9.9:80', 'garbage', 'socks5://x:y@1.1.1.1:1080', ''].join('\n');
    expect(parseProxyList(list)).toEqual(['http://alice:p%40ss@1.2.3.4:8080', 'http://5.6.7.8:3128', 'http://bob:pw@9.9.9.9:80']);
  });

  it('downloads at most every refresh interval and keeps the last good list when a refresh fails', async () => {
    resetProxyListCache();
    let calls = 0;
    let fail = false;
    const fetchImpl = (async () => {
      calls += 1;
      if (fail) throw new Error('network down');
      return new Response('1.2.3.4:8080:u:p\n');
    }) as unknown as typeof fetch;
    const url = 'https://proxy.example.com/list/TOKEN';
    expect(await loadProxyList(url, 0, fetchImpl)).toEqual(['http://u:p@1.2.3.4:8080']);
    await loadProxyList(url, 60_000, fetchImpl);
    expect(calls).toBe(1);
    fail = true;
    expect(await loadProxyList(url, 7 * 3_600_000, fetchImpl)).toEqual(['http://u:p@1.2.3.4:8080']);
    expect(calls).toBe(2);
  });

  it('reads the list from the Webshare API with a key, skipping invalid proxies, never echoing the key', async () => {
    resetProxyListCache();
    let auth: string | null = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      auth = new Headers(init.headers).get('authorization');
      return Response.json({ results: [
        { proxy_address: '1.2.3.4', port: 6014, username: 'u', password: 'p', valid: true },
        { proxy_address: '5.6.7.8', port: 6361, username: 'u', password: 'p', valid: false },
      ] });
    }) as unknown as typeof fetch;
    expect(await loadProxyList('webshare:SECRETKEY', 0, fetchImpl)).toEqual(['http://u:p@1.2.3.4:6014']);
    expect(auth).toBe('Token SECRETKEY');
    resetProxyListCache();
    const refused = (async () => new Response('{"detail":"Invalid token."}', { status: 401 })) as unknown as typeof fetch;
    const err = (await loadProxyList('webshare:SECRETKEY', 0, refused).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('HTTP 401 (check the API key)');
    expect(err.message).not.toContain('SECRETKEY');
  });

  it('refuses a plain-http list URL and an empty list', async () => {
    resetProxyListCache();
    await expect(loadProxyList('http://proxy.example.com/list', 0, (async () => new Response('1.2.3.4:80')) as unknown as typeof fetch)).rejects.toThrow('https');
    await expect(loadProxyList('https://proxy.example.com/list', 0, (async () => new Response('# nothing')) as unknown as typeof fetch)).rejects.toThrow('no usable proxies');
  });

  it('rotates through the list and rests a proxy that fails to connect', async () => {
    const dead = 'http://u:p@127.0.0.1:1';
    const live = `http://u:p@127.0.0.1:${portOf(proxy)}`;
    const fetchVia = pooledFetch([dead, live], Date.now, () => 0);
    const target = `http://127.0.0.1:${portOf(targetServer())}/jobs`;
    await expect(fetchVia(target, { method: 'GET' })).rejects.toThrow();
    // The dead proxy rests: the next requests all go through the live one.
    for (let i = 0; i < 3; i++) expect(await (await fetchVia(target, { method: 'GET' })).text()).toBe('hello from target');
  });
});
