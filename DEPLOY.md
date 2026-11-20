# Deploying Cleared to testnet without handing over keys

## Activate the campaign website

The campaign website uses the buyer-authority build. The deployment commands later in this document apply to the original v1 service.

1. In a clean release worktree, run `./scripts/ci.sh` to build `build/cleared_v3.wasm.v1`. Deploy that artifact to Concordium testnet and initialize a fresh instance against the CIS-8004 registry at `12802/0`. Keyed storage requires this fresh instance. Record the module reference and confirm the instance's source module against the finalized node.
2. In the local worktree, set `PURCHASE_DEPLOYMENT` in `site/deployments.mjs` to the new instance and module reference. Give it a new deployment ID and set `buyerAuthority: true` and `purchaseIndex: true`. Retain the prior purchase deployment as a separate entry in `TRUSTED_DEPLOYMENTS`, with its original ID, address and module reference. This keeps its existing grants and escrow recovery available. Build with `npm run build:site` and serve `build/site` locally.
3. Use the local **Creator** form with an active registered creator agent to sign the first offer. Use **Campaign** with a separate agency wallet to fund a mandate for its registered delegate. Have the delegate exercise it with `scripts/exercise-mandate.mjs` and a bounded network fee. Wait for finality. In **Verify release**, check the resulting grant against the exact MP4 and intended campaign and confirm the displayed block and settlement contract.
4. Submit the tested pin for CI and Codex review on the exact commit. Publish the reviewed build once the purchase and verification checks pass. To return earlier escrow or withdraw an earlier offer, select the contract that recorded it in **Existing mandate** or **Withdraw an unsold offer**.

## Original v1 deployment

You keep the account and its keys. The browser wallet cannot deploy a module or call a
contract entrypoint — it sends CCD and nothing else — so the deployment steps below run
in `concordium-client`, which asks your account file (or a hardware key) to sign each
transaction locally. Nothing is signed anywhere else.

## 0. What you need

- A **new, dedicated** testnet account: Browser Wallet → switch to Testnet → create
  account (testnet identity, email code) → **Request CCD** once, which credits
  **20,000 test CCD**. That single click is the only funding.
- A second testnet account to act as the buyer, funded by a small transfer (10 CCD) from
  the first. A purchase needs two parties; using one account for both proves nothing.
- `concordium-client` on a machine you control: either the release binary for your OS
  from `github.com/Concordium/concordium-node/releases`, or `cargo install concordium-client`.

Send me only the **public address** of the creator account. I will verify it exists on
chain and wire it into the demo. Do not send the seed, the private key, or a wallet file.

## 1. Deploy the module

```bash
concordium-client module deploy cleared.wasm.v1 \
  --sender <CREATOR-ADDRESS> \
  --name cleared \
  --grpc-ip grpc.testnet.concordium.com \
  --grpc-port 20000
```

The module file is `build/cleared.wasm.v1` in the repository (48 kB, built with
cargo-concordium 5.0.0). Note the module reference it prints.

## 2. Initialise the contract

The init parameter is `InitParam { registry: ContractAddress, registry_contract: String }`.
For the testnet CIS-8004 registry at `<12802, 0>` with the contract name `CIS-8004`, that is
the 16-byte address followed by a u32 length and the name bytes:

```
02320000000000000000000000000000 08000000 4349532d38303034
```

`node scripts/params.mjs init 12802 0` prints exactly this. Omitting the name leaves the
contract unable to read its parameter and the init rejects.

```bash
concordium-client contract init cleared \
  --contract cleared \
  --sender <CREATOR-ADDRESS> \
  --parameter 02320000000000000000000000000000080000004349532d38303034 \
  --energy 30000 \
  --grpc-ip grpc.testnet.concordium.com \
  --grpc-port 20000
```

Note the contract address it prints. That is the address the demo needs.

## 3. Register the creator's agent, then publish the offer

The contract checks the seller's CIS-8004 agent at purchase time, so the creator needs an
agent registered on `<12802,0>` first, owned by the creator account. Registering uses the
registry's own `register` entrypoint and costs energy, not a licence fee.

Then publish the offer. Parameter for a 30-day paid-social extension, price 1 CCD, asset
hash `0x11…11`, agent token 1, expected wallet nonce 0:

```
01000000000000000000000000000000111111111111111111111111111111111111111111111111111111111111111112000000706169642d736f6369616c3a45553a33306440420f0000000000a099be90a2010000
```

```bash
concordium-client contract update <CONTRACT-ADDRESS> \
  --entrypoint createOffer \
  --parameter <the hex above> \
  --sender <CREATOR-ADDRESS> \
  --energy 10000 \
  --grpc-ip grpc.testnet.concordium.com --grpc-port 20000
```

Rebuild the hex with different terms using `node scripts/params.mjs` in the repository;
the script prints the exact bytes for any price, expiry, token id and nonce.

**The nonce must match the registry.** Read it first. Both `agentOf` and
`getAgentWalletNonce` take an `AgentTokenId`: one byte `0x08`, then the id as a
little-endian u64 — nine bytes in total, not eight. Token 1294 is
`080e05000000000000`.

```bash
concordium-client contract invoke <REGISTRY-ADDRESS> --entrypoint getAgentWalletNonce \
  --parameter <08 + token id as 8-byte LE> --grpc-ip grpc.testnet.concordium.com --grpc-port 20000
```

A raw 8-byte id is rejected by the registry, and passing a `Vec<u8>` through
`invoke_contract_read_only` prefixes it with a u32 length, producing a 13-byte
parameter that also gets rejected. Cross-contract calls must go through
`invoke_contract_raw_read_only` with `Parameter::new_unchecked(&bytes)`.

## 4. Buy it from the second account

```bash
concordium-client contract update <CONTRACT-ADDRESS> \
  --entrypoint purchase \
  --parameter 0000000000000000 \
  --amount 1.000000 \
  --sender <BUYER-ADDRESS> \
  --energy 10000 \
  --grpc-ip grpc.testnet.concordium.com --grpc-port 20000
```

Success means the creator was paid, the grant was written, and the registry check passed
inside that transaction. The grant is readable afterwards:

```bash
concordium-client contract invoke <CONTRACT-ADDRESS> --entrypoint getGrant \
  --parameter 0000000000000000 --grpc-ip grpc.testnet.concordium.com --grpc-port 20000
```

## 5. Tell me the two addresses

Contract address and transaction hashes. I verify them on chain, put the contract address
into the demo, and the manifest stops saying "not purchased".

## What each step proves

| Step | Proves |
| --- | --- |
| deploy + init | the module is the one in this repository |
| createOffer | the terms are fixed before the buyer appears |
| purchase | payment and grant happen in one transaction, gated on the registry |
| getGrant | the buyer's record survives without trusting the seller |
