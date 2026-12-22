#############################################
# Database backups — S3 bucket + EC2 access
#
# Destination for the nightly pg_dump taken by the backend itself
# (backend/src/services/backup.ts, scheduled at 03:00 by services/scheduler.ts).
# Point the app at it with BACKUP_S3_BUCKET in the cms/<env>/backend secret.
#
# NOTE: the PostgreSQL server itself is NOT managed in this Terraform. It is an
# externally-provisioned instance that this stack only ever sees as a
# DATABASE_URL secret at deploy time, so nothing here can configure native
# RDS automated snapshots. If that database really is RDS, its snapshot
# retention must be verified out-of-band — see
# backend/scripts/RUNBOOK-BACKUP-RESTORE.md. This bucket is a second,
# independent copy, not a replacement for that.
#############################################

data "aws_caller_identity" "current" {}

variable "backup_bucket_name" {
  description = "Override the generated backups bucket name. Leave null to derive one."
  type        = string
  default     = null
}

variable "backup_retention_days" {
  description = "Days to keep a database dump in S3 before it expires."
  type        = number
  default     = 30
}

locals {
  # S3 bucket names are globally unique, so the account id is part of the
  # default. Names are immutable — changing this replaces the bucket.
  backup_bucket_name = coalesce(
    var.backup_bucket_name,
    "cms-${var.environment}-db-backups-${data.aws_caller_identity.current.account_id}"
  )
}

resource "aws_s3_bucket" "db_backups" {
  bucket = local.backup_bucket_name

  tags = {
    Name        = local.backup_bucket_name
    Environment = var.environment
    Purpose     = "postgresql-backups"
  }
}

# Versioning turns an overwritten or deleted dump into a recoverable previous
# version rather than a hole in the backup history. It is also what makes the
# noncurrent-version expiry rule below meaningful.
resource "aws_s3_bucket_versioning" "db_backups" {
  bucket = aws_s3_bucket.db_backups.id

  versioning_configuration {
    status = "Enabled"
  }
}

# Backups are a full copy of every tenant's data — encrypted at rest, and the
# bucket is never public under any circumstance.
resource "aws_s3_bucket_server_side_encryption_configuration" "db_backups" {
  bucket = aws_s3_bucket.db_backups.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "db_backups" {
  bucket = aws_s3_bucket.db_backups.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "db_backups" {
  bucket = aws_s3_bucket.db_backups.id

  # The bucket's own versioning must exist before the noncurrent-version rule
  # means anything.
  depends_on = [aws_s3_bucket_versioning.db_backups]

  rule {
    id     = "expire-old-backups"
    status = "Enabled"

    # Empty filter = the whole bucket. Required by the AWS provider v6 schema.
    filter {}

    expiration {
      days = var.backup_retention_days
    }

    noncurrent_version_expiration {
      noncurrent_days = var.backup_retention_days
    }
  }

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"

    filter {}

    # A dump is tens/hundreds of MB, so the SDK uploads it multipart. An
    # interrupted upload otherwise leaves parts that are billed but invisible.
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

#############################################
# EC2 instance role → backups bucket
#
# Scoped to this one bucket. Deliberately NO s3:DeleteObject: the app only ever
# writes new keys, and expiry is the lifecycle rule's job — a compromised
# instance should not be able to erase the backup history. GetObject is
# included so an operator on the box can pull a dump back down for a restore.
#############################################

resource "aws_iam_role_policy" "cms_prod_backups_s3" {
  name = "cms-${var.environment}-db-backups-s3"
  role = aws_iam_role.cms_prod_ec2_role.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid    = "ListBackupsBucket"
        Effect = "Allow"

        Action = [
          "s3:ListBucket"
        ]

        Resource = aws_s3_bucket.db_backups.arn
      },
      {
        Sid    = "ReadWriteBackupObjects"
        Effect = "Allow"

        Action = [
          "s3:PutObject",
          "s3:GetObject"
        ]

        Resource = "${aws_s3_bucket.db_backups.arn}/*"
      }
    ]
  })
}

output "db_backups_bucket" {
  description = "Set BACKUP_S3_BUCKET to this value in the backend's secret."
  value       = aws_s3_bucket.db_backups.bucket
}
