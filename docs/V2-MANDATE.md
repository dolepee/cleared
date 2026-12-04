# Cleared v2 — delegated purchase

Testnet only. This page records the original v2 deployment and the later
buyer-authority build. The v1 preview still uses contract `13087/0`.

The `contract-v2/` workspace member (`cleared-v2`) builds the original mandate
ABI to `build/cleared_v2.wasm.v1` and the buyer-authority ABI to
`build/cleared_v3.wasm.v1`. The Node service still calls the v1 `purchase`
ABI in `contract/`.

## What changed

V1 let a buyer purchase an offer with a single shared signer. V2 splits the buyer
side into an **agency** that funds a single-use mandate and an **agent** that may
redeem exactly one matching offer inside terms the agency approved.

* Agency: `createMandate(terms, agent, redeemBy)` payable. Escrow equals the cap.
  The caller is the principal and the only address that can be refunded.
* Creator: `createOffer(terms, price, expiry)`. The caller must be the creator in
  the terms, and the contract recomputes the terms digest before storing it.
* Creator, off-chain: `createOfferWithPermit(terms, price, expiry, permit)`. The
  delegate named in a creator-signed permit publishes exactly the terms and price
  the creator signed, once, before `permit_expiry`. See "Creator permits" below.
* Agent: `redeem(mandateId, offerId)`. Sender must be the mandate's agent. The
  offer must reproduce every field of the approved terms, sit at or below the cap,
  and be live. In the same execution the contract reads the seller's CIS-8004
  agent (owner, active, wallet nonce) before paying.
* Anyone: `refund(mandateId)` after `redeemBy`, paying the principal only.

Reads: `getGrant(offerId)`, `getOffer(offerId)`, `getMandate(mandateId)`,
`getRegistry()`, `probe(tokenId)`.

`createOfferWithPermit` records the spent permit in a new `consumed_permits`
state map, so this build changes the state layout. It cannot be applied to an
already deployed instance; deploy a fresh one. That is the cost of making a
permit single-use without a migration hook.

## Creator permits

A creator signs `cleared.creator-permit/1`: the domain string, this contract's
address, the creator, the delegate, the terms digest, the exact price and both
expiries. The creator passes the lowercase hex from `permitMessageHex` as
text to Concordium's `signMessage`. The delegate submits the permit fields and
wallet signature. The contract re-derives the wallet message digest and calls
`check_account_signature` against the creator's
current account keys, and refuses anything that does not reproduce the signed
terms and price exactly.

The permit is single-use: the SHA-256 of the signed bytes is written to
`consumed_permits` in the same transaction as the offer, and a repeat submission is refused with
`PermitAlreadyUsed`. Signing the same payload again does not reset it.
Replacing the keys that signed an unused permit invalidates that permit
because the check uses the account's current credentials.

## Two clocks

`redeemBy` lives on the mandate: how long the agency's money may be claimed.
`runStart`/`runEnd` live in the terms: when the ad may run. They are separate
fields and never interchangeable. Refund opens only after `redeemBy`.

## Terms document — `cleared.terms/1`

```
"CLEAREDTERMS1\n"      14 bytes
version                u8   = 1
creator                32   raw account address
agent_token_id         u64  little-endian
expected_wallet_nonce  u64  little-endian
asset_hash             32
licensee               32
channel_len            u32  little-endian
channel                UTF-8
territory_len          u32  little-endian
territory              UTF-8
run_start_ms           u64  little-endian
run_end_ms             u64  little-endian
```

SHA-256 over exactly those bytes is `terms_digest`. Price, expiry, principal and
agent are outside the digest on purpose: one creator-approved document can back
several offers at different prices and several agencies' mandates.

Known-good vector (tests use it): creator `01`×32, tokenId 1, nonce 1, asset
`07`×32, licensee `09`×32, channel `paid-social`, territory `EU`, run 1000 →
2592000000, digest
`b40832d08af3e0bb33ec41e12db993a897615a0d1806883c744deba59e0bb369`.

## Grant

`offerId, mandateId, principal, agent, creator, agentTokenId,
expectedWalletNonce, licensee, assetHash, termsDigest, channel, territory,
runStart, runEnd, paid, grantedAt`.

The seller token id and pinned nonce travel with the grant so a verifier can
rebuild the digest from `getGrant` alone, without a second read at a different
block. The offer is not returned: it is mutable state, and a verifier should not
depend on it.

## Buyer authority and evidence

The original v2 mandate names a delegate account. The buyer-authority build
also checks its CIS-8004 token owner, active status, bound delegate wallet and
wallet nonce when the agency funds the mandate and when the delegate redeems
it. The funding principal can cancel unused escrow immediately, including
after buyer authority changes. The testnet accounts are build-team credentials.

- **Finalized testnet registry rotation.** The delegate wallet for CIS-8004
  token `1321` moved from A to B and back to A. Its wallet nonce advanced from
  `2` to `3` to `4`. [Finalized return to wallet A](https://ccdexplorer.io/testnet/transaction/c470014e243518b683dccc88a73d66561c505f26b8c3c133781f87a1d6393f6f).
- **Contract regression fixtures.** The buyer-authority tests exercise an
  away-and-back wallet rotation, a change of owner and an inactive status.
  They check that stale redemption leaves the mandate, offer, escrow and
  creator balance unchanged and creates no grant. Separate tests check that
  cancellation returns unused escrow only to its funding principal and that
  changes in buyer authority leave completed grants intact. The original v2
  seller owner change is also a fixture. These settlement and payout assertions
  run against the mock registry.

From the repository root, `./scripts/ci.sh` rebuilds the contract and mock
registry Wasm artifacts and runs both mandate variants. To rerun the
buyer-authority suite against those fresh artifacts, use
`cargo test -p cleared-v2 --features buyer-authority`. The integration harness
loads Wasm from disk, so rebuild through `./scripts/ci.sh` after changing the
contract or mock registry.

## Creative

`demo/assets/v2-demo-creative.mp4` — eight seconds, 1,570,487 bytes, original
synthetic creative owned by the build team (branch `codex/v2-demo-creative` at
`8c6c030`), SHA-256
`47ff2051a7f76668dad3c3011cf197bb7e041bf520bffc87d83c6ee67833d44c`. The grant
binds these exact bytes.

## Live selection run

`scripts/agent-select.mjs` reads every offer, compares each against the mandate's
approved terms and cap, prints a verdict per offer, then (with `--execute`)
redeems the cheapest eligible one. Run against mandate 4 over offers 0–6:

| Offer | Price | Verdict |
| --- | --- | --- |
| 0, 3 | 1.0 CCD | sold |
| 1, 4 | 0.6 CCD | wrong territory |
| 2 | 2.0 CCD | different asset |
| 5 | 2.0 CCD | over cap |
| 6 | 1.0 CCD | eligible, chosen |

Run against mandate 5 over offers 0-10 with the creative bound:

| Offer | Price | Verdict |
| --- | --- | --- |
| 0, 3, 6 | 1.0 CCD | sold |
| 1, 4, 7 | 0.6 CCD | wrong territory |
| 2, 5 | 2.0 CCD | different asset |
| 8 | 2.0 CCD | over cap |
| 9 | 1.0 CCD | eligible, chosen |

Purchase `f5dd5ee83fcf073ce82cb909618af9930837794390c0df3ea8af49b9349cb1ba`
(mandate 5, offer 9). The selector reads one finalized state and evaluates
offer expiry as of that block. To reproduce the decision before purchase,
run the selector without `--execute`. It needs no signing key.

```sh
node scripts/agent-select.mjs --mandate 5 --from 7 --to 9 \
  --block 00e7c85227aeec8bab2e1443cbf64dad4613b475d57bd4e149a6e5adb64b0d8e
```

Before signing, the selector re-reads the mandate live and refuses if it is
already redeemed, refunded or expired. Exercised on mandate 6 against offer 10:
the pinned read said eligible, the live read said expired, and the run ended
`refuse before signing` with no transaction.

## Original v2 testnet evidence

Contract `13096/0`, module
`a975493e9f2141ec98379363d628540e8eb8880c71c6b147ef326164409b2fa1`.

| Case | Result | Tx |
| --- | --- | --- |
| Grant bound to the shipped MP4 | success | `79869c0868698145dbe90b047d2b2d3f89aa4c7896a11dea9dc57673f9b3d11f` |
| Wrong territory, cheaper offer (fixture rejection) | refused, node reason -11 `TermsMismatch` | `2bb74809453948730a81019264536a304a6bf7855f3472c8bd69b2fdb3b40736` |
| Over cap (fixture rejection) | refused, node reason -12 `PriceAboveCap` | `e778bd07e4ffd5e5fcec8dfcbd4d0b97f2ecca47684abc9a175a4fe48302192d` |
| Replay of a redeemed mandate | refused, node reason -5 `AlreadyRedeemed` | `179cb2d2be398229e11bda8e89421e61fadf27c4fac5348d845fda1d90807147` |
| Refund after deadline | principal paid, caller not | `5ba955cc757353d97ab2020123ac911b7168eb113b51650657d637370f846e5e` |
| Redeem after refund | refused, node reason -6 `MandateRefunded` | `f78167473a59fc133a2645435e383d5dc7dc6a7fc1ce770698ec9ab75cf77027` |

The values are the finalized node's own reject reasons, not the contract's codes.
A contract rejection arrives as `-(code + 1)`, so codes 10, 11, 4 and 5 read as
-11, -12, -5 and -6. The wrong-territory and over-cap runs are staged fixture
rejections: they exist to prove the guard refuses and were never purchase
attempts, and `verify/bundle.json` marks both with `fixture: true` alongside each
`nodeReject` value.

Contract balance stayed 1,500,000 microCCD across both refusals, so escrow is
untouched before a valid redemption.

## Publish on behalf of a creator

Open `/workspace/?view=creator&permit=1` on a local build (`npm run build:site`) to
use the isolated creator-permit contract at Concordium Testnet `13226/0`. The
ordinary workspace uses the existing purchase contract.

The creator enters the offer and selects its exact MP4 or M4A, names the
delegate, and signs a message in Concordium Wallet for Web. The exported JSON
is a single-use authorization for that delegate to publish the specified offer
before expiry. The delegate imports it, checks the fee and terms, and approves
the publication from the named account. The publication has no attached CCD.
If the confirmation is interrupted, use the wallet’s transaction history to
recover the offer by transaction hash.

Offer publication does not buy a licence. The agency still approves its
funded mandate, the authorized buying agent redeems it, and the brand checks
the resulting grant and its underlying rights evidence. The permit file is
separate from the rights agreement.

## Verify the release

Run `npm ci` from the repository root. The following command reads the
finalized grant from a Concordium testnet node and checks the delivered file
and approved terms. Supply the creator account and intended campaign from
your own brief. The end date is exclusive and the dates are UTC.

```sh
node scripts/verify-release.mjs --bundle verify/bundle.json \
  --file demo/assets/v2-demo-creative.mp4 \
  --creator 2yABXbKLU6g1MukCqSCorvkXPwBqS8Q569ze9fSVDiApLf1E5q \
  --licensee 'Shadow Demo Agency Ltd' --channel paid-social --territory EU \
  --start 2026-12-01 --end-exclusive 2026-12-31
```

`verify/index.html` is static and dependency-free. Load `verify/bundle.json` and
the delivered file.

The browser checks only the files you supply. It recomputes the
document digest, rebuilds the digest from the grant fields, checks the grant
against the document, re-encodes the creator address in Concordium's display form
and hashes the file you actually have. It never contacts a node, resolves
`13096/0` or reads a block, so a pass means the two artefacts you supplied agree
with each other — not that the grant exists on chain or that its purchase is
final. The receiver can type their own expected licensee, channel, territory and
run window. Blank fields are reported as unchecked. Use the command above to
verify the grant directly on testnet.

## Media evidence

Two files, and they are not interchangeable.

`demo/assets/clip.mp4` is a three-second title card (5,913 bytes, sha256
`a6f5294e…d943`), committed as **fixture evidence only**: a small, stable file
whose bytes can be hashed and compared. The early evidence runs (offers 0–3,
mandates 0–3) bind it. It is not a licensed asset and nothing should present it
as one.

`demo/assets/v2-demo-creative.mp4` is the eight-second creative bound to the live
selection run, described under **Creative** above. It is owned by the build team
and generated, not filmed, so it is also not the client's creator-approved
footage. If the owner has an original creator-approved video that differs from
both, staging it against the v2 contract is still open work.
