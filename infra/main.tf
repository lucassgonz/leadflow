terraform {
  required_version = ">= 1.9"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    archive = { source = "hashicorp/archive", version = "~> 2.7" }
  }

  # Remote state with native S3 locking. The bucket is created once by hand (or by a bootstrap stack).
  backend "s3" {
    key          = "leadflow/terraform.tfstate"
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { project = "leadflow", env = var.env, managed_by = "terraform" }
  }
}

locals {
  name     = "leadflow-${var.env}"
  handlers = toset(["ingest", "enrich", "query"])
}

# ---------------------------------------------------------------- storage

resource "aws_s3_bucket" "uploads" {
  bucket_prefix = "${local.name}-uploads-"
  force_destroy = var.env != "prod"
}

resource "aws_s3_bucket_public_access_block" "uploads" {
  bucket                  = aws_s3_bucket.uploads.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "uploads" {
  bucket = aws_s3_bucket.uploads.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

# Uploaded CSVs contain personal data; nothing needs them after ingestion.
resource "aws_s3_bucket_lifecycle_configuration" "uploads" {
  bucket = aws_s3_bucket.uploads.id
  rule {
    id     = "expire-uploads"
    status = "Enabled"
    filter {}
    expiration { days = 30 }
  }
}

resource "aws_dynamodb_table" "leads" {
  name         = "${local.name}-leads"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "tier"
    type = "S"
  }
  attribute {
    name = "score"
    type = "N"
  }

  # Serves GET /leads?tier=hot&minScore=80 as a Query, sorted by score.
  global_secondary_index {
    name            = "tier-score"
    hash_key        = "tier"
    range_key       = "score"
    projection_type = "ALL"
  }

  point_in_time_recovery { enabled = var.env == "prod" }
  server_side_encryption { enabled = true }
}

# ---------------------------------------------------------------- queue

resource "aws_sqs_queue" "dlq" {
  name                      = "${local.name}-leads-dlq"
  message_retention_seconds = 1209600 # 14 days to investigate and redrive
}

resource "aws_sqs_queue" "leads" {
  name = "${local.name}-leads"

  # Must be at least 6x the consumer's timeout, or messages reappear while still being processed.
  visibility_timeout_seconds = 6 * 30

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 3
  })
}

# ---------------------------------------------------------------- functions

data "archive_file" "fn" {
  for_each    = local.handlers
  type        = "zip"
  source_dir  = "${path.module}/../dist/${each.key}"
  output_path = "${path.module}/.build/${each.key}.zip"
}

resource "aws_iam_role" "fn" {
  for_each           = local.handlers
  name               = "${local.name}-${each.key}"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy_attachment" "logs" {
  for_each   = local.handlers
  role       = aws_iam_role.fn[each.key].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# Least privilege: each function gets exactly the actions it performs, on exactly one resource.
resource "aws_iam_role_policy" "ingest" {
  role   = aws_iam_role.fn["ingest"].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject"], Resource = "${aws_s3_bucket.uploads.arn}/*" },
      { Effect = "Allow", Action = ["sqs:SendMessage"], Resource = aws_sqs_queue.leads.arn },
    ]
  })
}

resource "aws_iam_role_policy" "enrich" {
  role   = aws_iam_role.fn["enrich"].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"], Resource = aws_sqs_queue.leads.arn },
      { Effect = "Allow", Action = ["dynamodb:PutItem"], Resource = aws_dynamodb_table.leads.arn },
    ]
  })
}

resource "aws_iam_role_policy" "query" {
  role   = aws_iam_role.fn["query"].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["dynamodb:Query"], Resource = "${aws_dynamodb_table.leads.arn}/index/tier-score" }]
  })
}

resource "aws_cloudwatch_log_group" "fn" {
  for_each          = local.handlers
  name              = "/aws/lambda/${local.name}-${each.key}"
  retention_in_days = 14
}

resource "aws_lambda_function" "fn" {
  for_each         = local.handlers
  function_name    = "${local.name}-${each.key}"
  role             = aws_iam_role.fn[each.key].arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"] # Graviton: cheaper per GB-second for this I/O-bound work
  handler          = "index.handler"
  filename         = data.archive_file.fn[each.key].output_path
  source_code_hash = data.archive_file.fn[each.key].output_base64sha256
  memory_size      = 256
  timeout          = 30

  environment {
    variables = {
      QUEUE_URL                           = aws_sqs_queue.leads.url
      TABLE_NAME                          = aws_dynamodb_table.leads.name
      AWS_NODEJS_CONNECTION_REUSE_ENABLED = "1"
    }
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.fn[each.key].name
  }
}

# ---------------------------------------------------------------- wiring

resource "aws_lambda_permission" "s3" {
  statement_id  = "AllowS3Invoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["ingest"].function_name
  principal     = "s3.amazonaws.com"
  source_arn    = aws_s3_bucket.uploads.arn
}

resource "aws_s3_bucket_notification" "uploads" {
  bucket = aws_s3_bucket.uploads.id
  lambda_function {
    lambda_function_arn = aws_lambda_function.fn["ingest"].arn
    events              = ["s3:ObjectCreated:*"]
    filter_suffix       = ".csv"
  }
  depends_on = [aws_lambda_permission.s3]
}

resource "aws_lambda_event_source_mapping" "enrich" {
  event_source_arn                   = aws_sqs_queue.leads.arn
  function_name                      = aws_lambda_function.fn["enrich"].arn
  batch_size                         = 10
  maximum_batching_window_in_seconds = 5
  function_response_types            = ["ReportBatchItemFailures"]
  # Caps concurrency so a 100k-row upload cannot exhaust DynamoDB or a downstream API.
  scaling_config { maximum_concurrency = var.enrich_max_concurrency }
}

# ---------------------------------------------------------------- HTTP API

resource "aws_apigatewayv2_api" "http" {
  name          = "${local.name}-api"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "query" {
  api_id                 = aws_apigatewayv2_api.http.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.fn["query"].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "leads" {
  api_id             = aws_apigatewayv2_api.http.id
  route_key          = "GET /leads"
  target             = "integrations/${aws_apigatewayv2_integration.query.id}"
  authorization_type = "AWS_IAM" # callers sign requests with SigV4; no public, unauthenticated reads of PII
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.http.id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = 50
    throttling_rate_limit  = 20
  }
}

resource "aws_lambda_permission" "api" {
  statement_id  = "AllowApiGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.fn["query"].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.http.execution_arn}/*/*/leads"
}

# ---------------------------------------------------------------- alarms

resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  count     = var.alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# Anything in the DLQ means a lead was lost to automation and needs a human.
resource "aws_cloudwatch_metric_alarm" "dlq" {
  alarm_name          = "${local.name}-dlq-not-empty"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "errors" {
  for_each            = local.handlers
  alarm_name          = "${local.name}-${each.key}-errors"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.fn[each.key].function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 5
  comparison_operator = "GreaterThanThreshold"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
