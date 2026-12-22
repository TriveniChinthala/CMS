#!/bin/bash
set -e

# Log everything
exec > >(tee /var/log/user-data.log) 2>&1

echo "===== Starting EC2 Bootstrap ====="

# Update packages
apt-get update -y
apt-get upgrade -y

# Install required packages
apt-get install -y \
    git \
    curl \
    unzip \
    nginx \
    build-essential \
    jq \
    ca-certificates \
    gnupg

# AWS CLI v2
#############################################

if ! command -v aws >/dev/null 2>&1; then

  echo "Installing AWS CLI v2..."

  curl -fsSL \
    "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" \
    -o /tmp/awscliv2.zip

  rm -rf /tmp/aws

  unzip -q /tmp/awscliv2.zip -d /tmp

  /tmp/aws/install

  rm -rf /tmp/aws
  rm -f /tmp/awscliv2.zip

fi

echo "AWS CLI:"
aws --version

echo "jq:"
jq --version

# Install Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs

# Install pnpm
npm install -g pnpm

# Install PM2
npm install -g pm2

# Create application directory
mkdir -p /home/ubuntu/cms

# Give ubuntu ownership
chown -R ubuntu:ubuntu /home/ubuntu/cms
chown -R ubuntu:ubuntu /var/www/html

# Remove default Nginx configuration
rm -f /etc/nginx/sites-enabled/default

# Create Nginx configuration
cat > /etc/nginx/sites-available/cms <<'NGINX'
${nginx_config}
NGINX

# Enable CMS configuration
ln -sf /etc/nginx/sites-available/cms /etc/nginx/sites-enabled/cms

# Test Nginx configuration
nginx -t

# Enable and restart Nginx
systemctl enable nginx
systemctl restart nginx

echo "Server provisioning completed."