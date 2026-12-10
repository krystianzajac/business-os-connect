#!/usr/bin/env bash
# Install tested copies (not symlinks) of the broker and watcher into $ABOS_HOME/bin.
# Live tools must never point at a working tree that is being edited.
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="${ABOS_HOME:-$HOME/.ai-business-os}/bin"
if [ "${1:-}" != "--skip-tests" ]; then
  log="$(mktemp "${TMPDIR:-/tmp}/abos-install-tests.XXXXXX")"
  if ! "$SRC/tests/run_tests.sh" > "$log" 2>&1; then
    # Show why: missing prerequisites, failing checks and the summary line.
    grep -E '^  FAIL|^       |^missing prerequisite|^passed:' "$log" >&2 || tail -20 "$log" >&2
    rm -f "$log"; echo "tests failed; not installing (full run: $SRC/tests/run_tests.sh)" >&2; exit 1
  fi
  echo "tests: $(grep '^passed:' "$log")"; rm -f "$log"
fi
mkdir -p "$DEST"
for f in abos-gh-app abos-watch abos-doorbell; do
  install -m 0755 "$SRC/bin/$f" "$DEST/.$f.new" && mv "$DEST/.$f.new" "$DEST/$f"
done
( cd "$SRC" && shasum -a 256 bin/abos-gh-app bin/abos-watch bin/abos-doorbell ) > "$DEST/INSTALLED.sha256"
echo "installed to $DEST: $(cut -c1-12 "$DEST/INSTALLED.sha256" | tr '\n' ' ')"
