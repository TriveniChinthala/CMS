#!/bin/bash
# Installs the pinned Chrome for Testing used by web capture: sudo bash scripts/install-web-capture-chrome.sh
# The dev and qa deploy workflows run it on every deploy; when everything is already in place it exits in
# well under a second. Writes no secrets: it only prints the value for WEB_CAPTURE_CHROME_PATH.
set -euo pipefail

CHROME_VERSION="131.0.6778.204" # the version the capture engine is tested against
INSTALL_DIR="/opt/chrome-for-testing"
CHROME_BIN="$INSTALL_DIR/chrome/linux-$CHROME_VERSION/chrome-linux64/chrome"
PROFILE="/etc/apparmor.d/chrome-for-testing"

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: run with sudo." >&2
  exit 1
fi

userns_restricted() {
  [ -d /etc/apparmor.d ] && [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ]
}

# Fast path for deploys: everything already in place, nothing to do.
if [ -x "$CHROME_BIN" ] && { ! userns_restricted || grep -qF "$CHROME_BIN" "$PROFILE" 2>/dev/null; }; then
  echo "Web capture Chrome $CHROME_VERSION already set up."
  exit 0
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -y

# Chrome runtime libraries (libasound2 was renamed libasound2t64 on Ubuntu 24.04)
ASOUND=libasound2t64
apt-cache show "$ASOUND" >/dev/null 2>&1 || ASOUND=libasound2
apt-get install -y libnss3 libatk-bridge2.0-0 libgtk-3-0 libxkbcommon0 libgbm1 "$ASOUND" \
  libxcomposite1 libxdamage1 libxrandr2 libpango-1.0-0 libcairo2 fonts-liberation

if [ -x "$CHROME_BIN" ]; then
  echo "Chrome for Testing $CHROME_VERSION already installed."
else
  mkdir -p "$INSTALL_DIR"
  npx --yes @puppeteer/browsers@2 install "chrome@$CHROME_VERSION" --path "$INSTALL_DIR"
fi

if [ ! -x "$CHROME_BIN" ]; then
  echo "ERROR: expected binary not found at $CHROME_BIN" >&2
  exit 1
fi

# Readable/executable by the app user (pm2 runs as ubuntu), not writable by it.
chmod -R a+rX "$INSTALL_DIR"

# Ubuntu 23.10+/24.04 restrict unprivileged user namespaces via AppArmor; Chrome needs them for its own sandbox.
if userns_restricted; then
  cat > "$PROFILE" <<PROFILE_EOF
abi <abi/4.0>,
include <tunables/global>

profile chrome-for-testing $CHROME_BIN flags=(unconfined) {
  userns,

  include if exists <local/chrome-for-testing>
}
PROFILE_EOF
  apparmor_parser -r "$PROFILE"
  echo "AppArmor profile loaded: $PROFILE"
else
  echo "AppArmor userns restriction not active; no profile needed."
fi

echo
echo "Installed: $CHROME_BIN"
echo "Next: set WEB_CAPTURE_CHROME_PATH=$CHROME_BIN in AWS Secrets Manager for the environments that should have web capture,"
echo "  then redeploy so backend/.env picks it up."
echo "Unset = web capture stays off."
