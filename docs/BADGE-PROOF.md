# Badge gate proof

How to reproduce the three release states at one URL on an isolated worker, without
touching the submitted agent's registry entry or the live judge deployment.

The three states are:

1. A valid badge lets the scheduled renewal apply and the same URL keeps serving the ad.
2. An invalid badge leaves the original cutoff in force after the rest of the renewal verifies.
3. A temporary badge service outage is retried and recovers before the cutoff.

States 2 and 3 replace only the badge verdict. The finalized purchase, creator
authorization, Agent Card and registry authority are verified first, so a refusal proves
the badge gate held an otherwise valid release. State 1 uses the live Concordium node and
the live badge service.

Nothing here changes the registry, the recorded grant, or the deployed judge site.

## Isolation

Use a separate worker and a separate campaign slug. The proof worker runs the same code as
production; two environment variables switch the proof behaviour on, and both are ignored
unless `BRAND_PROOF_MODE` is `1`.

- `BRAND_PROOF_MODE=1` enables the reset and proof routes and the fault injection.
- `BRAND_BADGE_FAULT` selects the injection: `none`, `invalid`, `outage`, or `outage:N`
  (fail the first N badge checks, then use the real service). N is a positive whole number;
  any other value is refused at construction rather than silently treated as zero or rounded.

## Target

```
deployment                      cleared-badge-proof.<your-subdomain>.workers.dev
config                          wrangler.badge-proof.jsonc, copied from wrangler.brand-reconcile.jsonc
                                with the name changed to cleared-badge-proof
campaign slug                   badge-proof
delivery                        /campaigns/badge-proof/
status                          /campaigns/badge-proof/status
media                           /campaigns/badge-proof/campaign.mp4
setup page                      /brand-setup/
operator setup                  POST /operator/campaigns/badge-proof
operator reset                  POST /operator/campaigns/badge-proof/reset
operator proof result           GET  /operator/campaigns/badge-proof/proof
```

## Inputs

`BRAND_OPERATOR_TOKEN` must be 64 hex characters. Operator calls use
`Authorization: Bearer <token>`.

Campaign fixtures come from `examples/testnet-workspace-renewal/`:

- `campaign.mp4` (the finished ad, SHA-256 `45ca8474...`)
- `extension-policy.json` (renewal policy, pins `cardSha256` `5f0ce706...`)
- `extension-approval.json` (signed renewal authorization)
- the pinned Agent Card is `site/agents/licence-agent-1389.json`, whose SHA-256 is the
  `5f0ce706...` value above. There is no separate copy under `examples/`.

The original placement and its signed approval are entered in the setup form; the form
builds the baseline policy from those fields. That signed original approval
(`baselineApproval`) is required and is **not** in this repository for this campaign:
`examples/testnet-extension/baseline-approval.json` signs a different file, creator and
window, so it cannot verify here. Run this trial from a machine that holds the original
approval for the campaign, or point the fixtures at the campaign whose approval is
shipped. Without it the form stops before a campaign exists, which is why this trial is
parked rather than reproducible from a fresh clone.

## Configuration

Put the non-secret settings in the proof config's `vars` block, because the clock value
contains colons.

```
"vars": {
  "BRAND_SOURCE_COMMIT": "<commit you are demonstrating>",
  "BRAND_PROOF_MODE": "1",
  "BRAND_BADGE_FAULT": "none",
  "BRAND_CAMPAIGN_TEST_CLOCKS": "{\"badge-proof\":{\"cutover\":\"<ISO instant>\",\"rate\":60}}"
}
```

`BRAND_CAMPAIGN_TEST_CLOCKS` is the campaign clock, keyed by slug. `BRAND_TEST_CLOCK_RATE`
and `BRAND_TEST_CUTOVER` drive the slot routes, not the campaign, so they do not move the
campaign cutoff.

## Commands

Build from the commit that contains this harness, and point `BRAND_SOURCE_COMMIT` at the
commit you are demonstrating. Those are usually different commits. Fetch the harness by its
pull request ref so the checkout works in a fresh clone, and record `git rev-parse HEAD` in
the proof log.

```sh
git fetch origin pull/64/head:badge-proof
git checkout badge-proof
npm ci
cp wrangler.brand-reconcile.jsonc wrangler.badge-proof.jsonc
# set name to cleared-badge-proof and paste the vars block above

npx wrangler deploy --config wrangler.badge-proof.jsonc
npx wrangler secret put BRAND_OPERATOR_TOKEN --config wrangler.badge-proof.jsonc
```

State 1, valid badge. Open `/brand-setup/`, paste the operator token, enter the original
placement (US, paid-social, 2026-12-07 to 2026-12-14, renewal end 2026-12-21), paste the
creator account `4Gq6ngGUtk9ZYNZ6ZdDcd7Ps59DEoQSEXdq3CGRd2K12Md761Y` and the agreement
reference from `extension-approval.json`, then upload the four files. Read the result:

```sh
curl -s https://cleared-badge-proof.<subdomain>.workers.dev/campaigns/badge-proof/status
curl -s -H "Authorization: Bearer $BRAND_OPERATOR_TOKEN" \
  https://cleared-badge-proof.<subdomain>.workers.dev/operator/campaigns/badge-proof/proof
curl -sI https://cleared-badge-proof.<subdomain>.workers.dev/campaigns/badge-proof/campaign.mp4
```

State 2, invalid badge. Reset, switch the fault, redeploy, and rerun setup on the same slug.

```sh
curl -s -X POST -H "Authorization: Bearer $BRAND_OPERATOR_TOKEN" \
  https://cleared-badge-proof.<subdomain>.workers.dev/operator/campaigns/badge-proof/reset
# set BRAND_BADGE_FAULT to "invalid", redeploy, rerun setup
```

Expected: the proof route records `state: refused, code: BADGE_INVALID` with the rest of the
renewal verified first. The status stays un-renewed, the media URL serves 200 before the
cutoff and 404 at it, and no transaction moves.

State 3, outage recovers. Reset again, set `BRAND_BADGE_FAULT` to `outage:2`, set the
campaign clock so the cutoff is a few minutes away, redeploy, and rerun setup.

Expected: the first two badge checks record `BADGE_UNAVAILABLE` on the 30 second retry, the
third uses the live service and the renewal applies before the cutoff. The proof route ends
at `committed: true`.

## Reset

`POST /operator/campaigns/<slug>/reset` deletes the campaign's durable object storage,
including the fault counter and the last proof result, so the same slug and URL can be
reused. It exists only when `BRAND_PROOF_MODE=1`.

## What to expect from the media

The ETag is derived from the media SHA-256, so an applied renewal to the same bytes keeps
the ETag unchanged. That is by design and the campaign test asserts it. Check that the same
bytes are still served, not that the ETag changed.

## What is live and what is simulated

- Valid badge: live Concordium testnet reads and a live call to Concordium's badge service.
- Invalid badge: simulated verdict at the badge step, after every other renewal check passes.
- Outage: simulated unavailability for the first N attempts; recovery calls the live service.
- An owner mismatch is reachable live by asking the service about a token the agency does
  not own (for example token 1388 returns `BADGE_OWNER_MISMATCH`). It is a different test
  and should not be presented as the invalid badge state.
