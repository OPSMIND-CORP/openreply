#!/usr/bin/env bash
# Stop hook: in cloud sessions, Claude cannot finish while scripts/check.sh fails (three tries at most).
# Locally it does nothing: hooks run outside the sandbox and would repeat the checks on every turn.
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
cd "$CLAUDE_PROJECT_DIR" || exit 1

tries=/tmp/check.tries
log=/tmp/check.log

if bash scripts/check.sh > "$log" 2>&1; then
  rm -f "$tries"
  exit 0
fi

echo x >> "$tries"
if [ "$(wc -l < "$tries")" -gt 3 ]; then
  rm -f "$tries"
  echo '{"systemMessage": "scripts/check.sh is still failing after three tries. Do not merge without looking at it."}'
  exit 0
fi

tail -n 60 "$log" >&2
echo "scripts/check.sh failed. Fix the cause (do not skip or weaken tests) and try again." >&2
exit 2
