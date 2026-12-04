#!/usr/bin/env bash
# R-DB-1 proof: run the store suites against TLS Postgres (verify-full) and through a
# transaction-mode PgBouncer, changing only environment variables between runs.
#   scripts/portability.sh            both runs
#   scripts/portability.sh tls|pooler one run
set -euo pipefail
cd "$(dirname "$0")/.."
F=docker-compose.portability.yml
export CERT_DIR="$(mktemp -d)"
cleanup() { docker compose -f "$F" down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$CERT_DIR"; }
trap cleanup EXIT

# A throwaway CA and a server certificate for localhost.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=tripcanvas-test-ca" -keyout "$CERT_DIR/ca.key" -out "$CERT_DIR/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" -keyout "$CERT_DIR/server.key" -out "$CERT_DIR/server.csr" 2>/dev/null
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\n' > "$CERT_DIR/san.ext"
openssl x509 -req -in "$CERT_DIR/server.csr" -CA "$CERT_DIR/ca.crt" -CAkey "$CERT_DIR/ca.key" -CAcreateserial -days 1 -out "$CERT_DIR/server.crt" -extfile "$CERT_DIR/san.ext" 2>/dev/null
chmod 644 "$CERT_DIR"/*

docker compose -f "$F" up -d --wait

SUITES=(server/store.test.ts server/preconditions.test.ts server/import.test.ts server/api.test.ts server/http.test.ts server/mcp-tools.test.ts server/verify.test.ts server/places.test.ts server/session-tz.test.ts)
WHICH="${1:-all}"

if [[ "$WHICH" == all || "$WHICH" == tls ]]; then
  echo "== TLS, sslmode=verify-full =="
  TEST_DATABASE_URL="postgres://trip:trip@localhost:54330/postgres?sslmode=verify-full&sslrootcert=$CERT_DIR/ca.crt" \
    npx tsx --test "${SUITES[@]}"
  echo "== TLS with a wrong CA must fail clearly =="
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=other-ca" -keyout "$CERT_DIR/o.key" -out "$CERT_DIR/other-ca.crt" 2>/dev/null
  if TEST_DATABASE_URL="postgres://trip:trip@localhost:54330/postgres?sslmode=verify-full&sslrootcert=$CERT_DIR/other-ca.crt" \
      npx tsx --test server/store.test.ts >/dev/null 2>&1; then
    echo "ERROR: connecting with the wrong CA unexpectedly worked" >&2; exit 1
  fi
fi

if [[ "$WHICH" == all || "$WHICH" == pooler ]]; then
  echo "== transaction-mode pooler for application queries, direct for setup =="
  TEST_DATABASE_URL="postgres://trip:trip@127.0.0.1:54330/postgres?sslmode=disable" \
  TEST_POOLER_URL="postgres://trip:trip@127.0.0.1:54331/postgres" \
    npx tsx --test "${SUITES[@]}"
fi
