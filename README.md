# Cleared

Cleared helps agencies buy a creator-approved licence extension when a campaign changes from organic to paid social. Its Concordium contract checks the creator’s registered agent before paying the creator and recording a grant for a specific asset and scope.

This is the project’s canonical repository. The contract, application and reproducible tests enter through the implementation pull request.

## Repository layout

- `contract/` — the licence contract (`createOffer`, `purchase`, `revokeOffer`, `getOffer`, `getGrant`).
- `mock-registry/` — a test-only registry that mirrors the **live** CIS-8004 instance's wire format, not an idealised one. It rejects a bare eight-byte token id so a wrong ABI cannot pass locally.
- `demo/` — the campaign desk, manifest builder and its tests.
- `scripts/` — deployment and inspection helpers. They read `keys/seed.hex` at runtime; that file is never committed.

## Build and test from a clean checkout

Requires Rust 1.86 with the `wasm32v1-none` target and `cargo-concordium` 5.0.0.

```bash
rustup target add wasm32v1-none
cargo install cargo-concordium --version 5.0.0
./scripts/ci.sh
```

`ci.sh` rebuilds **both** Wasm fixtures before running the tests, because the test harness loads `build/cleared.wasm.v1` and `build/mock_registry.wasm.v1` from disk. Running `cargo test` alone can pass against a stale artifact.

Current result: 13 contract tests and 6 manifest tests, all passing.

## Testnet deployment, as run

`DEPLOY.md` has the exact commands. The modules and contract instances used for the evidence pack are recorded in the pull request description, not in the source tree.
