import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { leadSchema, scoreLead, ScoredLead } from '../lib/lead';
import { env, log } from '../lib/log';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/**
 * Scores each lead and stores it. Uses partial batch responses: only the messages
 * that failed go back to the queue (and to the DLQ after maxReceiveCount), instead
 * of re-processing the whole batch of 10.
 */
export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const table = env('TABLE_NAME');
  const failures: SQSBatchResponse['batchItemFailures'] = [];

  await Promise.all(
    event.Records.map(async (record) => {
      try {
        const body = JSON.parse(record.body) as { lead: unknown; sourceFile: string };
        const lead = leadSchema.parse(body.lead);
        const item: ScoredLead = {
          ...lead,
          ...scoreLead(lead),
          sourceFile: body.sourceFile,
          scoredAt: new Date().toISOString(),
        };
        await save(table, item);
      } catch (err) {
        log('error', 'enrich failed', { messageId: record.messageId, error: (err as Error).message });
        failures.push({ itemIdentifier: record.messageId });
      }
    }),
  );

  return { batchItemFailures: failures };
}

/**
 * Idempotent write keyed by email. SQS is at-least-once, so the same lead can arrive
 * twice; the condition keeps the newest score and never lets an old message overwrite it.
 */
async function save(table: string, item: ScoredLead) {
  try {
    await ddb.send(
      new PutCommand({
        TableName: table,
        Item: { pk: `LEAD#${item.email}`, ...item },
        ConditionExpression: 'attribute_not_exists(pk) OR scoredAt < :now',
        ExpressionAttributeValues: { ':now': item.scoredAt },
      }),
    );
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) return; // a newer version is already stored
    throw err;
  }
}
