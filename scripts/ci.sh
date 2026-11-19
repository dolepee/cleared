#!/usr/bin/env bash
# Rebuild both Wasm fixtures, then run the checks that use them.
# The tests load build/*.wasm.v1 from disk, so the build must come first:
# a stale artifact can make a wrong test pass, and has done exactly that.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> building contract wasm"
( cd contract && cargo concordium build --no-schema-embed --out ../build/cleared.wasm.v1 )

echo "==> building registry fixture wasm"
( cd mock-registry && cargo concordium build --no-schema-embed --out ../build/mock_registry.wasm.v1 )

echo "==> contract tests"
log=$(mktemp)
trap 'rm -f "$log"' EXIT
cargo test --workspace 2>&1 | tee "$log"

# A green run that executed nothing is not a pass.
ran=$(grep -oE "test result: ok\. [0-9]+ passed" "$log" | grep -oE "[0-9]+" | sort -nr | head -1)
if [ "${ran:-0}" -lt 13 ]; then
  echo "expected at least 13 contract tests to run, saw ${ran:-0}" >&2
  exit 1
fi

echo "==> demo tests (manifest, and page startup through the real entry point)"
node --test demo/test/manifest.test.mjs demo/test/brief.test.mjs demo/test/service.test.mjs demo/test/startup.test.mjs

echo "==> script dependency check (imports only, nothing signed)"
if [ -d node_modules ]; then
  node scripts/check-sdk.mjs
else
  echo "skipped: run 'npm ci' first to check script dependencies"
fi

echo "==> all checks passed (${ran} contract tests)"
