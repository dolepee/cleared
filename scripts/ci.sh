#!/usr/bin/env bash
# Rebuild every Wasm fixture, then run the checks that use them.
#
# The contract builds use distinct fixtures:
#   contract/     the v1 purchase ABI, still what the Node service calls
#   contract-v2/  the deployed v2 mandate ABI and the new buyer-authority ABI
#
# The tests load their Wasm from disk, so the build must come first: a stale
# artifact can make a wrong test pass, and has done exactly that.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> building v1 contract wasm (contract/)"
( cd contract && cargo concordium build --no-schema-embed --out ../build/cleared.wasm.v1 )

echo "==> building v2 contract wasm (contract-v2/)"
( cd contract-v2 && cargo concordium build --no-schema-embed --out ../build/cleared_v2.wasm.v1 )

echo "==> building buyer-authority contract wasm (contract-v2/)"
( cd contract-v2 && cargo concordium build --no-schema-embed --out ../build/cleared_v3.wasm.v1 -- --features buyer-authority )

echo "==> building registry fixture wasm"
( cd mock-registry && cargo concordium build --no-schema-embed --out ../build/mock_registry.wasm.v1 )

# A green run that executed nothing is not a pass, and an empty v1 run must not
# be able to hide behind v2's tests: each package is counted on its own.
run_tests() {
  local pkg="$1" minimum="$2" log ran
  shift 2
  log=$(mktemp)
  echo "==> contract tests: $pkg (at least $minimum)"
  cargo test -p "$pkg" "$@" 2>&1 | tee "$log"
  ran=$(grep -oE "test result: ok\. [0-9]+ passed" "$log" | grep -oE "[0-9]+" | sort -nr | head -1)
  rm -f "$log"
  if [ "${ran:-0}" -lt "$minimum" ]; then
    echo "$pkg: expected at least $minimum tests to run, saw ${ran:-0}" >&2
    exit 1
  fi
}

run_tests cleared 13
run_tests cleared-v2 13
run_tests cleared-v2 18 --features buyer-authority

echo "==> demo tests (manifest, and page startup through the real entry point)"
node --test demo/test/manifest.test.mjs demo/test/brief.test.mjs demo/test/startup.test.mjs

echo "==> script dependency check (imports only, nothing signed)"
if [ -d node_modules ]; then
  node scripts/check-sdk.mjs
else
  echo "skipped: run 'npm ci' first to check script dependencies"
fi

echo "==> all checks passed"
