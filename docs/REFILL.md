# Refilling the judge offer pool

The preview never ships an offer id. A session asks the service for one, and the
service hands out an unsold, creator-approved testnet offer from a small pool.
When the pool is empty the page says so and charges nothing.

## What "bounded" means

- At most **3 unsold offers** in the pool (`CLEARED_POOL_TARGET`).
- The bound is a **slot counter**, not a count of rows: registering an offer
  spends a slot atomically, so two refill runs at once cannot overshoot the
  target, and a retried registration costs nothing because the offer is already
  registered.
- A sold, expired, revoked or vanished offer returns its slot exactly once. That
  happens during `/api/admin/pool`'s own scan as well as when a browser asks for
  an offer, so a refill never has to wait for traffic.
- A store upgraded from a version without the counter bootstraps it from the
  offers already registered, so an existing pool can still be refilled.
- At most **2 offers created per invocation**, and only when the pool is below target.
- Price is fixed at **1.00 test CCD**; scope is fixed at `paid-social:EU:30d`;
  the clip hash is the served clip's SHA-256. None of these are arguments.
- Each session gets **one** offer, held for that session. Two sessions never share
  one; the same session keeps its offer across reloads and retries.
- A sold, expired or mismatched offer is skipped, never handed out.

## Operator procedure

```bash
# 1. Health: the service must be the contract and clip you expect
curl -s https://cleared-preview.vercel.app/api/health | jq

# 2. See what the pool holds
curl -s -H "x-cleared-admin: $CLEARED_ADMIN_TOKEN" \
  https://cleared-preview.vercel.app/api/admin/pool | jq

# 3. Create and register offers (no source changes)
CLEARED_SEED_FILE=/secure/creator-seed.hex \
CLEARED_SERVICE_URL=https://cleared-preview.vercel.app \
CLEARED_ADMIN_TOKEN=... \
node scripts/refill-offer.mjs --count 2
```

`--dry-run` prints the offer ids and wallet nonce it would use without sending
anything. The script refuses when the pool is already at target, when the price
or clip do not match the service, and when the admin token is refused.

## Abandoned allocations recover on their own

There is no operator release. A claim a session never uses expires on its own,
or its holder session expires with it, and the next session takes the offer over
with a compare-and-set on that exact claim. That is why two sessions never share
one offer even when two service instances look at the same stale claim at once.

A session's cached offer id is not an allocation: reuse and purchase both check
the live claim.

## Where the credentials live

- The creator seed stays in a file on the operator's machine
  (`CLEARED_SEED_FILE`); it is never in the repo, the browser or a log line.
- The service holds its own buyer key and the admin token in its environment.
- The browser holds no key and no offer id from the config; it receives one
  allocation per session.

## What the judge sees

1. The page asks for an offer and shows `offer N · 1.00 test CCD · expires DATE`.
2. A covered brief still costs **0.00** and buys nothing.
3. A paid brief buys **that** offer once; the grant is recovered on reload.
4. Export unlocks only for a grant this session obtained whose scope matches the
   brief on screen.
5. If the pool is empty: "No unsold creator-approved offer is available right
   now, so nothing is charged."
