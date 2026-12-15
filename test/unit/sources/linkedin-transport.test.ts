import { describe, expect, it } from 'vitest';
import { limits } from '../../../config/limits';
import { InMemoryDomainGateStore, namespacedGateStore } from '../../../src/scraping/domain-gate';
import { initialBreaker } from '../../../src/scraping/circuit-breaker';
import {
  cycleSignal,
  initialTransport,
  nextTransport,
  orderedTransports,
  pickTransport,
  type Transport,
  type TransportState,
} from '../../../src/sources/linkedin/transport';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const HOUR = 3_600_000;
const ALL: Transport[] = ['direct', 'proxy-list', 'proxy'];
const threshold = limits.linkedinSearch.transport.switchAfterFailedCycles;

/** Runs `n` cycles with the same signal on whatever transport is picked. */
function run(state: TransportState, available: Transport[], signal: 'ok' | 'refused' | 'idle', n: number, at = NOW) {
  const switches: string[] = [];
  for (let i = 0; i < n; i++) {
    const { transport, probing } = pickTransport(state, available, at);
    const next = nextTransport(state, transport, probing, signal, available, at);
    if (next.switched) switches.push(`${next.switched.from}→${next.switched.to}`);
    state = next.state;
  }
  return { state, switches };
}

describe('LinkedIn transport chain', () => {
  it('lists configured transports in chain order, direct always first', () => {
    expect(orderedTransports(['proxy', 'proxy-list'])).toEqual(['direct', 'proxy-list', 'proxy']);
    expect(orderedTransports([])).toEqual(['direct']);
    expect(orderedTransports(['proxy'])).toEqual(['direct', 'proxy']);
  });

  it(`moves to the next transport after ${threshold} refused cycles in a row, and wraps around`, () => {
    const start = initialTransport(NOW);
    expect(run(start, ALL, 'refused', threshold - 1).state).toMatchObject({ current: 'direct', failedCycles: threshold - 1 });
    const one = run(start, ALL, 'refused', threshold);
    expect(one.state).toMatchObject({ current: 'proxy-list', failedCycles: 0 });
    expect(one.switches).toEqual(['direct→proxy-list']);
    expect(run(start, ALL, 'refused', threshold * 3).switches).toEqual(['direct→proxy-list', 'proxy-list→proxy', 'proxy→direct']);
  });

  it('skips transports that are not configured', () => {
    expect(run(initialTransport(NOW), ['direct', 'proxy'], 'refused', threshold).switches).toEqual(['direct→proxy']);
  });

  it('a working cycle resets the count; idle cycles change nothing; one transport never switches', () => {
    const almost = run(initialTransport(NOW), ALL, 'refused', threshold - 1).state;
    expect(nextTransport(almost, 'direct', false, 'ok', ALL, NOW).state.failedCycles).toBe(0);
    expect(nextTransport(almost, 'direct', false, 'idle', ALL, NOW).state).toEqual(almost);
    expect(run(initialTransport(NOW), ['direct'], 'refused', threshold * 2).switches).toEqual([]);
  });

  it('on a proxy, tries direct again every few hours and returns when it works', () => {
    const onProxy: TransportState = { current: 'proxy-list', failedCycles: 0, since: NOW, lastProbeAt: NOW };
    const later = NOW + limits.linkedinSearch.transport.probeCheapestEveryMs;
    expect(pickTransport(onProxy, ALL, later - 1)).toEqual({ transport: 'proxy-list', probing: false });
    expect(pickTransport(onProxy, ALL, later)).toEqual({ transport: 'direct', probing: true });
    // Direct still refused: stay on the proxy and wait another interval.
    const stay = nextTransport(onProxy, 'direct', true, 'refused', ALL, later);
    expect(stay.state).toMatchObject({ current: 'proxy-list', lastProbeAt: later });
    expect(stay.switched).toBeUndefined();
    expect(pickTransport(stay.state, ALL, later + HOUR)).toEqual({ transport: 'proxy-list', probing: false });
    // Direct works again: back to free.
    const back = nextTransport(onProxy, 'direct', true, 'ok', ALL, later);
    expect(back.state).toMatchObject({ current: 'direct', failedCycles: 0 });
    expect(back.switched).toMatchObject({ from: 'proxy-list', to: 'direct' });
  });

  it('falls back to direct when the transport it was on is no longer configured', () => {
    const onProxy: TransportState = { current: 'proxy', failedCycles: 1, since: NOW };
    expect(pickTransport(onProxy, ['direct'], NOW)).toEqual({ transport: 'direct', probing: false });
    expect(nextTransport(onProxy, 'direct', false, 'ok', ['direct'], NOW).state.current).toBe('direct');
  });

  it('a cycle that got any page is ok; one refused or blocked throughout is refused; otherwise idle', () => {
    expect(cycleSignal({ outcomes: [{ id: 'a', status: 'RATE_LIMITED', attempts: 1, ms: 0 }, { id: 'b', status: 'SUCCESS', attempts: 1, ms: 0 }] })).toBe('ok');
    expect(cycleSignal({ outcomes: [{ id: 'a', status: 'RATE_LIMITED', attempts: 1, ms: 0 }, { id: 'b', status: 'PROVIDER_STOPPED', attempts: 0, ms: 0 }] })).toBe('refused');
    expect(cycleSignal({ outcomes: [{ id: 'a', status: 'BLOCKED', attempts: 1, ms: 0 }] })).toBe('refused');
    expect(cycleSignal({ outcomes: [{ id: 'a', status: 'DEADLINE', attempts: 0, ms: 0 }] })).toBe('idle');
  });
});

describe('separate linkedin.com host records per transport', () => {
  it('a cooldown on one transport does not block another', async () => {
    const inner = new InMemoryDomainGateStore();
    const proxied = namespacedGateStore(inner, 'proxy-list');
    const acquired = await inner.tryAcquire('www.linkedin.com', 'o', NOW, 1000);
    expect(acquired.ok).toBe(true);
    await inner.release('www.linkedin.com', 'o', { nextAllowedAt: NOW, breaker: { ...initialBreaker(), status: 'COOLDOWN', cooldownUntil: NOW + HOUR } });
    expect((await inner.get('www.linkedin.com'))!.breaker.status).toBe('COOLDOWN');
    expect(await proxied.get('www.linkedin.com')).toBeUndefined();
    const viaProxy = await proxied.tryAcquire('www.linkedin.com', 'o', NOW, 1000);
    expect(viaProxy).toMatchObject({ ok: true, record: { hostname: 'www.linkedin.com' } });
  });
});
