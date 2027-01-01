#!/usr/bin/env bash
set -euo pipefail

MCROUTER_DIR="${MCROUTER_DIR:-$HOME/.pi/agent/extensions/mcrouter}"
SWARM_DIR="${SWARM_DIR:-$HOME/.pi/agent/git/github.com/degidevops/pi-swarm-suite}"
MCROUTER_PIN="68d858ed761fd821b4551a3241f3cff4f333e774"
SWARM_PIN="a367e80416ac0da485c8b1bed3ee8471e0ee3016"

usage() {
  echo "Usage: scripts/sync-upstream.sh [--check|mcrouter|swarm|all]"
}

check_repo() {
  local dir="$1" name="$2"
  if [[ ! -d "$dir/.git" ]]; then
    echo "missing git repo for $name: $dir" >&2
    exit 1
  fi
}

head_of() {
  git -C "$1" rev-parse HEAD
}

check_drift() {
  local failed=0
  for pair in "mcrouter:$MCROUTER_DIR:$MCROUTER_PIN" "swarm:$SWARM_DIR:$SWARM_PIN"; do
    IFS=: read -r name dir pin <<<"$pair"
    check_repo "$dir" "$name"
    local head
    head="$(head_of "$dir")"
    if [[ "$head" == "$pin" ]]; then
      echo "$name: pinned ($head)"
    else
      echo "$name: DRIFT upstream=$head pinned=$pin" >&2
      failed=1
    fi
  done
  return "$failed"
}

extract() {
  local name="$1" dir="$2" dest="$3"
  check_repo "$dir" "$name"
  mkdir -p "$dest/$name"
  case "$name" in
    mcrouter)
      cp -R "$dir/core.ts" "$dir/types.ts" "$dir/index.ts" "$dir/test" "$dest/$name/" 2>/dev/null || true
      ;;
    swarm)
      for path in src skills; do
        [[ -e "$dir/$path" ]] && cp -R "$dir/$path" "$dest/$name/"
      done
      ;;
  esac
  echo "$name extracted at $(head_of "$dir") -> $dest/$name"
}

target="${1:-all}"
if [[ "$target" == "--help" || "$target" == "-h" ]]; then
  usage
  exit 0
fi
if [[ "$target" == "--check" ]]; then
  check_drift
  exit $?
fi

dest="$(mktemp -d)"
case "$target" in
  mcrouter) extract mcrouter "$MCROUTER_DIR" "$dest" ;;
  swarm) extract swarm "$SWARM_DIR" "$dest" ;;
  all)
    extract mcrouter "$MCROUTER_DIR" "$dest"
    extract swarm "$SWARM_DIR" "$dest"
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac

echo "Extraction only. Inspect diffs, port selected behavior into evolution/core/, add conformance tests, then update docs/UPSTREAM.md."
echo "Temporary extraction: $dest"
