#!/bin/bash
# Runs ON the Oracle server after GitHub Actions has copied the code there.
# Usage: DOMAIN=example.com [AUTO_DOMAIN=1] bash ~/realestate/deploy/remote-deploy.sh
# Settings (KEY=value lines, including secrets) arrive on stdin, so they never
# show up in logs or in the process list.
set -euo pipefail

APP_DIR="$HOME/realestate"
DATA_DIR="$HOME/realestate-data"
ENV_FILE="$HOME/realestate.env"
DOMAIN="${DOMAIN:-}"

# Read the settings first, before anything else can consume stdin.
SETTINGS="$(cat)"

echo "==> Waiting for first-boot setup to finish (only slow on a brand-new server)"
cloud-init status --wait >/dev/null 2>&1 || true
if ! command -v node >/dev/null || ! systemctl cat realestate >/dev/null 2>&1; then
  echo "==> Server not set up yet: running the one-time setup now (about 5 minutes)"
  if ! command -v apt-get >/dev/null; then
    echo "ERROR: this server is not Ubuntu. Create the instance with the Canonical Ubuntu image (DEPLOY.md, step 2)." >&2
    exit 1
  fi
  sudo bash "$APP_DIR/deploy/oracle-setup.sh" </dev/null
fi

echo "==> Writing settings"
ALLOWED='^(ADMIN_PASSWORD|SITE_NAME|GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET|PUBLIC_BASE_URL|ADMIN_EMAILS|DEFAULT_OWNER_EMAIL|COOKIE_SECURE|MLS_(PROVIDER|NAME|BOARD|BASE_URL|DATASET|TOKEN_URL|SCOPE|CLIENT_ID|CLIENT_SECRET|ACCESS_TOKEN|SYNC_MINUTES|FULL_SYNC_DAYS|PHOTO_BATCH|WEBHOOK_SECRET)|ANTHROPIC_API_KEY|ANTHROPIC_MODEL|AI_PROVIDER|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|SMTP_URL|MAIL_FROM|JOBS)='
umask 077
printf '%s\n' "$SETTINGS" | grep -E "$ALLOWED" > "$ENV_FILE.new" || true
mv "$ENV_FILE.new" "$ENV_FILE"
umask 022
echo "    settings: $(cut -d= -f1 "$ENV_FILE" | tr '\n' ' ')"

echo "==> Installing dependencies"
cd "$APP_DIR"
npm ci --omit=dev --no-audit --no-fund

echo "==> Updating the database (a backup is taken before any change)"
DEFAULT_OWNER_EMAIL="$(grep -E '^DEFAULT_OWNER_EMAIL=' "$ENV_FILE" | cut -d= -f2- || true)"
DATA_DIR="$DATA_DIR" DEFAULT_OWNER_EMAIL="$DEFAULT_OWNER_EMAIL" npm run migrate --silent

echo "==> Adding sample listings (first deploy only)"
DATA_DIR="$DATA_DIR" npm run seed --silent

echo "==> Restarting the website"
sudo systemctl restart realestate
for i in $(seq 1 30); do
  curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:3000/healthz >/dev/null || { sudo journalctl -u realestate -n 50 --no-pager; exit 1; }
echo "    website is running"

STATE="$HOME/realestate-https.state"
if [ -n "$DOMAIN" ]; then
  echo "==> HTTPS certificate"
  # A domain you own also gets www.; an automatic address (AUTO_DOMAIN=1) does not.
  NAMES="$DOMAIN"; [ "${AUTO_DOMAIN:-}" = 1 ] || NAMES="$DOMAIN www.$DOMAIN"
  # Port 80 must answer Let's Encrypt's check: keep serving the app there meanwhile.
  if sudo test -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem"; then
    sudo bash "$APP_DIR/deploy/nginx-site.sh" https "$DOMAIN" "$(cat "$STATE.names" 2>/dev/null || echo "$DOMAIN")"
  else
    sudo bash "$APP_DIR/deploy/nginx-site.sh" http
  fi
  certbot_for() { # names...
    local args=(); for n in "$@"; do args+=(-d "$n"); done
    sudo certbot certonly --webroot -w /var/www/letsencrypt --cert-name "$DOMAIN" "${args[@]}" \
      --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring --expand \
      --deploy-hook "systemctl reload nginx" >/tmp/certbot.log 2>&1
  }
  # shellcheck disable=SC2086
  if certbot_for $NAMES || { [ "$NAMES" != "$DOMAIN" ] && certbot_for "$DOMAIN" && NAMES="$DOMAIN"; }; then
    sudo bash "$APP_DIR/deploy/nginx-site.sh" https "$DOMAIN" "$NAMES"
    printf 'CERT=%q\nNAMES=%q\n' "$DOMAIN" "$NAMES" > "$STATE"
    printf '%s\n' "$NAMES" > "$STATE.names"
    echo "    ok: certificate ready; port 443 serves the site (renews automatically)"
  else
    echo "WARNING: no HTTPS certificate yet. Let's Encrypt said:"
    grep -iE 'detail|error|problem|limit' /tmp/certbot.log | grep -v -i 'saving debug' | tail -5 | sed 's/^/    /' || true
    echo "    Check that the domain's DNS A record points to this server, then deploy again."
    sudo bash "$APP_DIR/deploy/nginx-site.sh" http
    rm -f "$STATE"
    # The site stays on HTTP, so cookies must work without HTTPS.
    sed -i -e "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=http://$DOMAIN|" -e "s|^COOKIE_SECURE=.*|COOKIE_SECURE=false|" "$ENV_FILE"
    sudo systemctl restart realestate
    for i in $(seq 1 30); do curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1 && break; sleep 1; done
  fi
  rm -f /tmp/certbot.log
else
  sudo bash "$APP_DIR/deploy/nginx-site.sh" http
  rm -f "$STATE"
fi

echo "==> Checking public access on this server (nginx and firewall)"
# 1. nginx must answer on port 80 and pass requests to the app.
if ! curl -fsS --max-time 5 http://127.0.0.1/healthz >/dev/null 2>&1; then
  echo "    nginx is not answering on port 80: restarting it"
  sudo systemctl enable --now nginx >/dev/null 2>&1 || true
  sudo systemctl restart nginx || true
  if ! curl -fsS --max-time 5 http://127.0.0.1/healthz >/dev/null 2>&1; then
    echo "    still not answering: re-running the server setup"
    sudo bash "$APP_DIR/deploy/oracle-setup.sh" </dev/null
  fi
fi
curl -fsS --max-time 5 http://127.0.0.1/healthz >/dev/null \
  || { echo "ERROR: nginx does not reach the app on port 80" >&2; sudo nginx -t || true; exit 1; }
echo "    ok: nginx serves the app on port 80"
if sudo ss -ltn | grep -qE '(0\.0\.0\.0|\*|\[::\]):80\s'; then
  echo "    ok: port 80 listens on all addresses"
else
  echo "    WARNING: nothing listens on 0.0.0.0:80"
fi

# 2. The server's own firewall (Oracle's Ubuntu image rejects everything but SSH).
#    The ACCEPT rules must come before Oracle's REJECT rule.
changed=no
for port in 80 443; do
  rules="$(sudo iptables -L INPUT --line-numbers -n)"
  first_accept=$(printf '%s\n' "$rules" | awk -v p="dpt:$port( |$)" '$2=="ACCEPT" && $0 ~ p {print $1; exit}')
  first_reject=$(printf '%s\n' "$rules" | awk '$2=="REJECT" || $2=="DROP" {print $1; exit}')
  if [ -z "$first_accept" ] || { [ -n "$first_reject" ] && [ "$first_accept" -gt "$first_reject" ]; }; then
    sudo iptables -I INPUT 1 -p tcp --dport "$port" -m state --state NEW -j ACCEPT
    changed=yes
  fi
  if command -v ufw >/dev/null && sudo ufw status | grep -q '^Status: active'; then
    sudo ufw allow "$port/tcp" >/dev/null
  fi
done
if [ "$changed" = yes ]; then
  sudo netfilter-persistent save >/dev/null 2>&1 || true
  echo "    fixed: opened TCP 80 and 443 in the server firewall"
else
  echo "    ok: server firewall allows TCP 80 and 443"
fi

echo "==> Deploy finished"
