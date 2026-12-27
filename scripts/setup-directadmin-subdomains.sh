#!/usr/bin/env bash
# Configure the three public subdomains on DirectAdmin/LiteSpeed when the
# hosting package cannot create domain pointers/aliases (domainptr=0):
#
#   schools.schoolarhubug.com      -> public/schools.html
#   partnership.schoolarhubug.com  -> public/partnership.html
#   payments.schoolarhubug.com     -> public/payments.html
#
# Each subdomain keeps its own DirectAdmin document root. The script copies the
# proper page as index.html plus the shared static assets, writes an .htaccess
# that serves those files and redirects all other page paths (login, portals,
# legal pages) to the canonical apex, and installs a small PHP proxy for /api/*
# so same-origin API calls reach the main Node.js app.
#
# Re-run this script after deploying updated files from public/ so subdomains
# receive the latest app.js, style.css, logo and page HTML.
#
# Usage:
#   bash scripts/setup-directadmin-subdomains.sh
# Optional overrides:
#   APP_ROOT=/home/schoolar/domains/schoolarhubug.com/public_html
#   DOMAINS_ROOT=/home/schoolar/domains
#   APEX_ORIGIN=https://schoolarhubug.com
set -euo pipefail

APP_ROOT="${APP_ROOT:-/home/schoolar/domains/schoolarhubug.com/public_html}"
PUBLIC_DIR="${PUBLIC_DIR:-$APP_ROOT/public}"
DOMAINS_ROOT="${DOMAINS_ROOT:-$(dirname "$(dirname "$APP_ROOT")")}"
APEX_ORIGIN="${APEX_ORIGIN:-https://schoolarhubug.com}"
APEX_HOST="${APEX_HOST:-${APEX_ORIGIN#https://}}"
ASSETS="style.css app.js logo.png favicon.svg login-hero.jpg login-hero.webp"

if [ ! -f "$PUBLIC_DIR/schools.html" ] || [ ! -f "$PUBLIC_DIR/partnership.html" ] || [ ! -f "$PUBLIC_DIR/payments.html" ]; then
  echo "Missing subdomain pages under $PUBLIC_DIR" >&2
  exit 1
fi

if ! command -v php >/dev/null 2>&1; then
  echo "php CLI is required on the server for syntax checks" >&2
  exit 1
fi

echo "Configuring subdomains under $DOMAINS_ROOT from $PUBLIC_DIR"

for spec in "schools:schools.html" "partnership:partnership.html" "payments:payments.html"; do
  sub="${spec%%:*}"
  page="${spec##*:}"
  root="$DOMAINS_ROOT/$sub.schoolarhubug.com/public_html"

  echo "--- $sub.schoolarhubug.com ($page) ---"
  mkdir -p "$root"

  # Serve the page at / and at its own filename.
  cp "$PUBLIC_DIR/$page" "$root/index.html"
  cp "$PUBLIC_DIR/$page" "$root/$page"

  # Shared assets used by all public pages (origin-relative URLs).
  for asset in $ASSETS; do
    if [ -f "$PUBLIC_DIR/$asset" ]; then
      cp "$PUBLIC_DIR/$asset" "$root/$asset"
    fi
  done
  if [ -d "$PUBLIC_DIR/images" ]; then
    rm -rf "$root/images"
    cp -R "$PUBLIC_DIR/images" "$root/images"
  fi

  # Same-origin API proxy to the main Node.js app on the apex domain.
  cat > "$root/api-proxy.php" <<'PHP'
<?php
// Proxy /api/* requests from this subdomain to the main Schoolar Hub UG app.
$uri = isset($_SERVER['REQUEST_URI']) ? $_SERVER['REQUEST_URI'] : '/api';
if (strpos($uri, '/') !== 0) { $uri = '/' . $uri; }
if ($uri !== '/api' && strpos($uri, '/api/') !== 0 && strpos($uri, '/api?') !== 0) {
    http_response_code(404);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(array('message' => 'Not found'));
    exit;
}
$target = '__APEX_ORIGIN__' . $uri;
$method = isset($_SERVER['REQUEST_METHOD']) ? strtoupper($_SERVER['REQUEST_METHOD']) : 'GET';
$body = file_get_contents('php://input');
if ($body === false) { $body = ''; }
$headers = array();
$forward = array(
    'CONTENT_TYPE' => 'Content-Type',
    'HTTP_ACCEPT' => 'Accept',
    'HTTP_AUTHORIZATION' => 'Authorization',
    'HTTP_X_REQUESTED_WITH' => 'X-Requested-With'
);
foreach ($forward as $key => $name) {
    if (!empty($_SERVER[$key])) { $headers[] = $name . ': ' . $_SERVER[$key]; }
}
$headers[] = 'Expect:';
$ch = curl_init($target);
$responseHeaders = array();
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);
if ($method !== 'GET' && $method !== 'HEAD') {
    curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
}
curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
curl_setopt($ch, CURLOPT_FOLLOWLOCATION, false);
curl_setopt($ch, CURLOPT_CONNECTTIMEOUT, 10);
curl_setopt($ch, CURLOPT_TIMEOUT, 30);
curl_setopt($ch, CURLOPT_HEADERFUNCTION, function ($curl, $line) use (&$responseHeaders) {
    $len = strlen($line);
    $trimmed = trim($line);
    if ($trimmed !== '') { $responseHeaders[] = $trimmed; }
    return $len;
});
$result = curl_exec($ch);
if ($result === false) {
    $err = curl_error($ch);
    curl_close($ch);
    http_response_code(502);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(array('message' => 'API proxy request failed.', 'error' => $err));
    exit;
}
$status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
$contentType = curl_getinfo($ch, CURLINFO_CONTENT_TYPE);
curl_close($ch);
http_response_code($status);
$skip = array('transfer-encoding', 'connection', 'keep-alive', 'content-length', 'content-encoding');
foreach ($responseHeaders as $line) {
    if (stripos($line, 'HTTP/') === 0) { continue; }
    $pos = strpos($line, ':');
    if ($pos === false) { continue; }
    $name = trim(substr($line, 0, $pos));
    if (in_array(strtolower($name), $skip, true)) { continue; }
    header($line, false);
}
if ($contentType) { header('Content-Type: ' . $contentType, true); }
echo $result;
PHP
  # Fill in the configured apex origin and syntax-check the proxy.
  sed -i "s|__APEX_ORIGIN__|${APEX_ORIGIN}|g" "$root/api-proxy.php"
  php -l "$root/api-proxy.php" >/dev/null

  cat > "$root/.htaccess" <<HTACCESS
RewriteEngine On

# Send API requests to the local PHP proxy, which forwards them to the main app.
RewriteCond %{REQUEST_URI} ^/api(/|\\?|\$)
RewriteRule ^api(/.*)?\$ api-proxy.php [L,QSA]

# Serve local assets and this subdomain's own page files directly.
RewriteCond %{REQUEST_FILENAME} -f [OR]
RewriteCond %{REQUEST_FILENAME} -d
RewriteRule ^ - [L]

# Every other page lives on the canonical apex origin.
RewriteRule ^(.*)\$ ${APEX_ORIGIN}/\$1 [R=302,L,QSA]

<IfModule mod_headers.c>
  Header always set Content-Security-Policy "default-src 'self';base-uri 'self';font-src 'self' data:;form-action 'self';frame-ancestors 'none';img-src 'self' data: https:;object-src 'none';script-src 'self' https://nardopay.com;script-src-attr 'none';style-src 'self' 'unsafe-inline';connect-src 'self'"
  Header always set Referrer-Policy "same-origin"
  Header always set X-Content-Type-Options "nosniff"
  Header always set Cross-Origin-Resource-Policy "cross-origin"
</IfModule>
HTACCESS
  echo "OK: $root"
done

echo "Done. Verify:"
echo "  curl -s $APEX_ORIGIN/ >/dev/null"
echo "  curl -s https://schools.schoolarhubug.com/ | grep 'data-page=\"schools\"'"
echo "  curl -s https://partnership.schoolarhubug.com/ | grep 'data-page=\"partnership\"'"
echo "  curl -s https://payments.schoolarhubug.com/ | grep 'data-page=\"payments\"'"
