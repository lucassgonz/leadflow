variable "region" {
  type    = string
  default = "sa-east-1"
}

variable "env" {
  type    = string
  default = "dev"
  validation {
    condition     = contains(["dev", "staging", "prod"], var.env)
    error_message = "env must be dev, staging or prod."
  }
}

variable "enrich_max_concurrency" {
  type        = number
  default     = 5
  description = "Max concurrent enrich Lambdas reading the queue (minimum 2)."
}

variable "alert_email" {
  type        = string
  default     = ""
  description = "Where alarm notifications go. Empty disables the subscription."
}
