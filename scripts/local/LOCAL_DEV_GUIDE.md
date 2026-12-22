# Local Development Guide — CMS & Agent_Worker

## Prerequisites
- **Node.js 24+** and **pnpm** (`CMS`)
- **Python 3.12+** with virtual environments:
  - `.local\worker` (Worker dependencies from `Agent_Worker`)
  - `.local\.venv-moto` (`moto[server]`, `boto3`, `requests`)
- **PostgreSQL 16+** (`psql` and `pg_ctl` on `PATH`, or set `$env:CMS_LOCAL_PG_BIN`, or register via `.local\agent-lab-current.json`). Isolated local lab runs on `127.0.0.1:55780` (`cms_agent_int003c_test`), preserving any local `sciagencms_copy` on `:5432`.

## Single Authoritative Lifecycle Entrypoint: `CMS/scripts/local/cms-local.ps1`

Run all commands from the workspace root containing `CMS\` and `Agent_Worker\` (or set `$env:CMS_LOCAL_WORKSPACE`):

- **Start full stack** (Isolated PostgreSQL `:55780` + Moto S3/SQS `:55781` + CMS Backend `:3000` + Python Worker + Vite Frontend `:5173`):
  ```powershell
  .\CMS\scripts\local\cms-local.ps1 -Action Start
  ```
- **Health check & copy login password**:
  ```powershell
  .\CMS\scripts\local\cms-local.ps1 -Action Health -CopyPassword
  ```
- **Stop cleanly** (saves Moto S3/SQS checkpoint before stopping):
  ```powershell
  .\CMS\scripts\local\cms-local.ps1 -Action Stop
  ```
- **Restart / Safe Rebuild** (refuses to overwrite `CMS\backend\dist` while an active `node.exe` process is running from it):
  ```powershell
  .\CMS\scripts\local\cms-local.ps1 -Action Restart
  .\CMS\scripts\local\cms-local.ps1 -Action Stop
  .\CMS\scripts\local\cms-local.ps1 -Action Build
  .\CMS\scripts\local\cms-local.ps1 -Action Start
  ```

## Browser Login
- **URL**: `http://127.0.0.1:5173/login`
- **Tenant**: `int003c-01-primary`
- **Operator**: `int003c-01-primary@fixture.invalid`
- **Reviewer**: `reviewer@fixture.invalid`
- **Password**: Run `.\CMS\scripts\local\cms-local.ps1 -Action Health -CopyPassword` to copy the generated fixture password to clipboard.

## Transitioning from Moto to Live AWS
No code changes are required. Replace `AGENT_ISOLATED_TEST=true` / `AGENT_ISOLATED_AWS_ENDPOINT_URL` with:
- `AGENT_REGULAR_ACTIVATION=true`
- Real AWS `AGENT_REQUESTS_QUEUE_URL`, `AGENT_RESPONSES_QUEUE_URL`, `AGENT_SQS_REGION`, versioned S3 buckets, and IAM workload credentials
- Restricted PostgreSQL Worker DSN using `sslmode=verify-full`
