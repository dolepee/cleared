# Badge gate proof

How to reproduce the three release states at one URL on an isolated worker, without
touching the submitted agent's registry entry or the live judge URL.

The three states are:

1. A valid badge lets the scheduled renewal apply and the same URL keeps serving the ad.
2. An invalid badge leaves the original cutoff in force.
3. A temporary badge service outage is retried and recovers before the cutoff.

States 2 and 3 are fault injection. State 1 uses the real Concordium node and the real
badge service. Nothing here changes the registry, the recorded grant, or the deployed
judge site.

## Isolation

Use a separate worker and a separate campaign slug. The proof worker runs the same code
as production; two environment variables switch the proof behaviour on, and both are
ignored unless `BRAND_PROOF_MODE` is `1`.

- `BRAND_PROOF_MODE=1` enables the reset route and the fault injection.
- `BRAND_BADGE_FAULT` selects the injection: `none`, `invalid`, `outage`, or `outage:N`
  (fail the first N badge checks, then use the real service).

## Target

```
wrangler.badge-proof.jsonc      copy of wrangler.brand-reconcile.jsonc with name changed to cleared-badge-proof
URL                             https://cleared-badge-proof.<your-subdomain>.workers.dev
campaign slug                   badge-proof
delivery                        /campaigns/badge-proof/
status                          /campaigns/badge-proof/status
media                           /campaigns/badge-proof/campaign.mp4
setup page                      /brand-setup/
operator routes                 /operator/campaigns/badge-proof  and  /operator/campaigns/badge-proof/reset
```

## Inputs

`BRAND_OPERATOR_TOKEN` must be 64 hex characters. Operator calls use
`Authorization: Bearer <token>`.

Pinned slot files come from `examples/hosted-brand-reconcile/`. Campaign fixtures come
from `examples/testnet-workspace-renewal/`:

- `campaign.mp4` (the finished ad, SHA-256 45ca8474...)
- `extension-policy.json` (renewal policy)
- `extension-approval.json` (signed renewal authorization)
- `agent-card.json` (the agency Agent Card pinned at settlement)

The original placement and its signed approval are entered in the setup form; the form
builds the baseline policy from those fields.

## Commands

Deploy the proof worker. `BRAND_SOURCE_COMMIT` should be the merged commit under proof.

```sh
git checkout 922c55b          # or the head you are proving
npm ci
cp wrangler.brand-reconcile.jsonc wrangler.badge-proof.jsonc
# edit the name in wrangler.badge-proof.jsonc to cleared-badge-proof

npx wrangler deploy --config wrangler.badge-proof.jsonc \
  --var BRAND_SOURCE_COMMIT:$(git rev-parse HEAD) \
  --var BRAND_PROOF_MODE:1 \
  --var BRAND_BADGE_FAULT:none \
  --var BRAND_TEST_CLOCK_RATE:1

npx wrangler secret put BRAND_OPERATOR_TOKEN --config wrangler.badge-proof.jsonc
```

State 1, valid badge. Open `/brand-setup/`, paste the operator token, enter the original
placement (US, paid-social, 2026-12-07 to 2026-12-14, renewal end 2026-12-21), paste the
creator account and the agreement reference from `extension-approval.json`, then upload
the four files above. Setup returns the campaign path. Read status until the renewal
applies.

```sh
curl -s https://cleared-badge-proof.<subdomain>.workers.dev/campaigns/badge-proof/status
curl -sI https://cleared-badge-proof.<subdomain>.workers.dev/campaigns/badge-proof/campaign.mp4
```

State 2, invalid badge. Reset, switch the fault, and run the same setup again at the same
URL.

```sh
curl -s -X POST -H "Authorization: Bearer $BRAND_OPERATOR_TOKEN" \
  https://cleared-badge-proof.<subdomain>.workers.dev/operator/campaigns/badge-proof/reset

npx wrangler deploy --config wrangler.badge-proof.jsonc \
  --var BRAND_PROOF_MODE:1 --var BRAND_BADGE_FAULT:invalid \
  --var BRAND_SOURCE_COMMIT:$(git rev-parse HEAD)
```

Expected: status stays `pending` with `BADGE_INVALID`, the media URL serves 200 before the
cutoff and 404 at it. No transaction moves.

State 3, outage recovers. Reset again, set `BRAND_BADGE_FAULT:outage:2`, set the clock so
the cutoff is a few minutes away, and rerun setup.

```sh
curl -s -X POST -H "Authorization: Bearer $BRAND_OPERATOR_TOKEN" \
  https://cleared-badge-proof.<subdomain>.workers.dev/operator/campaigns/badge-proof/reset
```

Expected: the first two checks record `BADGE_UNAVAILABLE` on a 30 second retry, the third
uses the real service and the renewal applies before the cutoff. The same URL then serves
the same bytes with a new ETag.

## Reset

`POST /operator/campaigns/<slug>/reset` deletes the campaign's durable object storage and
the fault counter, so the same slug and the same URL can be reused. It exists only when
`BRAND_PROOF_MODE=1`.

## What is live and what is simulated

- Valid badge: live Concordium testnet reads and a live call to Concordium's badge service.
- Invalid badge: simulated verdict at the release verifier. A live invalid badge would need
  a second registered agent that carries no badge, which this proof deliberately avoids.
- Outage: simulated unavailability. Recovery runs through the real service on the third
  attempt.
- An owner mismatch is reachable live by asking the service about a token the agency does
  not own (for example token 1388 returns BADGE_OWNER_MISMATCH). It is not the same test as
  the invalid-badge state and should not be presented as one.
