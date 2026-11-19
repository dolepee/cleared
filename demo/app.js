import { buildManifest, buildAdDocument, briefDecision, grantIsActive, scopeCoversBrief } from "./manifest.js";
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
    state: "covered",
    // Organic use is already licensed; paid social is the missing right, and the
    // only thing this campaign ever pays for.
    licence: { scope: "organic", expires: null },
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
  offerId: 8,
  scope: "paid-social:EU:30d",
  priceMicroCcd: 1_000_000,
  expiry: "2026-12-17T18:17:06.939Z",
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

// Only a grant this session bought or explicitly recovered may authorise
// anything. A grant sitting in the shipped config is data, not permission: it
// must never turn a judge's paid brief into "already covered".
let clipGrant = grants.clip?.source === "session" ? grants.clip : null;
const sessionGrant = () => Boolean(clipGrant) && clipGrant.source === "session";

// Expiry decides whether this grant can authorise media at all. Checked when the
// clip is verified and again at export, because the page can sit open past it.
const grantCoversMedia = () => sessionGrant() && grantIsActive(clipGrant);

// A grant is one asset, one market, one term. Playback is authorised only while
// the grant is live *and* the brief on screen is inside that exact scope: a
// grant for paid-social:EU:30d says nothing about GB or 60 days.
function grantCoversSelectedBrief() {
  if (!clipGrant) return false;
  return scopeCoversBrief(clipGrant.scope, readBrief());
}

const mediaVerified = () => Boolean(clipMedia) && clipMedia.sha256 === clipGrant?.assetHash;
const playbackAuthorised = () => mediaVerified() && grantCoversMedia() && grantCoversSelectedBrief();
/** Turn a service grant into what this page renders, keeping the term honest. */
function adoptGrant(grant, transaction) {
  if (!grant) return null;
  const termDays = Number(String(grant.scope ?? "").split(":")[2]?.replace("d", "")) || 30;
  const grantedAt = new Date(grant.grantedAtMs ?? Date.now());
  const adopted = {
    offerId: grant.offerId,
    assetHash: grant.assetHash,
    scope: grant.scope,
    paidMicroCcd: Number(grant.paid ?? 0),
    grantedAt: grantedAt.toISOString(),
    expiry: new Date(grantedAt.getTime() + termDays * 86_400_000).toISOString(),
    transaction: transaction ?? grant.transaction ?? null,
    buyer: grant.buyer,
  };
  adopted.source = "session";
  clipGrant = adopted;
  grants.clip = adopted;
  return adopted;
}

// The export may only embed media the page has verified, so exporting waits for
// this promise and the button stays disabled until it settles.
async function verifyClip() {
  const el = document.getElementById("clip-hash");
  try {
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
    }
  } catch (e) {
    if (el) el.textContent = `Could not verify the clip in this browser: ${e.message}`;
  } finally {
    syncExportButton();
  }
}

function syncExportButton() {
  const allowed = playbackAuthorised();
  $("export-ad").disabled = !allowed;
  if (allowed) {
    $("export-fine").textContent = "Both files are generated here, in your browser.";
  } else if (!clipGrant?.assetHash) {
    $("export-fine").textContent =
      "Export is disabled: no purchased clip on record, so there is no ad to export. The manifest is still available.";
  } else if (!grantCoversMedia()) {
    $("export-fine").textContent =
      "Export is disabled: the grant has expired, so this media is not authorised. The manifest is still available.";
  } else if (!grantCoversSelectedBrief()) {
    $("export-fine").textContent = `Export is disabled: the grant covers ${clipGrant.scope} only, so it does not authorise this brief. The manifest is still available.`;
  } else {
    $("export-fine").textContent =
      "Export is disabled: the served clip could not be verified against the grant, so no ad is produced.";
  }
}

const mediaReady = verifyClip();

// Export is gated on verification, not just on the promise settling: a file the
// page has not checked must not be published as a cleared ad.
$("export-ad").disabled = true;
$("export-fine").textContent = clipGrant?.assetHash
  ? "Checking the clip against the on-chain grant before export…"
  : "Both files are generated here, in your browser.";
mediaReady.finally(syncExportButton);

$("export-ad").addEventListener("click", async () => {
  await mediaReady;
  // Re-check at click time: a page left open past the expiry, or a brief edited
  // after the purchase, must not export media the grant no longer authorises.
  if (!playbackAuthorised()) {
    syncExportButton();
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

if (config.contract) {
  // The contract is known; whether it is still *buyable* is decided by the grant
  // above. A recorded purchase must win over a generic "offer available" line.
  $("net").textContent = `${config.network} · contract set`;
  $("build").textContent = `contract: ${config.contract}`;
  if (!clipGrant) {
    // The brief editor is the only place that buys; this card button must not
    // look enabled while doing nothing.
    $("buy").disabled = true;
    $("buy").textContent = "Choose the brief above";
    $("buy-fine").textContent = `Contract ${config.contract} on ${config.network}. Purchases start from the brief editor.`;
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
    spendEl.textContent = plan.blocked
      ? "Spend: 0.00 test CCD — this brief cannot be cleared, so nothing is bought"
      : plan.spendMicroCcd === 0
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
  const held = {};
  if (sessionGrant() && clipGrant?.scope && grantIsActive(clipGrant)) held.clip = clipGrant.scope;
  return planForBrief(readBrief(), { heldScopes: held });
}

for (const id of ["brief-use", "brief-market", "brief-term"]) {
  const el = document.getElementById(id);
  if (el) el.addEventListener("change", () => {
    renderPlan(currentPlan());
    // Changing the brief changes what the held grant authorises, so the
    // playable export follows the brief, not just the purchase.
    if (decisionEl) decisionEl.textContent = briefDecision(clipGrant, Date.now(), readBrief());
    syncExportButton();
  });
}
renderPlan(currentPlan());
if (decisionEl) decisionEl.textContent = briefDecision(clipGrant, Date.now(), readBrief());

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
      const result = await response.json();
      if (!response.ok && response.status !== 202) {
        // A definite refusal: nothing was sent, and the reason is the service's.
        if (state) state.textContent = `No payment was made: ${result.error ?? `service answered ${response.status}`}`;
        buyButton.disabled = false;
        return;
      }
      if (response.status === 202 || result.pending) {
        if (!result.transaction) {
          if (state) {
            state.textContent =
              "A transaction was signed but its hash was not recorded. Nothing new will be sent; reload later and the outcome will be reconciled.";
          }
          buyButton.disabled = true;
          return;
        }
        window.localStorage?.setItem("cleared.lastTx", result.transaction);
        if (state) state.textContent = `Submitted in ${result.transaction}. Waiting for finality…`;
        const settled = await pollGrant(result.transaction);
        if (settled?.rejected) {
          if (state) state.textContent = `Transaction ${result.transaction} was rejected: ${settled.error}. No licence was bought.`;
          buyButton.disabled = false;
          return;
        }
        if (!settled) {
          if (state) state.textContent = `Still not finalized: ${result.transaction}. Reload later and the grant is recovered from the transaction.`;
          buyButton.disabled = true;
          return;
        }
        adoptGrant(settled.grant, settled.transaction);
        refreshGrantUI();
        renderPlan(currentPlan());
        if (state) state.textContent = `Finalized in ${settled.transaction}. Grant recovered for offer ${settled.grant.offerId}.`;
        await verifyClip();
        return;
      }
      if (!response.ok) throw new Error(result.error ?? `purchase service answered ${response.status}`);
      if (state) {
        state.textContent = `Finalized in ${result.transaction}. Grant recovered for offer ${result.offerId ?? result.grant?.offerId}.`;
      }
      window.localStorage?.setItem("cleared.lastTx", result.transaction ?? "");
      adoptGrant(result.grant, result.transaction);
      refreshGrantUI();
      renderPlan(currentPlan());
      await verifyClip();
    } catch (e) {
      // A lost reply is not the same as a refused one: the service may have sent
      // it. Keep the intent and say so, so a reload recovers instead of re-paying.
      if (state) {
        state.textContent =
          "The reply was lost, so the outcome is unknown. Retrying the same brief recovers the existing transaction instead of paying again.";
      }
      buyButton.disabled = false;
    }
  });
}

function refreshGrantUI() {
  if (!clipGrant) return;
  const scope = $("clip-status");
  if (scope) scope.textContent = `Extended — ${clipGrant.scope}, paid ${(clipGrant.paidMicroCcd / 1_000_000).toFixed(2)} test CCD`;
  const note = $("clip-note");
  if (note) note.textContent = `Grant recorded on chain${clipGrant.transaction ? ` in ${clipGrant.transaction}` : ""}. The manifest carries it.`;
  const decision = $("brief-decision");
  if (decision) decision.textContent = briefDecision(clipGrant, Date.now(), readBrief());
  const buy = $("buy");
  if (buy) {
    buy.disabled = true;
    buy.textContent = "Already purchased";
  }
  const fine = $("buy-fine");
  if (fine) fine.textContent = "One purchase, one grant. Buying it twice is rejected by the contract.";
}

async function startSession() {
  try {
    const res = await fetch("/api/session", { method: "POST" });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function recoverGrant() {
  const tx = new URLSearchParams(window.location?.search ?? "").get("tx")
    ?? window.localStorage?.getItem("cleared.lastTx");
  if (!tx) return null;
  try {
    const res = await fetch(`/api/grant?tx=${encodeURIComponent(tx)}`);
    if (!res.ok) return null;
    const body = await res.json();
    if (!body.grant) return null;
    adoptGrant(body.grant, body.transaction ?? tx);
    refreshGrantUI();
    renderPlan(currentPlan());
    await verifyClip();
    return body;
  } catch {
    return null;
  }
}

void startSession();
void recoverGrant();

async function pollGrant(transaction) {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      const res = await fetch(`/api/grant?tx=${encodeURIComponent(transaction)}`);
      if (res.status === 200) {
        const body = await res.json();
        if (body.grant) return body;
      }
      if (res.status === 409) {
        let body = {};
        try { body = await res.json(); } catch { /* ignore */ }
        return { rejected: true, error: body.error ?? "the purchase transaction was rejected" };
      }
    } catch {
      // keep waiting
    }
  }
  return null;
}
