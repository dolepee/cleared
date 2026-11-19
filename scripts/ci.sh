#!/usr/bin/env bash
# Rebuild both Wasm fixtures, then run the checks that use them.
# The tests load build/*.wasm.v1 from disk, so the build must come first:
# a stale artifact can make a wrong test pass.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> building contract wasm"
( cd contract && cargo concordium build --no-schema-embed --out ../build/cleared.wasm.v1 )

echo "==> building registry fixture wasm"
( cd mock-registry && cargo concordium build --no-schema-embed --out ../build/mock_registry.wasm.v1 )

echo "==> contract tests"
cargo test --workspace

echo "==> demo manifest tests"
node --test demo/test/manifest.test.mjs

echo "==> all checks passed"
