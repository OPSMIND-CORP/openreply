#!/usr/bin/env bash
# Starts the web app on :3000 with an in-memory Postgres (PGlite) and fake credentials.
# The worker is NOT started: with real tokens it would send real DMs.
# Redis is optional: without it, pages that touch the queue report an error and /api/health says so.
set -euo pipefail
cd "$(dirname "$0")/../../.."
port=54331
trap 'pkill -P $$ 2>/dev/null; kill $(jobs -p) 2>/dev/null' EXIT INT TERM

npx -y @electric-sql/pglite-socket@0.3.4 -p "$port" -m 20 &
for _ in $(seq 60); do (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && break; sleep 1; done

# Exported values win over a local .env, so a real one is never used here.
export DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:$port/postgres?sslmode=disable" \
  REDIS_URL=redis://127.0.0.1:6379 NEXTAUTH_URL=http://localhost:3000 \
  NEXTAUTH_SECRET=local-verify-secret CRON_SECRET=local-verify-cron \
  ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  RESEND_API_KEY=re_test EMAIL_FROM="OpenReply <login@example.com>" EMAIL_SERVER= \
  INSTAGRAM_APP_ID=test INSTAGRAM_APP_SECRET=test FACEBOOK_APP_SECRET=test \
  WEBHOOK_VERIFY_TOKEN=local-verify STT_URL= OFFICE_API_SECRET= OFFICE_TEMPLATE_AUTOMATION_ID=

npm run -s db:generate
npm run -s db:migrate
npx next dev --port 3000 &
wait
