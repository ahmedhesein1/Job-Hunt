/**
 * Indeed Egypt (owner request 2026-12-21). Indeed blocks server requests with a security
 * check, so a scheduled job in the owner's browser reads these searches and writes the
 * cards to the Indeed inbox; process-indeed-inbox filters them and runs the pipeline.
 * The push script accepts only the searches listed here. The filter keeps titles naming
 * a software engineer/developer or backend role in Egypt, because Indeed's own matching
 * is loose; the search profile in profiles.ts still applies after it.
 */
export const indeedHost = 'eg.indeed.com';

export interface IndeedSearch {
  query: string;
  location: string;
}

export const indeedSearches: readonly IndeedSearch[] = [
  { query: 'software engineer', location: 'Egypt' },
  { query: 'backend developer', location: 'Egypt' },
];

export function indeedSearchUrl(search: IndeedSearch): string {
  const params = new URLSearchParams({ q: search.query, l: search.location, sort: 'date' });
  return `https://${indeedHost}/jobs?${params.toString()}`;
}

export const indeedFilter: { titleInclude: readonly string[]; countries: readonly string[] } = {
  titleInclude: [
    'software engineer',
    'software developer',
    'software development engineer',
    'software dev engineer',
    'backend',
    'back end',
  ],
  countries: ['EG'],
};
