#!/bin/bash
set -e

cd /home/ubuntu/cms

echo "Loading production secrets from AWS Secrets Manager..."
SECRET_JSON=$(aws secretsmanager get-secret-value \
  --secret-id "cms/prod/backend" \
  --region ap-south-2 \
  --query SecretString \
  --output text)

if [ -z "$SECRET_JSON" ] || [ "$SECRET_JSON" = "None" ]; then
  echo "ERROR: Could not retrieve production secret."
  exit 1
fi

echo "$SECRET_JSON" | jq -r 'to_entries | .[] | "\(.key)=\(.value)"' > /home/ubuntu/cms/backend/.env
chmod 600 /home/ubuntu/cms/backend/.env
chown ubuntu:ubuntu /home/ubuntu/cms/backend/.env

# Runtime packages only. The release was built in CI (deploy-prod.yml,
# build-and-upload) and already contains backend/dist and frontend/dist/public;
# nothing is built on this instance. The bundle keeps native modules such as
# sharp external, so they still come from this install.
pnpm install --frozen-lockfile

if [ ! -f /home/ubuntu/cms/backend/dist/index.mjs ] || [ ! -f /home/ubuntu/cms/frontend/dist/public/index.html ]; then
  echo "ERROR: release has no build output (backend/dist or frontend/dist/public missing)."
  exit 1
fi

# Web capture: Chrome for Testing + AppArmor profile. Near-instant once installed. Never fails
# the deploy: capture just stays off. The backend finds Chrome at the script's install path
# (WEB_CAPTURE_CHROME_PATH overrides it, WEB_CAPTURE_ENABLED=false turns capture off).
sudo env "PATH=$PATH" bash /home/ubuntu/cms/scripts/install-web-capture-chrome.sh \
  || echo "WARNING: web capture Chrome setup failed; capture stays off."

cd /home/ubuntu/cms/backend

# kill_timeout 70 s: the backend drains running bulk jobs/exports for up to
# SHUTDOWN_DRAIN_MS (default 60 s) on SIGINT before exiting (tracker M8); pm2's
# 1.6 s default would SIGKILL it mid-drain. An existing process keeps the
# kill_timeout it was started with — `pm2 delete cms-backend` once to adopt it.
pm2 restart cms-backend --update-env || pm2 start pnpm --name "cms-backend" --kill-timeout 70000 -- start
pm2 save

cd /home/ubuntu/cms/frontend

sudo rm -rf /var/www/html/*
sudo cp -r dist/public/* /var/www/html/
sudo chown -R ubuntu:ubuntu /var/www/html/

pm2 status
sudo nginx -t
sudo systemctl is-active nginx

echo "Deployment completed on $(hostname)."