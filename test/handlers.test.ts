import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import type { APIGatewayProxyEventV2, S3Event, SQSEvent } from 'aws-lambda';
import { handler as enrich } from '../src/handlers/enrich';
import { handler as ingest } from '../src/handlers/ingest';
import { handler as query } from '../src/handlers/query';

const s3 = mockClient(S3Client);
const sqs = mockClient(SQSClient);
const ddb = mockClient(DynamoDBDocumentClient);

beforeAll(() => {
  process.env.QUEUE_URL = 'https://sqs.test/leads';
  process.env.TABLE_NAME = 'leads';
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
beforeEach(() => {
  s3.reset();
  sqs.reset();
  ddb.reset();
});

const s3Event = (key: string) =>
  ({ Records: [{ s3: { bucket: { name: 'uploads' }, object: { key } } }] }) as unknown as S3Event;

const csvBody = (text: string) => ({ Body: { transformToString: async () => text } }) as never;

describe('ingest', () => {
  it('validates rows and sends valid ones to SQS in batches of 10', async () => {
    const rows = Array.from({ length: 23 }, (_, i) => `lead${i}@acme.com,Lead ${i},Acme`);
    s3.on(GetObjectCommand).resolves(csvBody(['email,name,company', ...rows, 'broken,,'].join('\n')));
    sqs.on(SendMessageBatchCommand).resolves({ Failed: [] });

    const [result] = await ingest(s3Event('uploads/march+leads.csv'));

    expect(result).toMatchObject({ file: 'uploads/march leads.csv', valid: 23 });
    expect(result!.invalid).toHaveLength(1);
    expect(result!.invalid[0]!.row).toBe(25);
    const batches = sqs.commandCalls(SendMessageBatchCommand).map((c) => c.args[0].input.Entries!.length);
    expect(batches).toEqual([10, 10, 3]);
  });

  it('retries only the entries SQS reported as failed', async () => {
    s3.on(GetObjectCommand).resolves(csvBody('email,name,company\na@a.com,A,X\nb@b.com,B,Y'));
    sqs
      .on(SendMessageBatchCommand)
      .resolvesOnce({ Failed: [{ Id: '1', SenderFault: false, Code: 'InternalError' }] })
      .resolves({ Failed: [] });

    await ingest(s3Event('f.csv'));

    const calls = sqs.commandCalls(SendMessageBatchCommand);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args[0].input.Entries!.map((e) => e.Id)).toEqual(['1']);
  });
});

const sqsEvent = (...bodies: string[]) =>
  ({ Records: bodies.map((body, i) => ({ messageId: `m${i}`, body })) }) as unknown as SQSEvent;

const message = (email: string) =>
  JSON.stringify({ lead: { email, name: 'Ana', company: 'Acme', title: 'CEO', employees: 300, country: 'BR' }, sourceFile: 'f.csv' });

describe('enrich', () => {
  it('scores and stores leads with an idempotent conditional write', async () => {
    ddb.on(PutCommand).resolves({});
    const res = await enrich(sqsEvent(message('ana@acme.com')));

    expect(res.batchItemFailures).toEqual([]);
    const input = ddb.commandCalls(PutCommand)[0]!.args[0].input;
    expect(input.Item).toMatchObject({ pk: 'LEAD#ana@acme.com', tier: 'hot', score: 100 });
    expect(input.ConditionExpression).toContain('attribute_not_exists(pk)');
  });

  it('reports only the failed messages so the rest of the batch is not retried', async () => {
    ddb.on(PutCommand).resolves({});
    const res = await enrich(sqsEvent(message('ok@acme.com'), 'not json', message('bad-email')));
    expect(res.batchItemFailures).toEqual([{ itemIdentifier: 'm1' }, { itemIdentifier: 'm2' }]);
  });

  it('treats "a newer version already exists" as success', async () => {
    ddb.on(PutCommand).rejects(new ConditionalCheckFailedException({ message: 'exists', $metadata: {} }));
    expect((await enrich(sqsEvent(message('ana@acme.com')))).batchItemFailures).toEqual([]);
  });

  it('retries on throttling or other DynamoDB errors', async () => {
    ddb.on(PutCommand).rejects(new Error('ProvisionedThroughputExceededException'));
    expect((await enrich(sqsEvent(message('ana@acme.com')))).batchItemFailures).toHaveLength(1);
  });
});

describe('query', () => {
  const get = (qs: Record<string, string>) => query({ queryStringParameters: qs } as unknown as APIGatewayProxyEventV2);

  it('queries the GSI, highest score first, and returns a cursor', async () => {
    ddb.on(QueryCommand).resolves({ Items: [{ pk: 'LEAD#a@a.com', email: 'a@a.com', score: 90 }], LastEvaluatedKey: { pk: 'x' } });
    const res = (await get({ tier: 'hot', minScore: '80' })) as { statusCode: number; body: string };

    const input = ddb.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(input).toMatchObject({ IndexName: 'tier-score', ScanIndexForward: false });
    expect(input.ExpressionAttributeValues).toEqual({ ':tier': 'hot', ':min': 80 });
    const body = JSON.parse(res.body);
    expect(body.data).toEqual([{ email: 'a@a.com', score: 90 }]);
    expect(body.nextCursor).toBeTruthy();
  });

  it('rejects bad parameters with 400', async () => {
    expect(((await get({ tier: 'lukewarm' })) as { statusCode: number }).statusCode).toBe(400);
    expect(((await get({ cursor: '%%%' })) as { statusCode: number }).statusCode).toBe(400);
  });
});
