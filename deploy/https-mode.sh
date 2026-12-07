#!/bin/bash
# Run on the server by the deploy workflow once it has tested HTTPS from the internet.
#   https-mode.sh on   send all visitors to HTTPS (port 80 redirects)
#   https-mode.sh off  HTTPS is not reachable: serve the site over HTTP only
set -euo pipefail
STATE="$HOME/realestate-https.state"   # written by remote-deploy.sh: CERT and NAMES
ENV_FILE="$HOME/realestate.env"
[ -f "$STATE" ] || { echo "No HTTPS certificate on this server."; exit 0; }
# shellcheck source=/dev/null
. "$STATE"
DIR="$(cd "$(dirname "$0")" && pwd)"
PRIMARY="${NAMES%% *}"

set_base() { # url cookie_secure
  sed -i -e "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=$1|" -e "s|^COOKIE_SECURE=.*|COOKIE_SECURE=$2|" "$ENV_FILE"
  sudo systemctl restart realestate
  for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1 && return 0; sleep 1; done
  return 1
}

case "${1:-}" in
  on)  sudo bash "$DIR/nginx-site.sh" redirect "$CERT" "$NAMES"
       echo "    HTTPS is on: http:// now redirects to https://" ;;
  off) sudo bash "$DIR/nginx-site.sh" http
       set_base "http://$PRIMARY" false
       rm -f "$STATE"
       echo "    HTTPS is off: the site is served over HTTP" ;;
  *)   echo "usage: https-mode.sh on|off" >&2; exit 2 ;;
esac
