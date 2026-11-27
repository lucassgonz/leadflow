output "upload_bucket" {
  value       = aws_s3_bucket.uploads.bucket
  description = "Drop CSV files here to start the pipeline."
}

output "api_url" {
  value = "${aws_apigatewayv2_api.http.api_endpoint}/leads"
}

output "table_name" {
  value = aws_dynamodb_table.leads.name
}

output "dlq_url" {
  value = aws_sqs_queue.dlq.url
}
