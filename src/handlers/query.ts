import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { z } from 'zod';
import { env } from '../lib/log';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const params = z.object({
  tier: z.enum(['hot', 'warm', 'cold']).default('hot'),
  minScore: z.coerce.number().int().min(0).max(100).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().optional(),
});

const json = (statusCode: number, body: unknown): APIGatewayProxyResultV2 => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/**
 * GET /leads?tier=hot&minScore=80. Reads the `tier-score` GSI, highest score first,
 * with cursor pagination. A Query on an index, never a Scan, so cost stays flat as the table grows.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const parsed = params.safeParse(event.queryStringParameters ?? {});
  if (!parsed.success) return json(400, { error: parsed.error.issues.map((i) => i.message) });
  const { tier, minScore, limit, cursor } = parsed.data;

  let startKey: Record<string, unknown> | undefined;
  if (cursor) {
    try {
      startKey = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch {
      return json(400, { error: ['invalid cursor'] });
    }
  }

  const res = await ddb.send(
    new QueryCommand({
      TableName: env('TABLE_NAME'),
      IndexName: 'tier-score',
      KeyConditionExpression: 'tier = :tier AND score >= :min',
      ExpressionAttributeValues: { ':tier': tier, ':min': minScore },
      ScanIndexForward: false,
      Limit: limit,
      ExclusiveStartKey: startKey,
    }),
  );

  return json(200, {
    data: (res.Items ?? []).map(({ pk: _pk, ...lead }) => lead),
    nextCursor: res.LastEvaluatedKey ? Buffer.from(JSON.stringify(res.LastEvaluatedKey)).toString('base64url') : null,
  });
}
