# Cleared mainnet rollout

## First eligible campaign

An agency has an existing paid-social ad and a whole-cut licensor who has already agreed to the exact extension, price, territory, brand and dates. The brand must be able to match that licensor and agreement against its own records. A commissioned cut can qualify if one counterparty controls or can sublicense all included rights for the placement. If an editor, label or performer retains a separate necessary right, use separately signed component permissions or resolve the missing permission before releasing. The pilot will test how often agencies have a usable preapproved extension.

TikTok One documents extending advertising authorization for a specific existing video. The Visit Anaheim production agreement includes renewal terms for talent, an example of why a finished video can still carry separate underlying permissions. [TikTok One guidance](https://ads.tiktok.com/resources/help/article/how-to-use-spark-ad-recommendations-in-tiktok-one?lang=en) · [Visit Anaheim agreement, Schedule A](https://www.anaheim.net/DocumentCenter/View/70091/Tiger-House-Agreement)

## Who does what

| Role | Action and responsibility |
| --- | --- |
| Cleared release operator | Deploy the reviewed Wasm release to Concordium mainnet, verify its module reference and production CIS-8004 registry address, and pin that deployment in the app and verifier. Publish the release and explorer references. |
| Whole-cut licensor | Confirm the underlying agreement, sign the extra window for the exact file and offer, and publish the fixed-price offer. The creator account pays its offer transaction fee and receives the licence payout. |
| Agency principal | Own and configure the registered buyer agent. Approve the exact payment mandate and fund escrow. The agency account pays the mandate transaction fee, and an optional cancellation or refund fee. |
| Agency delegate | Compare eligible offers and exercise the agency’s open mandate. The delegate account pays the redemption fee. The runner quotes this fee and stops before signing if its fee budget or balance is insufficient. |
| Brand release operator | Pin the licensor, agreement and Agent Card in its own placement policy. Verify the material using finalized reads, then approve the extension on the brand’s own destination before cutoff. The browser check itself uses no paid transaction. |

## Identity and authority

CIS-8004 supplies the registered agency and creator agent authority checked at settlement. The buyer mandate limits what the delegate may buy. The licensor’s signed statement and the brand’s pre-existing agreement supply the rights basis. The replay links the verified buyer token to Concordium’s Testnet resolver for its current owner, status and Card integrity. The Card from the finalized purchase remains tied to its settlement block. A production identity-provider claim or a proof about a person’s attributes requires a separate credential presentation. The badge gate in the release verifier checks badge validity with Concordium’s registry service and fails closed; the contract cannot enforce it because the registry does not expose badge validity as a field. [Inspect the replay buyer](https://cleared.dolepee.com/workspace/?replay=1#replay-testnet-decision) · [Badge verification reference](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html)

The brand checks that its own agreement gives the named licensor the right to authorize the requested use. For source music, that includes rights to the composition and the specific recording where applicable. A rights claim escalates to the brand’s release operator and the named parties under their agreement. Preserve the grant, signatures and asset fingerprint so the parties can identify the release while the brand evaluates the claim. [U.S. Copyright Office guidance on audiovisual licensing](https://www.copyright.gov/music-modernization/educational-materials/musicians-income.pdf)

## Publishing boundary

The demonstrated publisher is controlled by the brand. It independently applies a verified licence to its own release URL. The US and EU examples represent requested licence territories. Visitor location is outside this check.

Publishing the ad through Meta or TikTok requires the platform’s separate upload, campaign controls and creator authorization where applicable. Meta associates an uploaded video with a video ID, while TikTok Spark Ads require their own creator authorization. A production integration must coordinate those platform requirements with the acquired rights. [Meta video advertising](https://developers.facebook.com/docs/marketing-api/guides/lead-ads/create/v2.6/) · [TikTok authorization errors](https://ads.tiktok.com/resources/help/article/about-spark-ads-code-error-notifications-in-tiktok-ads-manager?lang=en)

## Settlement

Cleared settles native CCD through a funded mandate. The agency approves one exact placement and cap, the delegate exercises it, and a single transaction pays the licensor and records the matching grant. This lets the brand recover the grant after a lost response and lets the principal recover unused escrow. An x402 checkout could support a future distribution channel, with the same mandate, licence evidence and replay guarantees required of its settlement path.

## Release sequence

1. Run a real campaign extension on testnet with one agency and one brand. Record who normally has to approve the extension, elapsed time, any source-file restrictions and whether they would use the workflow again.
2. Re-run deployment and credential checks against the intended mainnet registry and module. Audit escrow cancellation and rejection before operating with real funds. Validate state, finality and grant recovery, including retry without paying twice.
3. Quote offer creation, mandate funding, redemption and any cancellation separately on mainnet. Set the agency’s and delegate’s fee ceilings before the first purchase. The recorded Testnet renewal paid the creator 0.65 test CCD and incurred a separate 44.792005 test CCD redemption fee. Use current mainnet pricing and measured energy for the production budget. [Finalized renewal](https://ccdexplorer.io/testnet/transaction/2ce7a7268141d104cf095b16ba8345337f70474cef65b774d63197d142a93d15)
4. Start with one scoped, capped campaign. Keep the signed and finalized grants available. The brand verifies the exact file and locale-independent UTC cutoff in its own release environment. Stop approval when scope or credentials disagree. Preserve the prior release, identify its cutoff, and reconcile any finalized transaction before retrying.
