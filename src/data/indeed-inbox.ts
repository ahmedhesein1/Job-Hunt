/**
 * The Indeed inbox: one partition of the jobfinder table holding cards from the owner's
 * browser job until process-indeed-inbox handles them. A job captured again overwrites
 * its row. A processed row is deleted only while it still holds the capture that was
 * read, and rows nobody processes expire by TTL.
 */
import { BatchWriteCommand, DeleteCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { limits } from '../../config/limits';
import { sleep, ttlAfterDays } from '../lib/time';
import type { IndeedCard } from '../sources/indeed/cards';
import { ddb, isConditionalCheckFailed, tableName } from './client';
import { INDEED_INBOX_PK, keys } from './keys';

export interface IndeedInboxRow {
  sk: string;
  sourceJobId: string;
  queries: string[];
  capturedAt: number;
  card: unknown;
}

export interface IndeedInboxRowRef {
  sk: string;
  capturedAt: number;
}

export interface IndeedInboxWrite {
  sourceJobId: string;
  queries: string[];
  capturedAt: number;
  card: IndeedCard;
}

const BATCH_SIZE = 25;
const MAX_WRITE_ATTEMPTS = 5;
const RETRY_BASE_MS = 200;

export async function putIndeedInboxRows(rows: readonly IndeedInboxWrite[], nowMs: number): Promise<void> {
  const ttl = ttlAfterDays(nowMs, limits.indeed.inboxTtlDays);
  const requests = rows.map((row) => ({
    PutRequest: {
      Item: { ...keys.indeedInbox(row.sourceJobId), entity: 'INDEED_INBOX', sourceJobId: row.sourceJobId, queries: row.queries, capturedAt: row.capturedAt, card: row.card, ttl },
    },
  }));
  for (let start = 0; start < requests.length; start += BATCH_SIZE) {
    let pending = requests.slice(start, start + BATCH_SIZE);
    for (let attempt = 1; pending.length > 0; attempt += 1) {
      if (attempt > MAX_WRITE_ATTEMPTS) throw new Error(`${pending.length} Indeed inbox row(s) not written after ${MAX_WRITE_ATTEMPTS} attempts`);
      if (attempt > 1) await sleep(RETRY_BASE_MS * 2 ** (attempt - 2));
      const result = await ddb().send(new BatchWriteCommand({ RequestItems: { [tableName()]: pending } }));
      pending = (result.UnprocessedItems?.[tableName()] ?? []) as typeof pending;
    }
  }
}

function toRow(item: Record<string, unknown>): IndeedInboxRow {
  return {
    sk: String(item.SK),
    sourceJobId: String(item.sourceJobId ?? ''),
    queries: Array.isArray(item.queries) ? item.queries.filter((q): q is string => typeof q === 'string') : [],
    capturedAt: Number(item.capturedAt ?? 0),
    card: item.card,
  };
}

export async function listIndeedInbox(maxRows: number): Promise<IndeedInboxRow[]> {
  const rows: IndeedInboxRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const result = await ddb().send(
      new QueryCommand({
        TableName: tableName(),
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': INDEED_INBOX_PK },
        Limit: maxRows - rows.length,
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of result.Items ?? []) rows.push(toRow(item));
    startKey = result.LastEvaluatedKey;
  } while (startKey && rows.length < maxRows);
  return rows;
}

export async function deleteIndeedInboxRow(row: IndeedInboxRowRef): Promise<void> {
  try {
    await ddb().send(
      new DeleteCommand({
        TableName: tableName(),
        Key: { PK: INDEED_INBOX_PK, SK: row.sk },
        ConditionExpression: 'attribute_not_exists(capturedAt) OR capturedAt = :c',
        ExpressionAttributeValues: { ':c': row.capturedAt },
      }),
    );
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
  }
}
