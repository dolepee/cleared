# The judge offer pool

The preview never ships an offer id. A session asks the service for one, and the
service hands out an unsold, creator-approved testnet offer from a small pool.
When the pool is empty the page says so and charges nothing.

There is no automatic minting in this repository. An operator pre-stages a
creator offer with their own tooling, then registers it here. That keeps the
creator key out of CI, out of the service and out of the browser.

## What "bounded" means

- At most **3 live offers** in the pool (`CLEARED_POOL_TARGET`).
- Registration is one atomic update of the pool row: the bound and the write
  cannot disagree, and a crash leaves either the old row or the new one.
- An offer sold, expired, revoked, or definitively absent on chain is marked
  `dead` in that same row and stops holding capacity. A read that merely fails
  counts as neither dead nor sellable.
- Price is fixed at **1.00 test CCD** and scope at `paid-social:EU:30d`; the clip
  hash must be the served clip's SHA-256. The service checks all of these on
  chain and refuses anything else.
- Each session gets **one** offer, held by a claim in the store. Two sessions
  never share one; the same session keeps its offer across reloads and retries.
  A claim frees itself when its session expires or is reclaimed as stale.

## Pre-staging a creator offer

Create an offer with the creator account, on the deployed contract, with:

- `asset_hash` = `sha256(demo/assets/clip.mp4)`
- scope `paid-social:EU:30d`
- price `1000000` microCCD
- an expiry comfortably beyond the demo window
- `expected_wallet_nonce` = the agent wallet nonce currently reported by the
  registry for the campaign's agent token

The creator key stays on the operator's machine. Nothing in this repository
needs it, and the service never sees it.

Note the offer id the contract assigns — it is the next free index, and ids are
never reused.

## Registering it (authenticated)

```bash
# 1. Confirm the service is the contract and clip you expect
curl -s https://cleared-preview.vercel.app/api/health | jq

# 2. See the pool and its capacity
curl -s -H "x-cleared-admin: $CLEARED_ADMIN_TOKEN" \
  https://cleared-preview.vercel.app/api/admin/pool | jq

# 3. Register the pre-staged offer
curl -s -X POST -H "content-type: application/json" \
  -H "x-cleared-admin: $CLEARED_ADMIN_TOKEN" \
  -d '{"offers":[13]}' \
  https://cleared-preview.vercel.app/api/admin/pool | jq
```

The response lists `accepted`, `rejected` (with a reason per id), the pool row,
`live` and `slots`. The service re-reads the offer from chain before admitting
it and refuses it when the pool is already at its target, when the scope, clip
hash or price differ, when it is sold or expired, or when the admin token is
wrong.

Values are refused rather than clamped: a mistyped price registers nothing
instead of registering something wrong.

## Where credentials live

- The creator key never leaves the operator's machine, and no script here reads it.
- The service holds its own buyer key and the admin token in its environment.
- The browser holds no key and no offer id from config; it receives one
  allocation per session.

## What the judge sees

1. The page asks for an offer and shows `offer N · 1.00 test CCD · expires DATE`.
2. A covered brief still costs **0.00** and buys nothing.
3. A paid brief buys **that** offer once; the grant is recovered on reload.
4. Export unlocks only for a grant this session obtained whose scope matches the
   brief on screen.
5. If the pool is empty: "No unsold creator-approved offer is available right
   now, so nothing is charged."
