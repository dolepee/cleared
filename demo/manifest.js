// Manifest and ad export — pure functions, tested without a browser.

export const AD_TITLE = "Everyday Weather — paid social";

export const BRIEF = {
  previous: { markets: "EU", termDays: 30 },
  current: { markets: "EU + GB", termDays: 60 },
};

/**
 * What the licence we hold means for the brief in front of us. Expiry is part of
 * the answer: a grant that has run out authorises nothing, whatever its scope says.
 */
/** A grant authorises nothing once its expiry has passed. */
export function grantIsActive(grant, now = Date.now()) {
  if (!grant) return false;
  if (!grant.expiry) return true;
  const expiry = Date.parse(grant.expiry);
  return Number.isFinite(expiry) ? expiry > now : false;
}

/**
 * A grant scope is `paid-social:<market>:<term>d`. It authorises the asset for
 * that market and up to that term, and nothing else — not another market, not a
 * longer campaign. Anything outside it needs its own purchase.
 */
export function scopeCoversBrief(scope, brief) {
  if (!brief) return false;
  const match = /^paid-social:([A-Z]{2}):(\d+)d$/.exec(String(scope ?? ""));
  if (!match) return false;
  if (String(brief.use ?? "") !== "paid") return false;
  if (String(brief.market ?? "") !== match[1]) return false;
  const termDays = Number(brief.termDays);
  return Number.isFinite(termDays) && termDays > 0 && termDays <= Number(match[2]);
}

export function briefDecision(grant, now = Date.now(), brief = null) {
  if (!grant) return "No grant on record. The agent would request an offer before any paid use.";
  if (!grantIsActive(grant, now)) {
    return `The grant expired on ${grant.expiry}. It no longer authorises this use, so a new purchase is required before any paid use.`;
  }
  // With a live brief in front of us, that brief is the whole answer: a grant for
  // one market and term says nothing about any other.
  if (brief) {
    if (scopeCoversBrief(grant.scope, brief)) {
      return `The grant covers ${grant.scope}, which is exactly this brief, until ${grant.expiry}.`;
    }
    if (String(brief.use ?? "") === "organic") {
      return `The grant covers ${grant.scope}. This brief is organic, so it needs no extension; the grant applies to paid social only.`;
    }
    return `The grant covers ${grant.scope} only. It does not authorise ${brief.use} use in ${brief.market} for ${brief.termDays} days, so a separate purchase would be needed.`;
  }
  const covered = grant.scope === "paid-social:EU:30d";
  const changed =
    BRIEF.current.markets !== BRIEF.previous.markets ||
    BRIEF.current.termDays !== BRIEF.previous.termDays;
  if (!changed) return `Brief unchanged. Grant ${grant.scope} covers this use until ${grant.expiry}.`;
  if (!covered) return "Grant does not cover the changed brief. The agent would ask for a new offer.";
  return `Brief changed to ${BRIEF.current.markets}, ${BRIEF.current.termDays} days. The grant covers ${grant.scope} only, so a second, separate purchase is needed for GB, which is outside the EU, and for days 31-60 — it does not silently extend.`;
}

export function assetStatusLabel(asset, now) {
  switch (asset.state) {
    case "covered":
      return "Covered — no purchase needed";
    case "expired":
      return "Licence expired — extension required";
    case "unresolved":
      return "Unresolved — excluded from this cut";
    case "replaced":
      return "Unavailable — replaced with owned asset";
    default:
      return "Unknown";
  }
}

export function offerIsOpen(offer, now) {
  if (!offer) return false;
  if (!offer.active) return false;
  if (offer.purchasedBy) return false;
  return new Date(offer.expiry).getTime() > now;
}

// A manifest entry is the honest record of one asset: what it is, what happened
// to it, and — when bought — the on-chain grant that authorises it.
export function buildManifest({ campaign, creator, assets, grants, generatedAt, plan, deployment }) {
  const decisions = new Map(plan?.decisions.map((decision) => [decision.id, decision]));
  const entries = assets.map((a) => {
    const grant = grants[a.id] ?? null;
    // The planner evaluates the owned replacement for this slot. The archive
    // names the removed original, which cannot inherit the replacement's rights.
    const decision = a.state === "replaced" ? null : decisions.get(a.id);
    return {
      id: a.id,
      kind: a.kind,
      title: a.title,
      source: a.source,
      state: a.state,
      decision: decision?.reason ?? decisionText(a, grant),
      ...(decision && {
        briefDecision: {
          status: decision.status,
          offerId: decision.offerId,
          quotedMicroCcd: decision.priceMicroCcd,
        },
      }),
      licence: a.licence ?? null,
      assetHash: a.hash ?? grant?.assetHash ?? null,
      grant: grant
        ? {
            offerId: grant.offerId,
            buyer: grant.buyer,
            paidMicroCcd: grant.paidMicroCcd,
            scope: grant.scope,
            grantedAt: grant.grantedAt,
            expiry: grant.expiry ?? null,
            assetHash: grant.assetHash ?? a.hash ?? null,
            transaction: grant.transaction ?? null,
          }
        : null,
    };
  });

  return {
    schema: "cleared.manifest/1",
    campaign,
    creator,
    generatedAt: generatedAt ?? new Date().toISOString(),
    currency: "test CCD — no fiat value asserted",
    ...(plan && {
      evaluation: {
        brief: plan.brief,
        status: plan.blocked ? "blocked" : plan.purchases.length ? "needs_purchase" : "covered",
        additionalSpendMicroCcd: plan.blocked ? 0 : plan.spendMicroCcd,
      },
    }),
    ...(deployment && { deployment }),
    assets: entries,
    summary: {
      total: entries.length,
      covered: entries.filter((e) => e.state === "covered").length,
      purchased: entries.filter((e) => e.grant).length,
      replaced: entries.filter((e) => e.state === "replaced").length,
      excluded: entries.filter((e) => e.state === "unresolved").length,
    },
    limits: [
      "A registry record proves registered ownership and status at the time of purchase; it does not prove copyright.",
      "Quotes are fixed amounts of test CCD. No fiat value is implied.",
      "Grants are bound to one asset, one scope and one expiry.",
    ],
  };
}

function decisionText(asset, grant) {
  if (grant) return `Extended for ${grant.scope} until ${grant.expiry}`;
  switch (asset.state) {
    case "covered":
      return "Used under the existing licence; nothing bought.";
    case "expired":
      return "Not yet purchased — the extension is offered, not taken.";
    case "replaced":
      return "Removed and replaced with an asset the campaign owns outright.";
    case "unresolved":
      return "Removed from this cut. No licence was asserted.";
    default:
      return "Unclassified.";
  }
}

// The exported ad is one self-contained HTML file: it plays on its own and
// carries its own credits, so it cannot be separated from its evidence.
export function buildAdDocument(manifest, media = null) {
  const clip = manifest.assets.find((a) => a.id === "clip");
  const brief = manifest.evaluation?.brief;
  const credits = manifest.assets
    .map(
      (a) =>
        `<li><span class="dot ${a.state}"></span><strong>${escapeHtml(a.title)}</strong> — ${escapeHtml(
          a.decision,
        )}</li>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(manifest.campaign)} — exported ad</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; background:#0b0b0c; color:#f4f1ea; font:16px/1.5 ui-serif, Georgia, serif; }
  .stage { max-width: 720px; margin: 0 auto; padding: 48px 24px 64px; }
  h1 { font-size: 28px; line-height: 1.15; margin: 0 0 8px; letter-spacing:-0.01em; }
  .kicker { font: 12px/1.4 ui-monospace, monospace; letter-spacing: .14em; text-transform: uppercase; color:#9a9488; }
  .player { margin: 28px 0 0; }
  .player video { width:100%; border-radius:10px; background:#000; display:block; }
  .hash { font: 11px/1.4 ui-monospace, monospace; color:#8d877c; margin:8px 0 0; word-break:break-all; }
  ul { list-style:none; padding:0; margin:24px 0 0; }
  li { padding:10px 0; border-top:1px solid #242426; font-size:14px; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:8px; background:#6b665c; }
  .dot.covered { background:#7bbf7b; } .dot.expired { background:#e0b25c; }
  .dot.replaced { background:#7aa7d8; } .dot.unresolved { background:#c05c5c; }
  footer { margin-top:32px; font:12px/1.5 ui-monospace, monospace; color:#8d877c; }
  dd { margin: 0 0 8px; overflow-wrap: anywhere; }
  a { color:#f4f1ea; }
</style>
</head>
<body>
<div class="stage">
  <p class="kicker">Campaign · ${escapeHtml(manifest.campaign)}</p>
  <h1>${escapeHtml(AD_TITLE)}</h1>
  <div class="player">
    ${media?.dataUri
      ? `<video controls playsinline preload="auto" src="${escapeHtml(media.dataUri)}"></video>
    <p class="hash">media sha256 ${escapeHtml(media.sha256 ?? "unknown")}${media.sha256 && clip?.grant?.assetHash ? (media.sha256 === clip.grant.assetHash ? " — matches the grant" : " — DOES NOT match the grant") : ""}</p>`
      : `<p class="hash">No permitted media attached to this export. The clip is not licensed for this cut, so it is not included.</p>`}
  </div>
  ${brief ? `<h2>Licence evidence</h2>
  <dl>
    <dt>Evaluated brief</dt>
    <dd>${escapeHtml(brief.use === "paid" ? "Paid social" : "Organic social")} · ${escapeHtml(brief.market)} · ${escapeHtml(brief.termDays)} days</dd>
    ${manifest.deployment?.contract ? `<dt>Contract</dt><dd>${escapeHtml(manifest.deployment.network)} · ${escapeHtml(manifest.deployment.contract)}</dd>` : ""}
    ${clip?.grant?.expiry ? `<dt>Grant expiry</dt><dd>${escapeHtml(clip.grant.expiry)}</dd>` : ""}
    ${clip?.grant?.transaction ? `<dt>Purchase transaction</dt><dd>${escapeHtml(clip.grant.transaction)}</dd>` : ""}
  </dl>` : ""}
  <p class="kicker">Asset decisions</p>
  <ul>
${credits}
  </ul>
  <footer>
    Exported ${escapeHtml(manifest.generatedAt)} · manifest ${escapeHtml(manifest.schema)}<br>
    Licence record for the clip: ${clip?.grant ? "on chain, offer " + escapeHtml(String(clip.grant.offerId)) : "not purchased — this cut uses only covered and owned material"}.
  </footer>
</div>
</body>
</html>`;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
