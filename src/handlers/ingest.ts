import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { S3Event } from 'aws-lambda';
import { parseCsv } from '../lib/csv';
import { Lead, leadSchema } from '../lib/lead';
import { env, log } from '../lib/log';

// Clients live outside the handler so warm invocations reuse their connections.
const s3 = new S3Client({});
const sqs = new SQSClient({});

export interface IngestResult {
  file: string;
  valid: number;
  invalid: { row: number; error: string }[];
}

/**
 * Triggered when a CSV lands in the uploads bucket. Validates every row and fans the
 * valid ones out to SQS, so enrichment scales per message instead of per file.
 */
export async function handler(event: S3Event): Promise<IngestResult[]> {
  const queueUrl = env('QUEUE_URL');
  const results: IngestResult[] = [];

  for (const record of event.Records) {
    const bucket = record.s3.bucket.name;
    const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, ' '));
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const rows = parseCsv(await object.Body!.transformToString('utf-8'));

    const valid: Lead[] = [];
    const invalid: IngestResult['invalid'] = [];
    rows.forEach((row, i) => {
      const parsed = leadSchema.safeParse(row);
      if (parsed.success) valid.push(parsed.data);
      // +2: header is line 1, and humans count from 1.
      else invalid.push({ row: i + 2, error: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ') });
    });

    await sendInBatches(queueUrl, valid, key);
    log('info', 'file ingested', { file: key, rows: rows.length, valid: valid.length, invalid: invalid.length });
    if (invalid.length) log('warn', 'invalid rows', { file: key, invalid: invalid.slice(0, 50) });
    results.push({ file: key, valid: valid.length, invalid });
  }
  return results;
}

/** SQS accepts at most 10 messages per batch call, and a batch can partially fail. */
async function sendInBatches(queueUrl: string, leads: Lead[], sourceFile: string) {
  for (let i = 0; i < leads.length; i += 10) {
    let entries = leads.slice(i, i + 10).map((lead, j) => ({
      Id: String(i + j),
      MessageBody: JSON.stringify({ lead, sourceFile }),
    }));
    for (let attempt = 1; entries.length && attempt <= 3; attempt++) {
      const res = await sqs.send(new SendMessageBatchCommand({ QueueUrl: queueUrl, Entries: entries }));
      const failedIds = new Set((res.Failed ?? []).map((f) => f.Id));
      entries = entries.filter((e) => failedIds.has(e.Id));
    }
    if (entries.length) throw new Error(`failed to enqueue ${entries.length} leads after 3 attempts`);
  }
}
