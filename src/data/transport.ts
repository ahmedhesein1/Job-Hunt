import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { TRANSPORT_CHAIN, type Transport, type TransportState } from '../sources/linkedin/transport';
import { ddb, tableName } from './client';
import { keys } from './keys';

/** `SOURCE#<id>` / `TRANSPORT`: the transport a source currently uses (see transport.ts). */
export async function getTransportState(sourceId: string): Promise<TransportState | undefined> {
  const result = await ddb().send(new GetCommand({ TableName: tableName(), Key: keys.sourceTransport(sourceId), ConsistentRead: true }));
  const item = result.Item;
  if (!item || !TRANSPORT_CHAIN.includes(item.current as Transport)) return undefined;
  return {
    current: item.current as Transport,
    failedCycles: Number(item.failedCycles ?? 0),
    since: Number(item.since ?? 0),
    lastProbeAt: item.lastProbeAt === undefined ? undefined : Number(item.lastProbeAt),
  };
}

export async function saveTransportState(sourceId: string, state: TransportState): Promise<void> {
  await ddb().send(
    new PutCommand({
      TableName: tableName(),
      Item: {
        ...keys.sourceTransport(sourceId),
        entity: 'SOURCE_TRANSPORT',
        sourceId,
        current: state.current,
        failedCycles: state.failedCycles,
        since: state.since,
        ...(state.lastProbeAt === undefined ? {} : { lastProbeAt: state.lastProbeAt }),
      },
    }),
  );
}
