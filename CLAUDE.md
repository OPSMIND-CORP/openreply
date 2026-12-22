@AGENTS.md

# OpenReply

Self-hosted comment-to-DM automation for Instagram. This is a public fork: do not commit anything about a private
deployment (hosts, IPs, account names, customer data). Upstream code and docs are in English; keep them that way.

- `bash scripts/check.sh` runs types, lint and tests in about 10 seconds, with no services. CI also runs `next build`.
- The `verify` skill starts the app with fake credentials so you can try a change.
- There are two processes. `npm run dev` serves the app and receives webhooks; `npm run worker` sends the DMs. The
  worker runs raw TypeScript through `tsx`, so a passing `next build` says nothing about it.
- With real tokens the worker messages real people. Never start it just to test something.
- Automated sends go through the queue in `lib/queue`, because Meta caps private replies per hour. Only the inbox,
  where a person types the reply, sends from a route.
- Meta retries webhooks, so handling the same event twice must not send twice.
- `/api/office/*` answers 503 unless both `OFFICE_API_SECRET` and `OFFICE_TEMPLATE_AUTOMATION_ID` are set. That is
  intended: a deployment that does not use it stays closed.
- Migrations are applied by the web deploy, never by the worker, which may have no database access at build time.

When reviewing changes, follow `REVIEW.md`.
