variable "aws_region" {
  default = "ap-south-2"
}

variable "environment" {
  default = "dev"
}

variable "instance_name" {}

variable "instance_type" {
  default = "t3.small"
}

variable "my_ip" { default = "0.0.0.0/0" }