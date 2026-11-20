# Cleared

Cleared helps agencies clear a changed creative brief and deliver the final MP4 with rights evidence the brand can verify. The Concordium contract checks the creator’s registered agent before paying and recording a grant for the exact file and campaign scope.

This is the project’s canonical repository. The contract, application and reproducible tests enter through the implementation pull request.

## Campaign release website

```sh
npm ci
npm run test:site
npm run build:site
python3 -m http.server 4173 --directory build/site
```

Open `http://localhost:4173`. The site is static and reads Concordium testnet directly. The MP4 and signed rights documents are processed on the device. Creators and agency wallet holders use Concordium Wallet for Web to sign actions on `13097/0`. Licence amounts and network fees are separate.

- **Prepare cut.** Replace the soundtrack of a short H.264 MP4 with an AAC track. The assembly record lets a recipient reproduce the same bytes from the two supplied sources. Obtain rights for the resulting MP4 before releasing it.
- **Creator offers.** Publish a scoped offer for the finished MP4 or sign a record covering rights the brand already holds. The signed record references the underlying agreement and is checked against the creator’s current finalized account keys.
- **Campaign.** Check existing rights before funding a mandate. The buyer compares live offers against the asset, creator, licensee, channel, territory, dates and cap. The named delegate exercises an approved mandate.
- **Verify release.** Independently check a finalized grant or signed approval against the file and the brand’s own requirements. Export the approved MP4 with its evidence in one ZIP.

Release automation can run the same check. Set `creator`, `licensee`, `channel`, `territory`, `start` and `endExclusive` in the brand’s own `campaign.json`. Dates use `YYYY-MM-DD` in UTC. Include `agreementRef` for signed existing rights. The command returns a nonzero exit status on refusal.

```sh
node scripts/check-release.mjs --file campaign.mp4 --brief campaign.json --evidence cleared-rights.json
```

## Repository layout

- `contract/` — the licence contract (`createOffer`, `purchase`, `revokeOffer`, `getOffer`, `getGrant`). This is the ABI the Node service and the live preview call; it is not replaced by the v2 spike.
- `contract-v2/` — the deployed mandate ABI and an opt-in buyer-authority build for a separate instance. See `docs/V2-MANDATE.md`.
- `site/` — the campaign release website, buyer wallet actions and independent brand verification.
- `mock-registry/` — a test-only registry that mirrors the **live** CIS-8004 instance's wire format, not an idealised one. It rejects a bare eight-byte token id so a wrong ABI cannot pass locally.
- `demo/` — the campaign desk, manifest builder and its tests.
- `scripts/` — deployment and inspection helpers. They read `keys/seed.hex` at runtime; that file is never committed.

## Build and test from a clean checkout

CI uses Rust 1.89 with the `wasm32v1-none` target and `cargo-concordium` 5.0.0.

```bash
rustup target add wasm32v1-none
cargo install cargo-concordium --version 5.0.0
./scripts/ci.sh
```

`ci.sh` rebuilds the v1, v2, buyer-authority and mock-registry Wasm artifacts before running the tests. The integration harness loads these binaries from disk, so running `cargo test` alone can use a stale artifact.

The buyer-authority build requires an active agency-owned CIS-8004 token, a bound delegate wallet and a matching wallet nonce at funding and redemption. It also gives the funding agency an immediate cancellation path for unused escrow. Its wire format adds the registry pin. The campaign site uses the new instance at `13097/0` and can independently verify completed grants from the earlier `13096/0` instance.

## Testnet deployment, as run

`DEPLOY.md` has the exact commands. The modules and contract instances used for the evidence pack are recorded in the pull request description, not in the source tree.

## Running the v1 purchase service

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
