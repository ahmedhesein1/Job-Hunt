import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { setDdbClient } from '../../../src/data/client';
import { deleteIndeedInboxRow, listIndeedInbox, putIndeedInboxRows, type IndeedInboxWrite } from '../../../src/data/indeed-inbox';
import type { IndeedCard } from '../../../src/sources/indeed/cards';

vi.mock('../../../src/lib/time', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/time')>()),
  sleep: vi.fn(async () => undefined),
}));

type Input = Record<string, unknown>;
type Reply = (command: { input: Input; constructor: { name: string } }) => unknown;

const TABLE = 'jobfinder-test';
const NOW = Date.parse('2026-12-21T14:20:00Z');

function fakeClient(reply: Reply) {
  const sent: Array<{ name: string; input: Input }> = [];
  const client = {
    send: async (command: { input: Input; constructor: { name: string } }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      return reply(command);
    },
  } as unknown as DynamoDBDocumentClient;
  setDdbClient(client);
  return sent;
}

const card: IndeedCard = { title: 'Backend Developer', company: 'Acme', createdAtMs: NOW, jobTypes: [], easyApply: false };
const rows = (n: number): IndeedInboxWrite[] => Array.from({ length: n }, (_, i) => ({ sourceJobId: `id${i}`, queries: ['backend developer'], capturedAt: NOW, card }));
type PutRequest = { PutRequest: { Item: Input } };
const putsOf = (input: Input) => (input.RequestItems as Record<string, PutRequest[]>)[TABLE] ?? [];

afterEach(() => vi.clearAllMocks());

describe('putIndeedInboxRows', () => {
  it('writes 25 rows per batch into the inbox partition with a TTL', async () => {
    // Arrange
    const sent = fakeClient(() => ({}));

    // Act
    await putIndeedInboxRows(rows(30), NOW);

    // Assert
    expect(sent.map((s) => putsOf(s.input).length)).toEqual([25, 5]);
    expect(putsOf(sent[0]!.input)[0]!.PutRequest.Item).toEqual({
      PK: 'INDEED#INBOX',
      SK: 'JOB#id0',
      entity: 'INDEED_INBOX',
      sourceJobId: 'id0',
      queries: ['backend developer'],
      capturedAt: NOW,
      card,
      ttl: Math.floor(NOW / 1000) + 7 * 24 * 60 * 60,
    });
  });

  it('retries the items DynamoDB left unprocessed', async () => {
    // Arrange
    let calls = 0;
    const sent = fakeClient((command) => {
      calls += 1;
      return calls === 1 ? { UnprocessedItems: { [TABLE]: putsOf(command.input).slice(0, 2) } } : {};
    });

    // Act
    await putIndeedInboxRows(rows(3), NOW);

    // Assert
    expect(sent.map((s) => putsOf(s.input).map((p) => p.PutRequest.Item.SK))).toEqual([['JOB#id0', 'JOB#id1', 'JOB#id2'], ['JOB#id0', 'JOB#id1']]);
  });

  it('gives up after five attempts', async () => {
    // Arrange
    const sent = fakeClient((command) => ({ UnprocessedItems: { [TABLE]: putsOf(command.input) } }));

    // Act / Assert
    await expect(putIndeedInboxRows(rows(1), NOW)).rejects.toThrow('1 Indeed inbox row(s) not written after 5 attempts');
    expect(sent).toHaveLength(5);
  });
});

describe('listIndeedInbox', () => {
  it('pages through the inbox partition until it has enough rows', async () => {
    // Arrange
    const item = (i: number) => ({ PK: 'INDEED#INBOX', SK: `JOB#id${i}`, sourceJobId: `id${i}`, queries: ['software engineer', 7], capturedAt: NOW, card });
    let page = 0;
    const sent = fakeClient(() => {
      page += 1;
      return page === 1 ? { Items: [item(0), item(1)], LastEvaluatedKey: { PK: 'INDEED#INBOX', SK: 'JOB#id1' } } : { Items: [item(2)] };
    });

    // Act
    const result = await listIndeedInbox(3);

    // Assert
    expect(sent.map((s) => [s.input.Limit, s.input.ExclusiveStartKey])).toEqual([
      [3, undefined],
      [1, { PK: 'INDEED#INBOX', SK: 'JOB#id1' }],
    ]);
    expect(sent[0]!.input).toMatchObject({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': 'INDEED#INBOX' } });
    expect(result.map((r) => r.sk)).toEqual(['JOB#id0', 'JOB#id1', 'JOB#id2']);
    expect(result[0]).toEqual({ sk: 'JOB#id0', sourceJobId: 'id0', queries: ['software engineer'], capturedAt: NOW, card });
  });
});

describe('deleteIndeedInboxRow', () => {
  it('deletes the row only while it still holds the capture that was read', async () => {
    // Arrange
    const sent = fakeClient(() => ({}));

    // Act
    await deleteIndeedInboxRow({ sk: 'JOB#id0', capturedAt: NOW });

    // Assert
    expect(sent[0]).toEqual({
      name: 'DeleteCommand',
      input: {
        TableName: TABLE,
        Key: { PK: 'INDEED#INBOX', SK: 'JOB#id0' },
        ConditionExpression: 'attribute_not_exists(capturedAt) OR capturedAt = :c',
        ExpressionAttributeValues: { ':c': NOW },
      },
    });
  });

  it('leaves a row the browser job captured again since', async () => {
    // Arrange
    fakeClient(() => {
      throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
    });

    // Act / Assert
    await expect(deleteIndeedInboxRow({ sk: 'JOB#id0', capturedAt: NOW })).resolves.toBeUndefined();
  });

  it('surfaces any other failure', async () => {
    // Arrange
    fakeClient(() => {
      throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
    });

    // Act / Assert
    await expect(deleteIndeedInboxRow({ sk: 'JOB#id0', capturedAt: NOW })).rejects.toThrow('throttled');
  });
});
