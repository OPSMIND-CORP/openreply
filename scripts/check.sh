#!/usr/bin/env bash
# Same checks as CI, minus the production build. No services or secrets needed.
# Runs from a fresh clone. Exits non-zero and lists what failed.
set -uo pipefail
cd "$(dirname "$0")/.."

logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
names=(); pids=(); failed=()
run() { # run <name> <command...>: starts the check in the background
  local name=$1; shift
  "$@" > "$logs/${#names[@]}" 2>&1 &
  names+=("$name"); pids+=("$!")
}
finish() { # waits for every check and prints its output in order
  local i
  for i in "${!pids[@]}"; do
    wait "${pids[$i]}" || failed+=("${names[$i]}")
    echo "== ${names[$i]}"; cat "$logs/$i"
  done
}

if [ ! -d node_modules ]; then
  npm ci || { echo "FAILED: npm ci"; exit 1; }
fi
export DATABASE_URL="${DATABASE_URL:-postgresql://postgres:postgres@localhost:5432/openreply}"
npm run -s db:generate || { echo "FAILED: prisma generate"; exit 1; }
run "typecheck" npm run -s typecheck
run "lint" npm run -s lint
run "tests" npm test
finish

if [ ${#failed[@]} -gt 0 ]; then
  printf 'FAILED: %s\n' "${failed[@]}"
  exit 1
fi
echo "All checks passed (next build is left to CI)."
