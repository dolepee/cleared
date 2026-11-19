import { buildManifest, buildAdDocument, briefDecision } from "./manifest.js";

// Deployment state is read from config.js so the page never invents a contract
// that does not exist. Empty contract = purchase disabled, export still honest.
const config = window.CLEARED_CONFIG ?? { contract: "", network: "testnet" };

// Filled once the served clip has been verified against the on-chain grant.
let clipMedia = null;

if (clipGrant) {
  $("clip-status").textContent = `Extended — ${clipGrant.scope}, paid ${(clipGrant.paidMicroCcd / 1_000_000).toFixed(2)} test CCD`;
  $("clip-note").textContent = `Grant recorded on chain${clipGrant.transaction ? ` in ${clipGrant.transaction}` : ""}. The manifest carries it.`;
  $("buy").disabled = true;
  $("buy").textContent = "Already purchased";
  $("buy-fine").textContent = "One purchase, one grant. Buying it twice is rejected by the contract.";
}

const decisionEl = document.getElementById("brief-decision");
if (decisionEl) {
  decisionEl.textContent = briefDecision(clipGrant);
}

if (config.contract) {
  // The contract is known; whether it is still *buyable* is decided by the grant
  // above. A recorded purchase must win over a generic "offer available" line.
  $("net").textContent = `${config.network} · contract set`;
  $("build").textContent = `contract: ${config.contract}`;
  if (!clipGrant) {
    $("buy").disabled = false;
    $("buy-fine").textContent = `Contract ${config.contract} on ${config.network}. Payment is in test CCD.`;
    $("clip-status").textContent = `Extension offered — ${(offer.priceMicroCcd / 1_000_000).toFixed(2)} test CCD, ${offer.scope}`;
  } else {
    $("buy").disabled = true;
    $("buy").textContent = "Already purchased";
    $("buy-fine").textContent = "One purchase, one grant. Buying it twice is rejected by the contract.";
  }
} else {
  // No address yet: say so plainly rather than simulate a purchase.
  $("net").textContent = "testnet · not deployed";
}
