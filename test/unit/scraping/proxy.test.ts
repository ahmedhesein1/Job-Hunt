import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseProxyUrl, proxiedFetch, proxyLabel } from '../../../src/scraping/proxy';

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
    expect(() => parseProxyUrl('http://u:secret@host')).toThrow('needs a host and a port');
    expect(() => parseProxyUrl('not a url secret')).toThrow(/not a valid URL/);
    expect(() => parseProxyUrl('not a url secret')).not.toThrow(/secret/);
    expect(proxyLabel('http://u:secret@gate.example.com:7000')).toBe('gate.example.com:7000');
  });
});
