# Verify a finished-ad extension

This synthetic US paid-social campaign uses one finished MP4. The creator signed the original December 1–8 window and authorized an extra week for the same file. The registered agency delegate bought offer 11 for 0.65 test CCD and left the cheaper organic-only offer 10 unsold. The creator payout and network fees are separate. [Finalized purchase](https://ccdexplorer.io/testnet/transaction/d47c0b3bf5836abc7f34e9cd3d066abd9136975a1f35207fee1696374faed2cb)

## Check the delivered file and paperwork

Run from the repository root with Node 22 or later and network access to Concordium testnet. No signer or account credentials are needed.

```sh
npm ci
fixture=examples/testnet-extension
purchase=d47c0b3bf5836abc7f34e9cd3d066abd9136975a1f35207fee1696374faed2cb
node scripts/check-release.mjs --file "$fixture/campaign.mp4" \
  --brief "$fixture/extension-policy.json" --tx "$purchase" \
  --authorization "$fixture/extension-approval.json" --card "$fixture/agent-card.json" \
  --historical
```

The result identifies the exact MP4 hash, the December 8–15 UTC placement, the purchase, the settlement block and the issuer credential block used to verify the separate signature. Historical mode confirms the evidence for that placement and leaves publishing disabled. The fixture’s agreement reference is synthetic.

Open [the finished MP4](campaign.mp4) locally to play it. The [brand test site](https://judging-window.dolepee-cleared-brand-test.pages.dev/) serves the same file at `/campaign.mp4` from December 1 at 00:00 UTC until December 15 at 00:00 UTC. Its `/status` reports the fingerprint and schedule. The original window ends December 8 at 00:00 UTC. This is a test destination with a UTC schedule, irrespective of visitor location.

## Verify a refusal and preserve the brand’s slot

Before the original cutoff on December 8, use a new private local directory to exercise the publishing path. Include the original approval, then try the paid extension against a mismatched territory.

```sh
slot=$(mktemp -d)
cp "$fixture/baseline-policy.json" "$slot/destination.json"
node scripts/publish-release.mjs --destination "$slot" \
  --file "$fixture/campaign.mp4" --evidence "$fixture/baseline-approval.json"
cp "$slot/approved-release" "$slot/baseline.snapshot"

node -e 'const fs = require("node:fs"); const policy = JSON.parse(fs.readFileSync(process.argv[1])); policy.placement.territory = "EU"; fs.writeFileSync(process.argv[2], JSON.stringify(policy));' \
  "$fixture/extension-policy.json" "$slot/destination.json"
node scripts/publish-release.mjs --destination "$slot" \
  --file "$fixture/campaign.mp4" --tx "$purchase" \
  --authorization "$fixture/extension-approval.json" --card "$fixture/agent-card.json"
```

The EU request exits with `SCOPE_MISMATCH`. Check that the original bytes are unchanged and the extension record is absent before restoring the approved US policy.

```sh
cmp "$slot/baseline.snapshot" "$slot/approved-release"
test ! -e "$slot/approved-extension"
cp "$fixture/extension-policy.json" "$slot/destination.json"
node scripts/publish-release.mjs --destination "$slot" \
  --file "$fixture/campaign.mp4" --tx "$purchase" \
  --authorization "$fixture/extension-approval.json" --card "$fixture/agent-card.json"
cmp "$slot/baseline.snapshot" "$slot/approved-release"
node scripts/publish-release.mjs --destination "$slot" --inspect
```

The brand’s slot now has the same MP4 and the later expiry. Running that valid publication again returns `committed: false`. Once the original cutoff has passed, use the read-only verification above to check the paperwork and the brand test site to inspect the already approved schedule.
