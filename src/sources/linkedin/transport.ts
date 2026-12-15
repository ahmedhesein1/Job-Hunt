import { limits } from '../../../config/limits';
import type { CycleResult } from './orchestrator';

/**
 * How LinkedIn is reached, as an automatic chain (owner decision 2026-12-15): the bot uses
 * the cheapest transport that works and moves along the chain by itself when one keeps
 * being refused, wrapping around at the end. Transports that are not configured are
 * skipped. While on a costlier transport it periodically tries the cheapest one again and
 * returns to it as soon as LinkedIn answers.
 *
 *  1. direct      — Lambda's own IPs, with 429 retries (free)
 *  2. proxy-list  — a proxy list downloaded from the owner's provider API, rotated per request
 *  3. proxy       — one rotating-proxy gateway URL
 */
export type Transport = 'direct' | 'proxy-list' | 'proxy';
export const TRANSPORT_CHAIN: readonly Transport[] = ['direct', 'proxy-list', 'proxy'];

export const TRANSPORT_LABELS: Record<Transport, string> = {
  direct: 'direct',
  'proxy-list': 'proxy list',
  proxy: 'proxy gateway',
};

export interface TransportState {
  current: Transport;
  /** Consecutive cycles on `current` in which LinkedIn refused every request. */
  failedCycles: number;
  /** When `current` was chosen (epoch ms). */
  since: number;
  /** Last time the cheapest transport was tried again while on a costlier one. */
  lastProbeAt?: number | undefined;
}

/** What a cycle says about the transport it used. */
export type CycleSignal = 'ok' | 'refused' | 'idle';

export interface TransportSwitch {
  from: Transport;
  to: Transport;
  reason: string;
}

export function initialTransport(nowMs: number): TransportState {
  return { current: 'direct', failedCycles: 0, since: nowMs };
}

/** Configured transports in chain order; `direct` is always available. */
export function orderedTransports(configured: Iterable<Transport>): Transport[] {
  const set = new Set<Transport>(configured);
  set.add('direct');
  return TRANSPORT_CHAIN.filter((t) => set.has(t));
}

/**
 * The transport for this cycle. `probing` is true when, while on a costlier transport, the
 * cheapest one is due to be tried again (every `probeCheapestEveryMs`).
 */
export function pickTransport(state: TransportState, available: readonly Transport[], nowMs: number): { transport: Transport; probing: boolean } {
  const cheapest = available[0] ?? 'direct';
  const current = available.includes(state.current) ? state.current : cheapest;
  const lastTry = state.lastProbeAt ?? state.since;
  if (current !== cheapest && nowMs - lastTry >= limits.linkedinSearch.transport.probeCheapestEveryMs) {
    return { transport: cheapest, probing: true };
  }
  return { transport: current, probing: false };
}

/** ok: LinkedIn served at least one page; refused: it refused or blocked every request. */
export function cycleSignal(result: Pick<CycleResult, 'outcomes'>): CycleSignal {
  if (result.outcomes.some((o) => o.status === 'SUCCESS' || o.status === 'NO_RESULTS')) return 'ok';
  if (result.outcomes.some((o) => o.status === 'RATE_LIMITED' || o.status === 'BLOCKED' || o.status === 'AUTH_REQUIRED')) return 'refused';
  return 'idle';
}

/**
 * The state after a cycle on `used`. A probe that works returns to the cheapest transport;
 * `switchAfterFailedCycles` refused cycles in a row move to the next configured transport
 * (after the last, back to the first). Idle cycles (nothing due, deferred) change nothing.
 */
export function nextTransport(
  state: TransportState,
  used: Transport,
  probing: boolean,
  signal: CycleSignal,
  available: readonly Transport[],
  nowMs: number,
): { state: TransportState; switched?: TransportSwitch } {
  const current = available.includes(state.current) ? state.current : (available[0] ?? 'direct');
  const base: TransportState = current === state.current ? state : { current, failedCycles: 0, since: nowMs };
  if (probing) {
    if (signal === 'ok') {
      return {
        state: { current: used, failedCycles: 0, since: nowMs },
        switched: { from: current, to: used, reason: `${TRANSPORT_LABELS[used]} works again` },
      };
    }
    return { state: signal === 'refused' ? { ...base, lastProbeAt: nowMs } : base };
  }
  if (signal === 'ok') return { state: base.failedCycles === 0 ? base : { ...base, failedCycles: 0 } };
  if (signal === 'idle') return { state: base };
  const failedCycles = base.failedCycles + 1;
  const threshold = limits.linkedinSearch.transport.switchAfterFailedCycles;
  if (failedCycles < threshold || available.length < 2) return { state: { ...base, failedCycles } };
  const next = available[(available.indexOf(current) + 1) % available.length]!;
  return {
    state: { current: next, failedCycles: 0, since: nowMs, lastProbeAt: nowMs },
    switched: { from: current, to: next, reason: `LinkedIn refused ${failedCycles} cycles in a row on ${TRANSPORT_LABELS[current]}` },
  };
}
