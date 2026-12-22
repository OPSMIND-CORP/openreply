---
name: verify
description: Check an OpenReply change against the running app with fake credentials. Use after changing the app, the API routes or the worker, before calling it done.
---

# Verify a change

1. Run `bash scripts/check.sh`. If it fails, fix the cause first.
2. In the background, run `bash .claude/skills/verify/start.sh`. It is ready when `http://localhost:3000/login`
   answers. It uses an in-memory Postgres and fake credentials, and does not start the worker.
3. Exercise the part you changed, with one input that should work and one that should fail. For the webhook:
   - `GET /api/webhook?hub.mode=subscribe&hub.verify_token=local-verify&hub.challenge=123` returns 200; a wrong token
     returns 403.
   - `POST /api/webhook` without a valid signature returns 401.
4. For UI changes, open the page in a browser if one is available, at 390 px and 1440 px, and check the console.
5. Stop the process you started.
6. Show what you saw, including the failing input, and say what you could not test.

Limits: without Redis on port 6379, `/api/health` takes about 15 seconds and queue-backed pages fail. Dashboard pages
need a login email, so they redirect to `/login` here. Worker behaviour (`lib/queue/dm-worker.ts`, `lib/flows`) is
covered by the tests; do not try it with real tokens, because it would message real people.
