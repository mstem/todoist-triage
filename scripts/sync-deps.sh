#!/bin/bash
# Installs a package's locked dependencies when its package-lock.json has
# changed since the last install. Usage: sync-deps.sh <dir> [<dir> ...]
# Records the lockfile's hash in node_modules/.lock-sha after each install.
# Exits non-zero if an install fails, leaving the old node_modules in place.
set -uo pipefail
export PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

status=0
for dir in "$@"; do
  lock="$dir/package-lock.json"
  stamp="$dir/node_modules/.lock-sha"
  [ -f "$lock" ] || continue
  want="$(shasum -a 256 "$lock" | cut -d' ' -f1)"
  have="$(cat "$stamp" 2>/dev/null || true)"
  [ "$want" = "$have" ] && continue
  echo "sync-deps: $lock changed, running npm ci in $dir" >&2
  if (cd "$dir" && npm ci --no-audit --no-fund >&2); then
    echo "$want" > "$stamp"
  else
    echo "sync-deps: npm ci failed in $dir; keeping old packages" >&2
    status=1
  fi
done
exit $status
