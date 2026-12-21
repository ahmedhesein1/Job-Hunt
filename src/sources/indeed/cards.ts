/**
 * Indeed job cards: validation, identity, filter and mapping to the source contract.
 * The same parser checks a card read from the page and one read back from the inbox.
 * Indeed's job key is not read, so a job is known by company, title and index time,
 * and its link is an Indeed search for its title and company. A snippet is too short
 * to count as a description, so skills stay unverified.
 */
import { indeedFilter, indeedHost, indeedSearches } from '../../../config/indeed';
import { limits } from '../../../config/limits';
import { parsePeriod } from '../../core/salary';
import { matchingTerms, normalizeForMatch } from '../../core/skills';
import { stableId } from '../../core/url';
import type { ExternalJob, RawSalary } from '../contract';
import { num, obj, parseItems, str, strArray } from '../parse-utils';

export interface IndeedCard {
  title: string;
  company: string;
  location?: string | undefined;
  country?: string | undefined;
  remote?: boolean | undefined;
  snippet?: string | undefined;
  createdAtMs: number;
  salary?: string | undefined;
  jobTypes: string[];
  easyApply: boolean;
}

export type IndeedCapture =
  | { status: 'ok'; query: string; capturedAtMs: number; cards: IndeedCard[]; malformed: number; expired: number }
  | { status: 'no-results'; pageTitle?: string | undefined }
  | { status: 'invalid'; reason: string };

export type OkIndeedCapture = Extract<IndeedCapture, { status: 'ok' }>;

const MAX_TITLE = 300;
const MAX_FIELD = 200;
const MAX_SNIPPET = 1_000;

function bounded(value: unknown, max: number): string | undefined {
  const s = str(value);
  return s !== undefined && s.length <= max ? s : undefined;
}

export function parseIndeedCard(value: unknown): IndeedCard | undefined {
  const o = obj(value);
  if (!o) return undefined;
  const title = bounded(o.title, MAX_TITLE);
  const company = bounded(o.company, MAX_FIELD);
  const createdAtMs = num(o.createdAtMs);
  if (!title || !company || createdAtMs === undefined || createdAtMs <= 0) return undefined;
  const country = str(o.country)?.toUpperCase();
  const snippet = str(o.snippet);
  return {
    title,
    company,
    location: bounded(o.location, MAX_FIELD),
    country: country && /^[A-Z]{2}$/.test(country) ? country : undefined,
    remote: typeof o.remote === 'boolean' ? o.remote : undefined,
    snippet: snippet ? snippet.slice(0, MAX_SNIPPET) : undefined,
    createdAtMs,
    salary: bounded(o.salary, MAX_FIELD),
    jobTypes: strArray(o.jobTypes),
    easyApply: o.easyApply === true,
  };
}

export function parseIndeedCapture(value: unknown): IndeedCapture {
  const o = obj(value);
  if (!o) return { status: 'invalid', reason: 'not an extraction result' };
  if (o.status === 'no-results') return { status: 'no-results', pageTitle: str(o.pageTitle) };
  if (o.status !== 'ok') return { status: 'invalid', reason: `unknown status ${String(o.status)}` };
  const query = str(o.query)?.toLowerCase();
  const where = str(o.where)?.toLowerCase();
  const search = indeedSearches.find((s) => s.query.toLowerCase() === query && s.location.toLowerCase() === where);
  if (!search) return { status: 'invalid', reason: `search "${query}" in "${where}" is not in config/indeed.ts` };
  const capturedAtMs = num(o.capturedAtMs);
  if (capturedAtMs === undefined || capturedAtMs <= 0) return { status: 'invalid', reason: 'no capture time' };
  if (!Array.isArray(o.cards)) return { status: 'invalid', reason: 'no cards list' };
  if (o.cards.length > limits.indeed.maxCardsPerCapture) return { status: 'invalid', reason: `${o.cards.length} cards, more than one results page holds` };
  const live = o.cards.filter((c) => obj(c)?.expired !== true);
  const { jobs: cards, malformed } = parseItems(live, parseIndeedCard);
  return { status: 'ok', query: search.query, capturedAtMs, cards, malformed, expired: o.cards.length - live.length };
}

export function indeedJobId(card: IndeedCard): string {
  return stableId('indeed', normalizeForMatch(card.company), normalizeForMatch(card.title), String(card.createdAtMs));
}

export function indeedFilterReason(card: IndeedCard): string | undefined {
  if (!card.country || !indeedFilter.countries.includes(card.country)) return `not in ${indeedFilter.countries.join(', ')}`;
  if (matchingTerms(normalizeForMatch(card.title), indeedFilter.titleInclude).length === 0) return 'title names none of the Indeed roles';
  return undefined;
}

export function indeedJobUrl(card: IndeedCard): string {
  const params = new URLSearchParams({ q: `${card.title} ${card.company}`, l: card.location ?? 'Egypt' });
  return `https://${indeedHost}/jobs?${params.toString()}`;
}

const CURRENCY_SYMBOLS: Record<string, string> = { $: 'USD', '€': 'EUR', '£': 'GBP' };

export function parseIndeedSalary(text: string | undefined): RawSalary | undefined {
  if (!text) return undefined;
  const currency = /\b([A-Z]{3})\b/.exec(text)?.[1] ?? CURRENCY_SYMBOLS[/[$€£]/.exec(text)?.[0] ?? ''];
  const period = parsePeriod(text);
  const amounts = [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replaceAll(',', ''))).filter((n) => Number.isFinite(n) && n > 0);
  const [first, second] = amounts;
  if (!currency || !period || first === undefined) return undefined;
  if (second !== undefined) return { min: first, max: second, currency, period, origin: 'Indeed' };
  const lower = text.trim().toLowerCase();
  if (lower.startsWith('up to')) return { max: first, currency, period, origin: 'Indeed' };
  if (lower.startsWith('from')) return { min: first, currency, period, origin: 'Indeed' };
  return { min: first, max: first, currency, period, origin: 'Indeed' };
}

export function indeedCardToExternalJob(card: IndeedCard, queries: readonly string[]): ExternalJob {
  const url = indeedJobUrl(card);
  return {
    sourceId: 'indeed',
    sourceJobId: indeedJobId(card),
    title: card.title,
    company: card.company,
    location: card.location,
    countryCode: card.country,
    remote: card.remote,
    description: card.snippet,
    descriptionIsHtml: false,
    applyUrl: url,
    sourceUrl: url,
    publishedAt: new Date(card.createdAtMs).toISOString(),
    publishedAtReliable: true,
    salary: parseIndeedSalary(card.salary),
    employmentType: card.jobTypes.length > 0 ? card.jobTypes.join(', ') : undefined,
    via: card.easyApply ? 'Indeed (Easily apply)' : 'Indeed',
    matchedSearches: [...queries],
  };
}
