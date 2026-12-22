#############################################
# Default VPC
#############################################

data "http" "my_ip" {
  url = "https://checkip.amazonaws.com"
}

data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
}

#############################################
# Latest Ubuntu 24.04 LTS
#############################################

data "aws_ami" "ubuntu" {
  most_recent = true

  owners = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

data "aws_secretsmanager_secret" "cms_prod_backend" {
  name = "cms/prod/backend"
}
#############################################
# EC2 IAM Role
#############################################

resource "aws_iam_role" "cms_prod_ec2_role" {
  name = "cms-prod-ec2-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Effect = "Allow"

        Principal = {
          Service = "ec2.amazonaws.com"
        }

        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = {
    Name        = "cms-prod-ec2-role"
    Environment = var.environment
  }
}
resource "aws_iam_role_policy" "cms_prod_secrets" {
  name = "cms-prod-secrets-read"
  role = aws_iam_role.cms_prod_ec2_role.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Effect = "Allow"

        Action = [
          "secretsmanager:GetSecretValue"
        ]

        Resource = data.aws_secretsmanager_secret.cms_prod_backend.arn
      }
    ]
  })
}
resource "aws_iam_instance_profile" "cms_prod_ec2_profile" {
  name = "cms-prod-ec2-profile"

  role = aws_iam_role.cms_prod_ec2_role.name
}
#############################################
# Generate SSH Key
#############################################

resource "tls_private_key" "production" {
  algorithm = "RSA"
  rsa_bits  = 4096
}

resource "local_file" "private_key" {
  filename        = "${path.module}/production.pem"
  content         = tls_private_key.production.private_key_pem
  file_permission = "0400"
}

resource "aws_key_pair" "production" {
  key_name   = "${var.instance_name}-key"
  public_key = tls_private_key.production.public_key_openssh
}

#############################################
# Security Group
#############################################

resource "aws_security_group" "production" {
  name        = "${var.instance_name}-sg"
  description = "Production Security Group"
  vpc_id      = data.aws_vpc.default.id

  ingress {
    description = "SSH"

    from_port = 22
    to_port   = 22
    protocol  = "tcp"

    cidr_blocks = [
      "${chomp(data.http.my_ip.response_body)}/32"
    ]
  }

  ingress {
    description = "HTTP"

    from_port = 80
    to_port   = 80
    protocol  = "tcp"

    cidr_blocks = ["0.0.0.0/0"]

  }

  ingress {
    description = "HTTPS"

    from_port = 443
    to_port   = 443
    protocol  = "tcp"

    cidr_blocks = [
      "0.0.0.0/0"
    ]
  }

  egress {

    from_port = 0
    to_port   = 0
    protocol  = "-1"

    cidr_blocks = [
      "0.0.0.0/0"
    ]
  }

  tags = {
    Name        = "${var.instance_name}-sg"
    Environment = var.environment
  }
}

#############################################
# EC2 Instance
#############################################

resource "aws_instance" "production" {

  ami           = data.aws_ami.ubuntu.id
  instance_type = var.instance_type

  subnet_id = data.aws_subnets.default.ids[0]

  vpc_security_group_ids = [
    aws_security_group.production.id
  ]

  key_name             = aws_key_pair.production.key_name
  iam_instance_profile = aws_iam_instance_profile.cms_prod_ec2_profile.name

  user_data = templatefile("${path.module}/userdata.sh", {
    nginx_config = file("${path.module}/nginx.conf")
  })

  associate_public_ip_address = true

  # IMDSv2 only: a token-less request (e.g. an SSRF) cannot read instance credentials.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {

    volume_size = 30
    volume_type = "gp3"
    encrypted   = true

    delete_on_termination = true
  }

  tags = {
    Name        = var.instance_name
    Environment = var.environment
  }
}

#############################################
# Elastic IP
#############################################

resource "aws_eip" "production" {

  domain = "vpc"

  instance = aws_instance.production.id

  tags = {
    Name = "${var.instance_name}-eip"
  }
}

# 1. Establish trust with GitHub
resource "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"

  client_id_list = [
    "sts.amazonaws.com"
  ]

  thumbprint_list = [
    "6938fd4d98bab03faadb97b34396831e3780aea1"
  ]
}
# 2. Create a deployment role that GitHub can assume
resource "aws_iam_role" "github_deploy_role" {
  name = "github-actions-deploy-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
        Action    = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          }

          StringLike = {
            "token.actions.githubusercontent.com:sub" = "repo:Sciagen-ai@305791230/CMS@1302625470:*"
          }
        }
      }
    ]
  })
}
