# Leadflow

A serverless lead-enrichment pipeline on AWS. Drop a CSV of leads in S3; each row is validated, scored and stored in DynamoDB, and the sales team reads the hot ones from an authenticated HTTP API. Everything is provisioned with **Terraform** and deployed by **GitHub Actions through OIDC**, with no AWS keys stored anywhere.

![CI](https://github.com/lucassgonz/leadflow/actions/workflows/ci.yml/badge.svg)

## Why this project

Lead-generation automations are a big part of my day job, but I usually build them in n8n or Make. I wanted to show the same kind of flow as cloud infrastructure: event-driven, retry-safe, observable and reproducible from code.

## Architecture

```mermaid
flowchart LR
  U[CSV upload] --> S3[(S3 uploads<br/>encrypted, 30-day expiry)]
  S3 -- ObjectCreated *.csv --> I[λ ingest<br/>parse + validate]
  I -- SendMessageBatch x10 --> Q[[SQS leads]]
  Q -- batch of 10, max 5 concurrent --> E[λ enrich<br/>score + store]
  Q -- after 3 failed receives --> DLQ[[SQS DLQ]]
  E -- conditional PutItem --> D[(DynamoDB<br/>GSI tier-score)]
  API[API Gateway HTTP<br/>GET /leads, IAM auth] --> QL[λ query] --> D
  DLQ & E & I & QL -. alarms .-> CW[CloudWatch] --> SNS[SNS email]
```

## Decisions, and the problem each one solves

| Problem | Decision |
|---|---|
| A 50,000-row CSV would time out a single Lambda | `ingest` only validates and fans out rows to SQS, so enrichment scales per message |
| One bad row shouldn't block the file | Invalid rows are logged with line number and reason; valid rows continue |
| One bad message shouldn't re-run the other nine in its batch | `ReportBatchItemFailures`: only failed message ids go back to the queue |
| Messages that fail forever | Redrive to a DLQ after 3 receives, plus an alarm when the DLQ is non-empty |
| SQS delivers at least once, so duplicates happen | Items keyed by email, written with a condition so an older message never overwrites a newer score |
| SendMessageBatch can partially fail | Only the failed entries are retried, up to 3 times |
| A huge upload could overload DynamoDB or a downstream API | `maximum_concurrency = 5` on the event source mapping |
| "Why is this lead hot?" | Scoring is a pure, rule-based function that returns its `reasons` |
| Reads must not get slower as the table grows | A GSI (`tier`, `score`) serves the API with a `Query`, never a `Scan` |
| Lead data is personal data (LGPD) | Encryption at rest, public access blocked, uploads expire after 30 days, and the API requires IAM (SigV4) auth |
| Least privilege | One IAM role per function, each allowed exactly the actions it uses on exactly one resource |
| Long-lived AWS keys in CI are a liability | GitHub OIDC role restricted to this repo's `main` branch. It can manage only `leadflow-*` roles and cannot modify itself. |
| Cost | Pay-per-request DynamoDB, arm64 Lambdas, 14-day log retention. Idle cost is close to zero. |

## Stack

TypeScript (strict) · AWS Lambda (Node.js 22, arm64) · S3 · SQS + DLQ · DynamoDB · API Gateway HTTP API · CloudWatch + SNS · Terraform (AWS provider 6, S3 backend with native locking) · esbuild · Jest + aws-sdk-client-mock · GitHub Actions with OIDC

## Run it

```bash
npm install
npm test          # 16 tests: CSV parsing, scoring, and each handler against mocked AWS clients
npm run build     # bundles dist/<handler>/index.js
```

Deploy (first time, from your machine with admin credentials):

```bash
cd infra
terraform init -backend-config="bucket=<your-state-bucket>" -backend-config="region=sa-east-1"
terraform apply -var="env=dev" -var="alert_email=you@example.com"
aws s3 cp ../samples/leads.csv s3://$(terraform output -raw upload_bucket)/
```

After that, save the `deploy_role_arn` output as the `AWS_DEPLOY_ROLE_ARN` secret and the state bucket name as `TF_STATE_BUCKET`. From then on, every pull request runs tests, a build, `terraform fmt` and `terraform validate`, and every push to `main` also runs `plan` and `apply`.

## Project layout

```
src/handlers/   ingest.ts · enrich.ts · query.ts   (one Lambda each)
src/lib/        csv.ts · lead.ts (schema + scoring) · log.ts
infra/          main.tf · variables.tf · outputs.tf · github-oidc.tf
test/           unit tests and handler tests with mocked AWS SDK clients
```

## What I'd add next

- Enrichment from an external API (company size by domain) behind a circuit breaker
- A Step Functions version for comparison, with per-file progress tracking
- LocalStack in CI to run the handlers against real AWS APIs
