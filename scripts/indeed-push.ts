/**
 * Writes Indeed captures to the Indeed inbox, where process-indeed-inbox picks them up.
 * Each file holds one result of scripts/indeed-extract.js, run in an Indeed results page
 * in the owner's browser by the scheduled Claude in Chrome job (README, Indeed). The AWS
 * credentials it runs with need only write the inbox partition.
 *
 *   npm run indeed:push -- <capture.json> [<capture.json> ...]
 *
 * Environment: AWS_REGION (or the profile's region), TABLE_NAME (default jobfinder).
 * Exit status: 0 when every capture was written; 1 when a file is unreadable or invalid
 * (nothing is written) or the write failed; 2 when a capture shows no results (Indeed's
 * security check or a changed page) and only the other captures were written.
 */
import { readFile } from 'node:fs/promises';
import { putIndeedInboxRows } from '../src/data/indeed-inbox';
import { parseIndeedCapture, type IndeedCapture, type OkIndeedCapture } from '../src/sources/indeed/cards';
import { inboxRowsFromCaptures } from '../src/sources/indeed/inbox';

async function readCapture(path: string): Promise<IndeedCapture> {
  try {
    const text = await readFile(path, 'utf8');
    return parseIndeedCapture(JSON.parse(text) as unknown);
  } catch (err) {
    return { status: 'invalid', reason: `cannot read ${path}: ${(err as Error).message}` };
  }
}

async function main(paths: string[]): Promise<number> {
  if (paths.length === 0) {
    console.error('usage: npm run indeed:push -- <capture.json> [<capture.json> ...]');
    return 1;
  }
  process.env.TABLE_NAME ??= 'jobfinder';

  const captures = await Promise.all(paths.map(readCapture));
  const invalid = captures.filter((c) => c.status === 'invalid');
  if (invalid.length > 0) {
    for (const c of invalid) console.error(`invalid capture: ${c.reason}`);
    return 1;
  }
  const ok = captures.filter((c): c is OkIndeedCapture => c.status === 'ok');
  for (const c of ok) console.log(`${c.query}: ${c.cards.length} card(s), ${c.malformed} unreadable, ${c.expired} expired`);
  const empty = captures.filter((c) => c.status === 'no-results');
  for (const c of empty) console.log(`no results on the page${c.pageTitle ? ` "${c.pageTitle}"` : ''}: Indeed's security check or a changed page`);

  const rows = inboxRowsFromCaptures(ok);
  try {
    await putIndeedInboxRows(rows, Date.now());
  } catch (err) {
    console.error(`write failed: ${(err as Error).name}: ${(err as Error).message}`);
    return 1;
  }
  console.log(`wrote ${rows.length} inbox row(s)`);
  return empty.length > 0 ? 2 : 0;
}

process.exitCode = await main(process.argv.slice(2));
