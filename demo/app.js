import { buildManifest, buildAdDocument, briefDecision, grantIsActive } from "./manifest.js";
import { planForBrief, BRIEF_DEFAULTS } from "./brief.js";

// Deployment state is read from config.js so the page never invents a contract
// that does not exist. Empty contract = purchase disabled, export still honest.
const config = window.CLEARED_CONFIG ?? { contract: "", network: "testnet" };

// Filled once the served clip has been verified against the on-chain grant.
let clipMedia = null;

const assets = [
  {
    id: "photo",
    kind: "photograph",
    title: "Kitchen window, morning",
    source: "Creator-supplied",
    hash: "a6f5294e3b41d19791f9fb307ddbaa7747b1911c70e714fbaf44be441a56d943",
    state: "covered",
    licence: { scope: "organic and paid social", expires: "2027-03-31" },
  },
  {
    id: "clip",
    kind: "video",
    title: "Demo clip (synthetic placeholder)",
    source: "Creator-supplied",
    state: "expired",
    licence: { scope: "organic only", expired: "2026-10-31" },
  },
  {
    id: "music",
    kind: "audio",
    title: "Original bed (rights unknown)",
    source: "Unknown",
    state: "replaced",
    licence: null,
  },
  {
    id: "stock",
    kind: "still",
    title: "Rain on glass",
    source: "Third-party library",
    state: "unresolved",
    licence: null,
  },
];

const grants = config.grants ?? {};
const offer = {
  offerId: 0,
  scope: "paid-social:EU:30d",
  priceMicroCcd: 5_000_000,
  expiry: "2026-12-19T23:59:00Z",
  active: true,
  purchasedBy: null,
};


const $ = (id) => document.getElementById(id);

function download(name, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function manifest() {
  return buildManifest({
    campaign: "Everyday Weather",
    creator: "R. Adeyemi (test agent)",
    assets,
    grants,
  });
}

const clipGrant = grants.clip;

// Expiry decides whether this grant can authorise media at all. Checked when the
// clip is verified and again at export, because the page can sit open past it.
const grantCoversMedia = () => Boolean(clipGrant) && grantIsActive(clipGrant);

// The export may only embed media the page has verified, so exporting waits for
// this promise and the button stays disabled until it settles.
let mediaVerified = false;
const mediaReady = (async () => {
  const el = document.getElementById("clip-hash");
  if (!clipGrant?.assetHash) {
    // No purchase on record: there is no permitted media to publish, so the ad
    // export stays closed. The manifest still records what is covered.
    if (el) el.textContent = "No purchased clip on record, so there is no ad to export.";
    return;
  }
  if (!grantCoversMedia()) {
    if (el) el.textContent = `The grant expired on ${clipGrant.expiry}, so it does not authorise this media.`;
    return;
  }
  if (!window.crypto?.subtle) return;
  try {
    const response = await fetch("assets/clip.mp4");
    const buffer = await response.arrayBuffer();
    const digest = await window.crypto.subtle.digest("SHA-256", buffer);
    const hex = [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (el) {
      el.textContent =
        hex === clipGrant.assetHash
          ? "Clip hash verified against the on-chain grant."
          : "Clip hash does NOT match the grant.";
    }
    if (hex === clipGrant.assetHash) {
      const bytes = new Uint8Array(buffer);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      clipMedia = { dataUri: `data:video/mp4;base64,${btoa(binary)}`, sha256: hex };
      mediaVerified = true;
    }
  } catch (e) {
    if (el) el.textContent = `Could not verify the clip in this browser: ${e.message}`;
  }
})();

// Export is gated on verification, not just on the promise settling: a file the
// page has not checked must not be published as a cleared ad.
$("export-ad").disabled = true;
$("export-fine").textContent = clipGrant?.assetHash
  ? "Checking the clip against the on-chain grant before export…"
  : "Both files are generated here, in your browser.";
mediaReady.finally(() => {
  $("export-ad").disabled = !mediaVerified;
  if (mediaVerified) {
    $("export-fine").textContent = "Both files are generated here, in your browser.";
  } else if (!clipGrant?.assetHash) {
    $("export-fine").textContent =
      "Export is disabled: no purchased clip on record, so there is no ad to export. The manifest is still available.";
  } else if (clipGrant && !grantCoversMedia()) {
    $("export-fine").textContent =
      "Export is disabled: the grant has expired, so this media is not authorised. The manifest is still available.";
  } else {
    $("export-fine").textContent =
      "Export is disabled: the served clip could not be verified against the grant, so no ad is produced.";
  }
});

$("export-ad").addEventListener("click", async () => {
  await mediaReady;
  if (!mediaVerified) return;
  // Re-check at click time: a page left open past the expiry must not export.
  if (clipGrant && !grantCoversMedia()) {
    // The grant lapsed while the page was open: close the door, not just the download.
    $("export-ad").disabled = true;
    $("export-fine").textContent =
      "Export is disabled: the grant has expired, so this media is not authorised. The manifest is still available.";
    return;
  }
  download("everyday-weather-ad.html", buildAdDocument(manifest(), clipMedia), "text/html");
  $("export-fine").textContent = "Ad exported. It plays on its own and carries its credits.";
});

$("export-manifest").addEventListener("click", () => {
  download("everyday-weather-manifest.json", JSON.stringify(manifest(), null, 2), "application/json");
  $("export-fine").textContent = "Manifest exported. One record per asset, including the ones removed.";
});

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

// --- brief → plan → one purchase -------------------------------------------

function readBrief() {
  return {
    use: document.getElementById("brief-use")?.value ?? BRIEF_DEFAULTS.use,
    market: document.getElementById("brief-market")?.value ?? BRIEF_DEFAULTS.market,
    termDays: Number(document.getElementById("brief-term")?.value ?? BRIEF_DEFAULTS.termDays),
  };
}

function renderPlan(plan) {
  const planEl = document.getElementById("plan");
  if (planEl) {
    planEl.innerHTML = plan.decisions
      .map(
        (d) =>
          `<div class="plan-row ${d.status}"><strong>${d.title}</strong> <span class="badge ${d.status}">${d.status}</span><br><span class="why">${d.reason}</span></div>`,
      )
      .join("");
  }
  const spendEl = document.getElementById("spend");
  if (spendEl) {
    spendEl.textContent = plan.spendMicroCcd === 0
      ? "Spend: 0.00 test CCD — this brief is already covered"
      : `Spend: ${(plan.spendMicroCcd / 1_000_000).toFixed(2)} test CCD for ${plan.purchases.map((p) => p.title).join(", ")}`;
  }

  const buy = document.getElementById("buy-missing");
  const fine = document.getElementById("buy-missing-fine");
  if (!buy) return;

  if (plan.blocked) {
    buy.disabled = true;
    buy.textContent = "Cannot buy this brief";
    if (fine) fine.textContent = plan.unsupported.length
      ? `No payment: ${plan.unsupported.map((u) => `${u.title} (${u.reason})`).join("; ")}.`
      : "No payment: this brief needs more than one purchase.";
    return;
  }
  if (plan.purchases.length === 0) {
    buy.disabled = true;
    buy.textContent = "Nothing to buy";
    if (fine) fine.textContent = "Every asset in this brief is already covered. Nothing is spent.";
    return;
  }
  buy.disabled = false;
  buy.textContent = `Buy the missing permission (${(plan.purchases[0].priceMicroCcd / 1_000_000).toFixed(2)} test CCD)`;
  if (fine) fine.textContent = `${plan.purchases[0].title}: ${plan.purchases[0].reason}. One purchase, one grant.`;
}

function currentPlan() {
  return planForBrief(readBrief());
}

for (const id of ["brief-use", "brief-market", "brief-term"]) {
  const el = document.getElementById(id);
  if (el) el.addEventListener("change", () => renderPlan(currentPlan()));
}
renderPlan(currentPlan());

const buyButton = document.getElementById("buy-missing");
if (buyButton) {
  buyButton.addEventListener("click", async () => {
    const plan = currentPlan();
    if (plan.blocked || plan.purchases.length !== 1) return;
    const state = document.getElementById("purchase-state");
    buyButton.disabled = true;
    if (state) state.textContent = "Asking the purchase service for a signed transaction…";
    try {
      const response = await fetch("/api/purchase", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ offerId: plan.purchases[0].offerId, brief: plan.brief }),
      });
      if (!response.ok) throw new Error(`purchase service answered ${response.status}`);
      const result = await response.json();
      if (state) {
        state.textContent = `Finalized in ${result.transaction}. Grant recovered for offer ${result.grant.offerId}.`;
      }
      window.localStorage?.setItem("cleared.lastGrant", JSON.stringify(result));
      window.dispatchEvent(new CustomEvent("cleared:grant", { detail: result }));
    } catch (e) {
      if (state) state.textContent = `No payment was attempted: ${e.message}`;
      buyButton.disabled = false;
    }
  });
}
