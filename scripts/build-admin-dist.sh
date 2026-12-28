#!/usr/bin/env bash
set -euo pipefail
# Builds a completely separate Super Admin static site into ./dist-admin/
# so you can host Super Admin on its own private domain (e.g. ops.yourbrand.com).

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$ROOT_DIR/dist-admin"
PUBLIC_APP_URL="${1:-https://xyptora.github.io/clinicos-app/app/}"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/icons"

cp "$ROOT_DIR/supabase-config.js" "$OUT_DIR/supabase-config.js"
cp "$ROOT_DIR/icons/icon.svg" "$OUT_DIR/icons/icon.svg"
cp "$ROOT_DIR/admin/index.html" "$OUT_DIR/index.html"

# Fix parent relative paths for standalone root deployment
node -e '
const fs = require("fs");
const p = process.argv[1];
const appUrl = process.argv[2];
let html = fs.readFileSync(p, "utf8");
html = html.replace(/\.\.\/icons\/icon\.svg/g, "./icons/icon.svg");
html = html.replace(/\.\.\/supabase-config\.js(\?[^"]*)?/g, "./supabase-config.js$1");
html = html.replace(/\.\.\/app\//g, appUrl);
fs.writeFileSync(p, html);
' "$OUT_DIR/index.html" "$PUBLIC_APP_URL"

cat > "$OUT_DIR/robots.txt" <<'EOF'
User-agent: *
Disallow: /
EOF

cat > "$OUT_DIR/vercel.json" <<'EOF'
{
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "X-Robots-Tag", "value": "noindex, nofollow" },
        { "key": "X-Frame-Options", "value": "DENY" },
        { "key": "X-Content-Type-Options", "value": "nosniff" },
        { "key": "Cache-Control", "value": "no-store" }
      ]
    }
  ]
}
EOF

echo "OK standalone Super Admin build ready at: $OUT_DIR"
echo "Linked Clinic App URL: $PUBLIC_APP_URL"
