# Cleared

Cleared helps agencies buy a creator-approved licence extension when a campaign changes from organic to paid social. Its Concordium contract checks the creator’s registered agent before paying the creator and recording a grant for a specific asset and scope.

This is the project’s canonical repository. The contract, application and reproducible tests enter through the implementation pull request.

## Repository layout

- `contract/` — the licence contract (`createOffer`, `purchase`, `revokeOffer`, `getOffer`, `getGrant`). This is the ABI the Node service and the live preview call; it is not replaced by the v2 spike.
- `contract-v2/` — the delegated-mandate spike (`createOffer`, `createMandate`, `redeem`, `refund`). Separate workspace member, built to `build/cleared_v2.wasm.v1`, not wired into the service. See `docs/V2-MANDATE.md`.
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

`ci.sh` rebuilds **every** Wasm fixture before running the tests, because the test harness loads `build/cleared.wasm.v1`, `build/cleared_v2.wasm.v1` and `build/mock_registry.wasm.v1` from disk. Running `cargo test` alone can pass against a stale artifact. Each contract package is counted separately, so an empty v1 run cannot hide behind v2's tests.

Current result: 18 v1 contract tests, 13 v2 mandate tests and 6 manifest tests, all passing.

## Testnet deployment, as run

`DEPLOY.md` has the exact commands. The modules and contract instances used for the evidence pack are recorded in the pull request description, not in the source tree.

## Running a purchase end to end

The browser never signs. A small Node service holds the testnet key, re-checks
the brief against the offer on chain, and only then sends the transaction.

```bash
npm ci
# key stays outside the repo; point at your own funded testnet seed
export CLEARED_CONTRACT=13087
export CLEARED_SEED_FILE=/absolute/path/to/seed.hex
export CLEARED_BUYER=<buyer account base58>
export CLEARED_OFFER_PRICE=1000000
node server/purchase-service.mjs      # http://localhost:8787
```

Open `http://localhost:8787`, change the brief, and the decision follows it:

- organic / EU / 30d → 0.00 test CCD, nothing to buy
- paid / EU / 30d → 1.00 test CCD, one purchase of the clip extension
- paid / GB / 30d or paid / EU / 60d → refused, no payment

`POST /api/purchase {sessionId, offerId, brief}` returns the transaction, the
finality result and the recovered grant. Repeating the same request returns the
same transaction instead of paying again; `GET /api/grant?tx=<hash>` recovers the
grant after a reload.

Before signing, the service re-derives the plan from the brief and checks the
offer against chain: active, unsold, unexpired, scope equal to
`paid-social:<market>:<term>d`, asset hash equal to the clip's SHA-256, price
equal to the approved amount, and the session spend within its limit. Any
mismatch is a refusal, not a payment.
