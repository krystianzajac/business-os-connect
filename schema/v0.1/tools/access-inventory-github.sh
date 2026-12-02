#!/usr/bin/env bash
# Read-only access inventory via the broker (GET only). Builds observations and pipes them to access-inventory.mjs.
# usage: tools/access-inventory-github.sh [OWNER] [--json]   (env: ABOS_EXPECTED_PERMISSIONS as JSON allowlist)
# A 403 is recorded as "denied" (reported as UNKNOWN_NOT_OBSERVABLE), never as an empty result.
# Only counts, flags and permission levels are kept; no hook configs, keys or tokens are stored.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BROKER="${ABOS_GH_BROKER:-$HOME/.ai-business-os/bin/abos-gh-app}"
HOME_DIR="${ABOS_HOME:-$HOME/.ai-business-os}"
args=(); for a in "$@"; do args+=("$a"); done
OWNER=""; fmt=()
for a in ${args[@]+"${args[@]}"}; do
  if [ "$a" = "--json" ]; then fmt=(--json); else OWNER="$a"; fi
done
[ -n "$OWNER" ] || OWNER="${ABOS_OWNER:-$(cat "$HOME_DIR/config/owner" 2>/dev/null || true)}"
[ -n "$OWNER" ] || { echo "access-inventory: set ABOS_OWNER or $HOME_DIR/config/owner" >&2; exit 2; }
[[ "$OWNER" =~ ^[A-Za-z0-9-]+$ ]] || { echo "access-inventory: bad owner" >&2; exit 2; }

obs="$(mktemp "${TMPDIR:-/tmp}/access.XXXXXX" 2>/dev/null || TMPDIR=/tmp mktemp)"; err="$(mktemp "${TMPDIR:-/tmp}/access.XXXXXX" 2>/dev/null || TMPDIR=/tmp mktemp)"; trap 'rm -f "$obs" "$err"' EXIT
BODY=""; STATUS=""
# get PATH -> sets STATUS (ok|denied|error) and BODY
get() {
  if BODY="$("$BROKER" api "$1" 2>"$err")"; then STATUS=ok
  elif grep -q '403' "$err"; then STATUS=denied; BODY=""
  else STATUS=error; BODY=""; fi
}
# record SUBJECT CHECK JQ_FILTER : appends one observation; data comes from $BODY via the filter when ok
record() {
  local data=null
  if [ "$STATUS" = ok ]; then data="$(jq -c "$3" <<<"$BODY" 2>/dev/null)" || { STATUS=error; data=null; }; fi
  [ -n "$data" ] || data=null
  jq -nc --arg s "$1" --arg c "$2" --arg st "$STATUS" --argjson d "$data" '{subject:$s, check:$c, status:$st, data:$d}' >>"$obs"
}

get "/installation/repositories?per_page=100"
if [ "$STATUS" != ok ]; then
  jq -nc --arg st "$STATUS" '{subject:"app", check:"installation_repositories", status:$st, data:null}' >>"$obs"
  repos=""
else
  repos="$(jq -r --arg o "$OWNER" '.repositories[]? | select(.owner.login == $o) | .name' <<<"$BODY" 2>/dev/null)"
fi

for r in $repos; do
  [[ "$r" =~ ^[A-Za-z0-9._-]+$ ]] || continue
  S="repo:$OWNER/$r"; P="/repos/$OWNER/$r"
  get "$P"; record "$S" repo '{default_branch, visibility, private}'
  branch=""; [ "$STATUS" = ok ] && branch="$(jq -r '.default_branch // empty' <<<"$BODY" 2>/dev/null)"
  if [[ "$branch" =~ ^[A-Za-z0-9._/-]+$ ]]; then
    get "$P/branches/$branch"; record "$S" branch_protection '{branch: .name, protected}'
  fi
  get "$P/rulesets"; record "$S" rulesets '{count: length}'
  get "$P/hooks"; record "$S" hooks '{count: length}'
  get "$P/keys"; record "$S" deploy_keys '{count: length}'
  get "$P/collaborators"; record "$S" collaborators '{count: length, members: [.[] | {login, role: .role_name}]}'
done

# The App's own token permissions. The broker's status output is text with a line containing perms={...};
# JSON output is also accepted. If neither parses, the check is recorded as an error, never skipped silently.
st="$("$BROKER" status 2>/dev/null)" || st=""
perms="$(jq -c '(.permissions // .installation.permissions) | select(type=="object")' <<<"$st" 2>/dev/null || true)"
if [ -z "$perms" ]; then perms="$(printf '%s\n' "$st" | sed -n 's/.*perms=\({.*}\).*/\1/p' | head -1)"; jq -e 'type=="object"' <<<"$perms" >/dev/null 2>&1 || perms=""; fi
if [ -n "${perms:-}" ]; then
  jq -nc --argjson d "$perms" '{subject:"app", check:"app_permissions", status:"ok", data:$d}' >>"$obs"
else
  jq -nc '{subject:"app", check:"app_permissions", status:"error", data:{reason:"broker status did not expose parseable permissions"}}' >>"$obs"
fi

margs=(); [ -n "${ABOS_EXPECTED_PERMISSIONS:-}" ] && margs=(--expected "$ABOS_EXPECTED_PERMISSIONS")
jq -s '.' "$obs" | node "$HERE/access-inventory.mjs" - ${margs[@]+"${margs[@]}"} ${fmt[@]+"${fmt[@]}"}
