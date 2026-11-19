import { buildManifest, buildAdDocument } from "./manifest.js";

// Deployment state is read from config.js so the page never invents a contract
// that does not exist. Empty contract = purchase disabled, export still honest.
const config = window.CLEARED_CONFIG ?? { contract: "", network: "testnet" };

// Filled once the served clip has been verified against the on-chain grant.
let clipMedia = null;

// A changed brief arrives, and the agent says what that means for the licence we hold.
const brief = {
  previous: { markets: "EU", termDays: 30 },
  current: { markets: "EU + DE", termDays: 60 },
};

function briefDecision(grant) {
  if (!grant) return "No grant on record. The agent would request an offer before any paid use.";
  const covered = grant.scope === "paid-social:EU:30d";
  const changed =
    brief.current.markets !== brief.previous.markets ||
    brief.current.termDays !== brief.previous.termDays;
  if (!changed) return `Brief unchanged. Grant ${grant.scope} covers this use until ${grant.expiry}.`;
  if (!covered) return "Grant does not cover the changed brief. The agent would ask for a new offer.";
  return `Brief changed to ${brief.current.markets}, ${brief.current.termDays} days. The grant covers ${grant.scope} only, so a second, separate purchase is needed for DE and for days 31-60 — it does not silently extend.`;
}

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

$("export-ad").addEventListener("click", () => {
  download("everyday-weather-ad.html", buildAdDocument(manifest(), clipMedia), "text/html");
  $("export-fine").textContent = "Ad exported. It plays on its own and carries its credits.";
});

$("export-manifest").addEventListener("click", () => {
  download("everyday-weather-manifest.json", JSON.stringify(manifest(), null, 2), "application/json");
  $("export-fine").textContent = "Manifest exported. One record per asset, including the ones removed.";
});

const clipGrant = grants.clip;

// Verify the served clip really is the file the grant names, and keep it for the export.
if (clipGrant?.assetHash && window.crypto?.subtle) {
  fetch("assets/clip.mp4")
    .then((r) => r.arrayBuffer())
    .then(async (buf) => {
      const digest = await window.crypto.subtle.digest("SHA-256", buf);
      const hex = [...new Uint8Array(digest)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const el = document.getElementById("clip-hash");
      if (el) {
        el.textContent =
          hex === clipGrant.assetHash
            ? "Clip hash verified against the on-chain grant."
            : "Clip hash does NOT match the grant.";
      }
      if (hex === clipGrant.assetHash) {
        // Keep the verified bytes so the export can embed the permitted media.
        const bytes = new Uint8Array(buf);
        let binary = "";
        for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
        clipMedia = { dataUri: `data:video/mp4;base64,${btoa(binary)}`, sha256: hex };
      }
    })
    .catch((e) => {
      const el = document.getElementById("clip-hash");
      if (el) el.textContent = `Could not verify the clip in this browser: ${e.message}`;
    });
}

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
