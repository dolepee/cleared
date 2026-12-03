# Cleared

Cleared lets an agency’s registered agent buy a licence extension approved by the creator for an existing ad. The brand independently verifies the exact MP4, signed terms and finalized purchase against its own placement requirements. The Concordium contract checks both agents’ authority and the agency’s funded mandate before paying the creator and recording the scoped grant.

## Verify the recorded campaign

Open the [Testnet replay in your browser](https://cleared.dolepee.com/workspace/?replay=1#replay-testnet-decision) or run the independent checks from a clean checkout.

```sh
npm ci
npm run verify:demo
```

The command checks the archived campaign against finalized Concordium Testnet data. It reports the funding, settlement, exact MP4 and signed permission, recorded offer decision, contract controls and EU refusal. It labels the browser and publisher timestamps as recorded operator observations. It requires network access to Concordium’s public node, and uses read-only queries over public evidence.

The recorded producer brief separates a USD 20,000 media budget from a **0.80 test CCD licence cap**. The agency approved and funded **0.65 test CCD** for the matching offer. The delegate rejected a cheaper organic offer, paid the creator for the approved US paid-social window, and produced a grant the brand could independently recognize. Network fees are separate from the licence amount.

All campaign participants and media in this example are controlled test fixtures. The publisher is controlled by the brand. It applies the acquired permission to its own release URL. Publishing through a social platform requires that platform’s separate authorization and campaign controls. See the [mainnet rollout plan](docs/MAINNET.md#publishing-boundary) for that boundary and the proposed customer pilot.

## Inspect the result in the browser

Select **Verify on Testnet** beside the cutoff monitor. The signed-out browser checks the two recorded offers at a finalized pre-settlement block, verifies the funding and settlement of mandate #19 on Concordium Testnet, and plays the verified synthetic MP4. Select **Check the grant for EU** to see the scope check refuse the same US grant. [Start verification](https://cleared.dolepee.com/workspace/?replay=1#replay-testnet-decision) · [Agency funding](https://ccdexplorer.io/testnet/transaction/c7ec35dc0edbbe71dc2f9931ba71131d198b678f86bcfabaece45c4d6481a6a4) · [Scheduled settlement](https://ccdexplorer.io/testnet/transaction/2ce7a7268141d104cf095b16ba8345337f70474cef65b774d63197d142a93d15)

Select **Test the purchase controls** to run three simulations against the deployed contract on the same finalized snapshot. It accepts the named delegate with the paid-social offer, rejects another account with that offer, and rejects the organic offer even when the named delegate requests it. The simulations send no transactions.

The recorded run began with a producer brief for another week of US paid social. The agency approved 0.65 test CCD and armed the renewal, then closed the browser. The running local operator settled the mandate at its scheduled window and the brand applied the finalized grant before the accelerated cutoff. The recorded US URL returned successful byte-range responses in all 15 boundary samples. The MP4 was verified separately. The EU control expired.

After the replay passes, select **Download Testnet evidence ZIP**. The ZIP contains the verified MP4, signed extension, brand policy, exact Agent Card and recorded schedule and cutoff observations. Unpack it to verify the grant directly against finalized Testnet data.

```sh
npm ci
evidence=./cleared-testnet-renewal-evidence
unzip cleared-testnet-renewal-evidence.zip -d "$evidence"
node scripts/check-release.mjs --file "$evidence/campaign.mp4" \
  --brief "$evidence/extension-policy.json" \
  --tx 2ce7a7268141d104cf095b16ba8345337f70474cef65b774d63197d142a93d15 \
  --authorization "$evidence/extension-approval.json" --card "$evidence/agent-card.json" --historical
```

## Badge gate

A current paid finished-ad release requires the buyer agent that settled the grant to carry a valid Verified by Concordium badge. The contract checks CIS-8004 authority at settlement. The brand's release verifier checks the current badge in the CLI, browser release forms, release ZIP export and hosted renewal. An unavailable badge service, mismatched owner or invalid badge prevents the extension. Automated tests cover the hosted publisher retrying a temporary badge-service outage and withholding the renewal when badge verification stays unavailable through the original cutoff. The public replay shows the recorded same-URL renewal and lets judges verify the finalized purchase, current badge, and territory refusal.

Historical verification treats the current badge as advisory because Concordium's service reports current state. Grants issued without a buyer agent token report `BADGE_NOT_APPLICABLE` while retaining their finalized settlement evidence.

```sh
node --test site/test/badge-gate.test.mjs
```

To verify from a clean checkout, use the [original finished-ad testnet example](examples/testnet-extension/README.md). See the [mainnet rollout plan](docs/MAINNET.md) for the operator, licensing, identity and fee responsibilities.

## Use Cleared from an MCP client

Register the following command with a local MCP host. The trusted campaign manifest selects the MP4, brand policy, creator authorization and pinned Agent Card at startup. Tool calls cannot choose arbitrary files.

```sh
node scripts/cleared-mcp.mjs --campaign examples/testnet-workspace-renewal/agent-campaign.json
```

`get_campaign_context` supplies the intended release and cutoff. `check_campaign_rights` evaluates a structured placement that a model can derive from a producer’s message. The check requires the exact licensee, channel, territory and dates. A changed or uncertain cut requires a new rights decision. The test manifest reconstructs the actual settled offer decision, verifies the grant and supplies its Explorer link. For a brand-approved campaign without a purchase hash, the tool checks the indexed mandate first, then looks for a matching offer when the agency supplies an explicit licence cap. The result is a quote for agency approval. Funding, authorizing the delegate and releasing the material use the separate workspace controls.

### Run a producer brief through Bankr and DeepSeek

With a Bankr LLM Gateway credential loaded into the local process as `BANKR_LLM_KEY`, send a brief to the local adapter. Use a brief and campaign context you are permitted to share with Bankr.

```sh
node scripts/cleared-bankr-brief.mjs --campaign /path/to/agent-campaign.json --brief /path/to/producer-brief.txt
```

DeepSeek Flash reads the brief and the campaign's placement fields. Cleared runs the model's proposed rights check locally and returns the live Testnet quote, refusal or verified grant. The model can request only a read-only check. A quote still needs a separate agency approval before its delegate can redeem the offer.

To use that check from the agency workspace, build the site and start a local workspace with the brand’s downloaded renewal request and the exact final MP4. The Bankr credential stays in the local process.

```sh
npm run build:site
node scripts/serve-agency-workspace.mjs --request /path/to/brand-renewal.json --file /path/to/exact-ad.mp4
```

Open the printed local address. Import that request and MP4 in **Agency**, paste the changed brief, and select **Check producer brief**. Cleared rechecks the selected offer and price before you review fees and authorize the mandate in your wallet. Use the funded renewal with the existing delegate workflow.

## Campaign release website

```sh
npm ci
npm run test:site
npm run build:site
python3 -m http.server 4173 --directory build/site
```

Open `http://localhost:4173`. The site is static and reads Concordium testnet directly. The MP4 and signed rights documents are processed on the device. Creators and agency wallet holders sign with Concordium Wallet for Web. The [testnet activation procedure](DEPLOY.md#activate-the-campaign-website) covers the first purchase and when to publish the pin. Licence amounts and network fees are separate.

- **Prepare cut.** Replace the soundtrack of a short H.264 MP4 with an AAC track. The assembly record lets a recipient reproduce the same bytes from the two supplied sources. Obtain rights for the resulting MP4 before releasing it.
- **Creator offers.** Publish a scoped offer for the finished MP4 or sign a record covering rights the brand already holds. The signed record references the underlying agreement and is checked against the creator’s current finalized account keys.
- **Campaign.** Check existing rights before funding a mandate. The buyer compares live offers against the asset, creator, licensee, channel, territory, dates and cap. For a finished-ad extension, it also checks the creator’s purchase-conditioned authorization and the brand’s independent release policy and Agent Card pin before escrow.
- **Verify release.** Independently check a finalized grant or signed approval against the file and the brand’s own requirements. Export the approved MP4 with its evidence in one ZIP.

Current releases require an unexpired campaign window. Historical verification is available for finalized purchase records and keeps release export disabled. A signed approval is checked against the creator’s latest finalized account keys again at download. The ZIP fingerprints the bytes it includes and records the finalized verification block. Paid receipts also identify the settlement deployment. To check an older package that predates those fields, supply its purchase transaction hash or the original signed approval directly and verify the campaign again.

Use **Check the agent’s offer decision** in **Verify release** to compare a finalized purchase with a supplied shortlist. Enter the purchase hash and the offer IDs, including the one that settled. The comparison uses the agency’s stored mandate at the end of the preceding finalized block or an earlier finalized block you specify. It shows which offers match the terms and budget, then compares the resulting choice with the recorded purchase. The inputs identify the shortlist for this check.

Release automation can run the same check. Set `creator`, `licensee`, `channel`, `territory`, `start` and `endExclusive` in the brand’s own `campaign.json`. Dates use `YYYY-MM-DD` in UTC. Include `agreementRef` for signed existing rights. The command returns a nonzero exit status on refusal.

```sh
node scripts/check-release.mjs --file campaign.mp4 --brief campaign.json --evidence cleared-rights.json
```

## Revise a campaign

Use **Prepare cut** to produce an MP4 and assembly record from a picture track and original soundtrack. In **Campaign revisions**, enter the brand’s own placement plan, both creator accounts and the agreement references from that plan. Attach the delivered MP4 and the two originals. Cleared reproduces the cut and checks each licensor’s signed permission for the requested placement and edit. Review the underlying music rights, including composition and recording. [U.S. Copyright Office guidance on audiovisual licensing](https://www.copyright.gov/music-modernization/educational-materials/musicians-income.pdf)

Creators can sign a source permission in the workspace. A creator who requires payment first publishes an offer for that source and includes its terms fingerprint in the signed permission. The creator can look up the offer and recover its fingerprint using the deployment and offer ID.

When an agreement limits a source to a particular pair, the creator attaches the **Counterpart source** when signing. Cleared signs that file’s SHA-256 with the source permission and refuses a different counterpart before quoting a purchase or clearing release. In **Expected agreement records**, the brand can require this signed fingerprint for either source according to its own agreements. An uploaded receipt cannot set that requirement.

Set a combined licence budget to price every missing permission before opening the wallet. The quote counts verified purchases toward that budget and lists network fees separately. Cleared funds one exact offer at a time, checks for an existing mandate before funding another, and closes each mandate by the placement start. If the delegate completes a purchase while the producer is away, reopen the same cut and use the agency’s public address to recover its grant. Verify the revised cut before downloading a release package.

**Download with both source tracks** includes the delivered MP4, both original tracks and the composition receipt. The brand chooses **Release ZIP with sources** and checks it against its own placement and agreement records.

Use **Download cut and receipt** when the source tracks travel separately. The brand chooses **Cut and receipt ZIP** and attaches both exact source tracks through its own approved arrangements. Cleared reports verification incomplete when a track is missing and blocks release when a track differs from the receipt.

The sender needs the cut, both source tracks and signed permissions to create either ZIP. The receipt covers use of the sources for the recorded placement. Confirm separately that the brand may receive the source files. For paid permissions, the receipt links to public testnet transactions that show the licence amounts.

Save revisions by campaign name in this browser or export a project JSON for later use. The history stores placement changes, fingerprints and proof references.

### Verify a release ZIP in CI

After `npm ci` in the Cleared checkout, run the same checks without the website or a wallet.

```sh
node scripts/check-release.mjs --package cleared-verified-release.zip --brief brand-placement.json
```

For a cut-and-receipt ZIP, supply both exact source tracks separately.

```sh
node scripts/check-release.mjs --package cleared-cut-and-receipt.zip --brief brand-placement.json \
  --video picture.mp4 --audio soundtrack.m4a
```

Use the brand’s own campaign plan and agreement records for `brand-placement.json`. Supply the intended licence scope and each creator’s primary Concordium account and agreement reference. Set `requireExactPair` to `true` for each source whose agreement requires a signed counterpart fingerprint. Dates are UTC and the end date is exclusive.

```json
{
  "placement": {
    "licensee": "Example Brand Ltd",
    "channel": "paid-social",
    "territory": "US",
    "start": "2026-12-01",
    "endExclusive": "2026-12-31"
  },
  "expected": {
    "video": { "creator": "<picture creator account>", "agreementRef": "Picture agreement 04", "requireExactPair": true },
    "audio": { "creator": "<soundtrack creator account>", "agreementRef": "Soundtrack agreement 02" }
  }
}
```

The verifier reproduces the delivered cut from the original sources and checks the signed permissions and any required purchases against finalized Concordium Testnet data. A successful check prints one JSON line with `status` set to `verified`, the delivered `outputSha256`, the verified `placement`, and the verified `purchases` by source role. Purchases are empty when the cut needs no paid permission. An incomplete, denied, or malformed release exits nonzero and reports the reason on standard error. Keep the brief under 16 KiB. Package mode checks the current release window.

### Publish to a brand-owned test destination

Create a private directory as the brand operator on macOS or Linux. Put the brand's own brief in `destination.json` using the same format as `brand-placement.json` above. The operator controls this file independently of the agency's package. Receive only source tracks that the brand is permitted to access.

```sh
install -d -m 700 /path/to/brand-slot
install -m 600 brand-placement.json /path/to/brand-slot/destination.json
node scripts/publish-release.mjs --destination /path/to/brand-slot \
  --package cleared-cut-and-receipt.zip --video picture.mp4 --audio soundtrack.m4a
node scripts/publish-release.mjs --destination /path/to/brand-slot --inspect
```

A verified release commits the cut and its decision together. Inspection checks the fingerprint of the stored MP4. A destination holds one release, and retrying the same approved cut returns the original record. Use a new slot for a new authorized release. A scope refusal or incomplete verification leaves any existing slot intact.

```sh
node scripts/serve-brand-release.mjs --destination /path/to/brand-slot
```

The local test server exposes `/status` and, during the approved UTC window, serves the exact MP4 at `/campaign.mp4`. A future placement is scheduled until its start date, and an expired placement is unavailable. By default the HTTP server is read-only. It exposes no source tracks or payment records. The brand publishes to this local test destination using its filesystem permissions.

For a browser-operated handoff, launch the local server with `--operator` and open the private URL it prints on the same computer.

```sh
node scripts/serve-brand-release.mjs --destination /path/to/brand-slot --operator
```

Review the brand’s configured placement, choose the release ZIP and any separately delivered originals, then select **Check and release**. The same verification and one-release slot rules apply. The screen shows a refusal or the stored cut’s fingerprint, scheduled date or active playback. It serves no original source files. Keep the launch link local and stop the server after the trial.

### Schedule a finished ad with an extended licence

To review a finished-ad extension without publishing it, give the brand’s paid placement, the finalized purchase hash, the file, the signed extension and the pinned Agent Card to `scripts/check-release.mjs`. Use `--historical` to inspect a past placement. The purchase and agent are checked at settlement. Historical verification checks the separate creator signature against the creator’s account keys in that finalized settlement block. A release check uses current finalized account keys. See the [worked example](examples/testnet-extension/README.md).

For a new purchase, open **Campaign** with the exact MP4, paid placement policy from the brand, signed creator extension, and agency Agent Card. Check rights, supply the named delegate, and set separate licence and network fee limits. The funding quote and delegate fee reserve must fit the agency’s network fee limit. The mandate expires no later than the start of the extension. Download the verified renewal order and fund the mandate from the agency’s wallet.

The delegate inspects the funded mandate using the order and exact MP4. Inspection is read-only. Execution requires the registered delegate’s local signer and its own fee ceiling. The runner uses the lower of that ceiling and the reserve in the order, verifies the signed terms and Agent Card again, and recovers a matching finalized grant without another purchase.

```sh
node scripts/exercise-finished-mandate.mjs --deployment keyed-campaign-purchase \
  --mandate "$mandate_id" --job cleared-renewal-order.json --file finished.mp4
node scripts/exercise-finished-mandate.mjs --deployment keyed-campaign-purchase \
  --mandate "$mandate_id" --job cleared-renewal-order.json --file finished.mp4 \
  --execute --signer /private/delegate.json --max-fee-ccd "$delegate_fee_limit"
```

The release preflight checks the detached creator authorization and brand policy in Cleared. The contract enforces the funded mandate, registry authority, terms, deadline and licence cap. If verification fails after a finalized purchase, the delegate reports its original transaction and withholds the verified release result.

Start a finished-file release with `mode: "finished-file"`, `evidence: "signed"` and the brand’s original placement in the private slot’s `destination.json`. Pin the whole-cut licensor’s `expected.creator` and `expected.agreementRef`. Provide the MP4 and signed approval in the browser operator or use `--file finished.mp4 --evidence approval.json`.

Approve the additional window in that same destination before the original expires. The brand sets `evidence: "paid"`, the next adjacent placement dates and the expected licensor, agreement reference and terms digest. Pin the agency’s `principal`, `buyerTokenId` and `cardSha256` under `expected.agent` from the brand’s own records. Use a finished MP4 whose licensor can authorize the entire cut.

In the Creator workspace, enter the file, extension dates, placement and agreement reference. Look up the active matching offer in **Creator approval**. Select **Sign extension for purchase** before the delegate buys it. Give the brand the downloaded `cleared-finished-extension.json`, the exact Agent Card and the finalized purchase hash.

```sh
node scripts/publish-release.mjs --destination /path/to/brand-slot \
  --file finished.mp4 --tx "$purchase_hash" --authorization cleared-finished-extension.json --card agent-card.json
```

The publisher verifies the finalized purchase and the agency’s Agent Card at its settlement block. It checks the licensor’s separate statement against current finalized account keys when the brand approves the extension. An accepted extension keeps the original record and bytes and continues serving the same `/campaign.mp4` URL. A refusal or incomplete handoff leaves the original schedule intact.

For successive renewals without editing the policy at each cutoff, keep the signed baseline in `destination.json` and add `renewalAgent` with the brand’s pinned `principal`, `buyerTokenId` and `cardSha256`. Add `renewals` in order, each with an `endExclusive` UTC date and the exact `termsDigest` preapproved by the brand. The first window starts at the baseline end and each later window starts at the preceding end. All windows use the baseline file, licensee, channel, territory, and creator agreement. Seed the signed baseline once and start the brand’s test server. In the private operator, select **Download paid placement policy** and give the resulting file to the agency through the brand’s trusted channel. The authenticated operator applies each valid handoff to the running server without redeploying. Passing `--policy-version` to the publisher also lets local brand automation bind a write to a reviewed policy. Retrying the same approved purchase makes no schedule change.

### Host the finished ad on the brand’s test site

The brand can deploy a read-only playback site from its approved slot with Cloudflare Pages. Use a clean reviewed checkout and a dedicated Pages project controlled by the brand. Verify the signed original release in that slot first. Build into a new folder outside the repository and deploy to the same project and branch each time.

```sh
node scripts/build-brand-pages.mjs \
  --destination /path/to/brand-slot --out /path/to/new-pages-bundle &&
wrangler pages deploy /path/to/new-pages-bundle --project-name "$brand_pages_project" \
  --branch "$brand_pages_branch" --no-bundle
```

The standalone Pages snapshot supports one approved extension per finished-file slot. When the brand approves a paid extension there, build into another new folder and deploy to the same branch **before the original cutoff**. The next deployment keeps the project URL and the existing `/campaign.mp4` path. Check `/status` for the verified fingerprint, both window dates and the grant transaction. Playback uses real UTC by default and closes at the exclusive end. An ad downloaded during its window remains with its recipient.

The packager reads the brand’s stored approval and checks the MP4 fingerprint again. The approval step above performs the live chain checks. The deployment includes only the finished file and the public delivery record. It stores the file inside the gated Function and rejects requests to static asset and operator paths. Use publicly shareable synthetic assets for this test. The territory shows the approved placement of the test and does not geolocate visitors. The packager accepts cuts up to 16 MiB to leave room for decoding and playback within the [Worker memory limit](https://developers.cloudflare.com/workers/platform/limits/#memory).

For a synthetic trial on a separate Pages test branch, pass `--test-cutover 2026-12-01T12:00:00.000Z` with an upcoming UTC time. Use the same projected cutoff for the baseline and extended deployments. The site labels the simulated clock and preserves the approved interval between the original cutoff and extension expiry.

### Reconcile a hosted brand renewal

The hosted brand test stores a signed baseline, one independently approved renewal, the creator's signed extension, the finished MP4, and the agency's pinned Agent Card. The brand Worker looks up the finalized Testnet purchase by agency and exact placement. It runs the full grant, licence, agent, and file checks before committing the extension once to its Durable Object. The agency can settle without sending the brand a transaction hash or another copy of the ad. The checkout, grant lookup, and brand each use the same exact terms. See the [synthetic brand fixture](examples/hosted-brand-reconcile/).

Run `node scripts/build-hosted-brand.mjs` to check the pinned fixtures and build the brand test. Deploy with `wrangler deploy --config wrangler.brand-reconcile.jsonc --var BRAND_SOURCE_COMMIT:<reviewed Git SHA>`. Store a randomly generated 32-byte hex `BRAND_OPERATOR_TOKEN` as a Worker secret. The brand operator submits an authenticated empty `POST /operator/initialize` once to verify the baseline. Scheduled reconciliation checks for the grant every five minutes. An authenticated empty `POST /operator/reconcile` runs the same check immediately. Neither action takes a grant hash, approval upload, or offer ID. `/status` and `/campaign.mp4` are read-only.

For an isolated synthetic timing test set `BRAND_TEST_CUTOVER` to an ISO UTC time and `BRAND_TEST_CLOCK_RATE` to an integer clock speed. Public status shows the projected clock and expiry. Use the normal calendar by leaving both unset. These controls are deployment configuration for the synthetic trial. A playback request cannot change either value.

### Set up another campaign from the brand workspace

In **Campaign**, open **Set up brand release** on the configured Cleared Testnet publisher. The brand operator enters the approved placement, dates, licensor, agreement, and agency agent. Supply the exact MP4, both signed creator permissions and the pinned Agent Card. Setup checks these inputs before opening the slot. Download the agency renewal request from the verified setup and send it with the finished MP4 to the agency. The publisher keeps the signed records private and serves the MP4 at `/campaigns/<slug>/campaign.mp4` during its approved release windows. Use publicly shareable synthetic media on test hosts. The territory identifies the approved placement for the policy check.

The agency imports the brand renewal request in **Campaign**, supplies the same MP4 and sets its own spending and network fee limits. Cleared verifies the request against the publisher's read-only status before proceeding with offer selection and funding. The finished-ad mandate and delegate still use the configured Concordium Testnet deployment. The publisher finds the finalized grant after settlement.

The agency delegate can arm one funded renewal and leave the local process running. Use the original brand request, the purchase order exported during funding, and the exact MP4. Approve a UTC start window with at least two minutes left before the brand's advertised cutoff. Run one job at a time per delegate account.

```sh
node scripts/schedule-finished-renewal.mjs --arm \
  --brand-request brand-renewal-request.json --job cleared-renewal-order.json --file finished.mp4 \
  --mandate "$mandate_id" --signer /private/delegate.json --max-fee-ccd "$delegate_fee_limit" \
  --schedule-at "$scheduled_utc" --latest-start "$latest_utc"
```

The delegate checks the brand status again before signing and spends only from that mandate. The brand applies the result through its own scheduled lookup. Restart with the same arguments and local `var/delegate` journal to recover a pending or finalized transaction. Exit code 2 reports uncertain finality. The runner leaves retries of signed purchases to the operator.

Each campaign stores its own baseline and runs a scheduled grant lookup. View `/campaigns/<slug>/status` for the current window and the finalized grant, if any. The original window stays in effect while a qualifying grant is absent. A public request can read release state and media. Setup requires the operator credential and a new slug.

Use the real UTC calendar for ordinary campaigns. A validation deployment can set `BRAND_CAMPAIGN_TEST_CLOCKS` to a JSON object that maps named synthetic slugs to `{ "cutover": "<UTC instant>", "rate": 2400 }`. The projected time is visible in the status and page, and the projection applies only to those slots.

### Run a revision job

In **Campaign revisions**, price the missing permissions, enter the agency funding account, and select **Download agent work order**. The work order records the revised cut, expected agreements, offers and licence ceiling. The originals stay with the participants and travel through a channel the agency and delegate are permitted to use.

The delegate can inspect the work order with the exact separately supplied source files.

```sh
node scripts/clear-revision.mjs --job cleared-work-order.json \
  --video picture.mp4 --audio soundtrack.m4a --release new-handoff.zip
```

The command reassembles the cut and checks the reviewed offers against testnet. Use the printed plan approval for settlement. The agency funds the exact mandates as described below. After settlement, rerun the inspection command with a fresh output filename to recover the finalized grants and create the brand handoff. An updated offer or source requires a new work order.

Give the revision agent the changed placement, one picture, and up to three soundtracks the producer has approved as alternatives, in preference order. Supply signed permissions and the brand’s own expected issuer and agreement records for each. Keep the source and permission files inside the job directory. `maxSpend` is the combined licence ceiling in test CCD. Network fees are separate.

```json
{
  "placement": {
    "licensee": "Example Brand Ltd",
    "channel": "paid-social",
    "territory": "US",
    "start": "2026-12-01",
    "endExclusive": "2026-12-31"
  },
  "maxSpend": "1.30",
  "selection": "preferred",
  "agency": "<agency Concordium account>",
  "picture": {
    "file": "picture.mp4",
    "permission": "picture-permission.json",
    "expected": { "creator": "<picture creator account>", "agreementRef": "Picture agreement 04" }
  },
  "soundtracks": [{
    "id": "preferred",
    "file": "soundtrack.m4a",
    "permission": "soundtrack-permission.json",
    "expected": { "creator": "<soundtrack creator account>", "agreementRef": "Soundtrack agreement 02" }
  }]
}
```

```sh
node scripts/clear-revision.mjs --job revision.json --release new-handoff.zip
```

The agent assembles and checks each permitted option, recovers matching purchases by agency and scope, and compares the remaining prices. By default it chooses the first eligible cut. Set `selection` to `lowest-new-spend` to choose the eligible cut with the smallest new licence bill. Ties then follow the order in the job. A `covered` result can write the cut-and-receipt ZIP. `needs-approval` lists the exact outstanding offers and exits with code 2. `blocked` exits with code 1.

Automatic recovery searches the named agency account. If the brand or another agency already paid for a permission, include its finalized transaction hash as `purchaseTx` on that source. The agent verifies the supplied grant against the exact source, signed terms and placement before counting it as covered.

To settle outstanding options, fund each mandate at its exact quoted price through the agency wallet and review the plan approval hash. Refund any unused, overfunded mandate for the same scope before funding the exact quote. The creator still signs a permission for each source and the agency still approves each escrow. Then run as the registered testnet delegate with a private signer and a total network fee budget for the redemptions. The runner quotes all redemption fees before signing, reserves the later quotes, and releases unused fee allowance after each finalized redemption. Offer publication and escrow funding have separate network fees.

```sh
node scripts/clear-revision.mjs --job revision.json --release new-handoff.zip --report settlement.json \
  --execute --approve-plan "<reviewed plan hash>" --signer /private/delegate.json --max-fee-ccd "<total redemption fee cap>"
```

The agent checks all mandates before beginning settlement and rechecks the cut before exporting. Each mandate settles separately. If a purchase is uncertain, the agent stops before starting the next one and reports known transaction hashes. A failed verification or export also reports the known settlements and withholds the release. Pass `--report` to save the result as private JSON under a new filename. Rerun without `--execute` to recover finalized grants and review the remaining plan. Placement dates start at 00:00 UTC. The agent can recover older purchases finalized by that start. A new purchase requires a placement date that has yet to start.

## Registered delegate

### Set up creator and agency agents

1. In **Creator offers**, open **Set up a creator agent** using the creator’s funded Concordium testnet wallet. Check an existing agent ID, or review the registration fee and approve it in the wallet. Check the transaction after finality to fill the offer’s agent ID.
2. In **Campaign**, open **Set up an agency agent** with the agency’s own funded testnet wallet. Check an existing active agent or register a new one. Enter the separate delegate’s primary testnet account and download its binding request.
3. In the local agency operator, choose the **Registry binding request** file. Review its agency, delegate and agent ID, then select **Sign and download binding proof**. The operator checks the current registry and signs with its local testnet key. This step makes no transaction.
4. The agency imports the proof, reviews the binding fee, and approves it in the wallet. After the update finalizes, use the verified agent and delegate to fund the exact mandate. For an existing binding, check the agent and choose **Use agency agent and delegate**.

The owner approves registration and binding. The delegate needs a funded account and a private signer file for the local operator. Only the public binding request and proof move between them. If the wallet response is lost, retrieve the public transaction hash from wallet activity and check it in the setup panel.

The corrected buyer-authority build allows one funded or settled mandate per agency and exact file scope. The same licence can be funded again after returning unused escrow. A browser records its approval before opening the wallet. Use **Recorded approvals** to restore the transaction or mandate after a disconnect. An uncertain cancellation stays with that mandate while other mandates are available.

Select **Check funding cost** to see the escrow, estimated maximum agency funding fee and spendable balance before signing. Cleared rechecks those figures before asking the wallet to approve. Compare the fee in the wallet using its current rates. The delegate pays a separate redemption fee.

The operator can inspect a mandate from the repository root without a key.

```sh
node scripts/exercise-mandate.mjs --deployment "$CLEARED_DEPLOYMENT_ID" --mandate "$CLEARED_MANDATE_ID"
```

On the corrected testnet instance, a registered delegate can exercise the approved mandate from its own machine. Create and fund a separate delegate account on Testnet. Follow the [Concordium Testnet wallet guide](https://docs.concordium.com/en/mainnet/tutorials/setup-env.html#set-up-a-wallet) to export that account’s signing key. Use the delegate’s public address and the `signKey` from its account export to make a local signer file with this shape. Keep both files outside the repository on the delegate’s machine.

```json
{
  "network": "testnet",
  "address": "<delegate account address>",
  "signingKey": "<64 hexadecimal characters from signKey>"
}
```

Provision the private agency operator once on the agency machine. Use its paired browser link for day-to-day work:

```sh
export CLEARED_AGENT_SIGNER_JSON="/absolute/path/to/delegate-signer.json"
chmod 600 "$CLEARED_AGENT_SIGNER_JSON"
node scripts/agency-operator.mjs --agency "<agency testnet account>" \
  --signer "$CLEARED_AGENT_SIGNER_JSON" --max-fee-ccd "<local redemption fee ceiling>"
```

For a finished-ad renewal, import the brand request in **Campaign**, check the rights and the funding cost, then fund the mandate. If the exact mandate is already funded, the funding check reopens it. Under **Rights decision**, select **Download funded renewal**. In the paired **Agency operator**, attach that JSON and the exact MP4. Enter the fee cap and leave the UTC run time blank for a suggestion, or choose a time yourself. Select **Review renewal** and check the placement, quote and timing before you arm. Review requires at least two minutes for preflight and reserves at least two more before the brand cutoff for settlement and application. A refusal leaves the mandate funded so you can review another time. The browser shows payment and brand application separately. You can close or reload the tab while the operator stays online.

For a previously downloaded order without funding details, open **Use a separate brand request and mandate ID** in the operator and provide both.

Use **Disarm renewal** in the paired operator before the signing step to stop the scheduled purchase, including after an operator restart. The existing brand cutoff and funded mandate stay in place. To return unused escrow, the agency uses **Cancel unused mandate** in **Campaign**. Once signing has started, follow the recorded transaction and brand status in the operator.

The operator stores one scheduled job and its pairing token in its private state directory. Keep the same state directory and checkout on restart so it can resume the job and share the existing transaction journal. Restrict both the local state and paired link to authorized operators. A different process on this machine cannot start a second operator for the same delegate. `--state-dir` can select a different private directory during provisioning.

Open the private local link printed by the command. Choose the work order and both exact original files, then select **Review work order**. Review checks the placement, each funded mandate, the delegate and fees before offering an approval. Enter a network fee limit and select **Execute approved plan**. The agent rechecks the selected cut and mandates before redeeming. It offers the cut-and-receipt ZIP after verification.

If the connection drops or the operator restarts, choose the same files and review again. This checks pending transactions and recovers finalized grants without signing. The agency wallet in the Cleared workspace handles funding and cancellation of unused escrow.

```sh
node scripts/exercise-mandate.mjs --deployment "$CLEARED_DEPLOYMENT_ID" --mandate "$CLEARED_MANDATE_ID" --execute \
  --signer "$CLEARED_AGENT_SIGNER_JSON" --max-fee-ccd "$CLEARED_AGENT_FEE_BUDGET_CCD"
```

Use the deployment ID that recorded the mandate. The runner reports the chosen deployment and requires an explicit ID for execution when more than one trusted deployment supports purchases.

Before loading the signing key, the runner simulates the exact redemption at a recent finalized block. It adds 20% execution headroom, quotes the full transaction at that block's exchange rates, and checks the fee budget and the delegate's spendable balance. This quote uses the finalized snapshot. Changes before execution can still cause a rejection that uses network energy. The licence escrow is separate. For a large catalogue, pass `--offer-id <ID>` for each candidate to compare. The runner checks every candidate against the on-chain mandate.

The runner records the signed hash before sending and returns the brand verification path after finality. A repeat run checks the recorded hash without broadcasting. If the attempt was finalized as rejected or a later finalized block proves it expired with unused escrow, the runner reports whether a retry is available. Add `--retry` to the explicit execution command to authorize one further attempt, subject to the same fee budget. A settled mandate can recover its transaction and brand link from Concordium without the local journal.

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

The buyer-authority build requires an active agency-owned CIS-8004 token, a bound delegate wallet and a matching wallet nonce at funding and redemption. It also gives the funding agency an immediate cancellation path for unused escrow. Its wire format adds the registry pin. The campaign site can independently verify completed grants from the earlier `13096/0` and `13097/0` instances.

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
