import test from "node:test";
import assert from "node:assert/strict";
import { buildManifest, buildAdDocument, escapeHtml, offerIsOpen, briefDecision, grantIsActive } from "../manifest.js";

const assets = [
  { id: "photo", kind: "photograph", title: "Kitchen window", source: "Creator", state: "covered" },
  { id: "clip", kind: "video", title: "Hands, kettle", source: "Creator", state: "expired" },
  { id: "music", kind: "audio", title: "Bed", source: "Unknown", state: "replaced" },
  { id: "stock", kind: "still", title: "Rain", source: "Library", state: "unresolved" },
];

test("summary counts each decision exactly once", () => {
  const m = buildManifest({ campaign: "Everyday Weather", creator: "R. Adeyemi", assets, grants: {} });
  assert.equal(m.summary.total, 4);
  assert.equal(m.summary.covered, 1);
  assert.equal(m.summary.replaced, 1);
  assert.equal(m.summary.excluded, 1);
  assert.equal(m.summary.purchased, 0);
});

test("a purchased asset carries the grant, not a promise", () => {
  const grants = {
    clip: {
      offerId: 0,
      buyer: "4a1...",
      paidMicroCcd: 5_000_000,
      scope: "paid-social:EU:30d",
      grantedAt: "2026-11-19T15:00:00Z",
      expiry: "2026-12-19T15:00:00Z",
      transaction: "abc123",
    },
  };
  const m = buildManifest({ campaign: "Everyday Weather", creator: "R. Adeyemi", assets, grants });
  const clip = m.assets.find((a) => a.id === "clip");
  assert.equal(m.summary.purchased, 1);
  assert.equal(clip.grant.offerId, 0);
  assert.equal(clip.grant.paidMicroCcd, 5_000_000);
  assert.match(clip.decision, /Extended for paid-social:EU:30d/);
});

test("an unpurchased expired asset says so rather than implying cover", () => {
  const m = buildManifest({ campaign: "c", creator: "x", assets, grants: {} });
  const clip = m.assets.find((a) => a.id === "clip");
  assert.equal(clip.grant, null);
  assert.match(clip.decision, /Not yet purchased/);
});

test("the exported ad is self-contained and credits every asset", () => {
  const m = buildManifest({ campaign: "Everyday Weather", creator: "x", assets, grants: {} });
  const html = buildAdDocument(m);
  assert.match(html, /^<!doctype html>/i);
  assert.doesNotMatch(html, /<script/i, "no external behaviour in the exported ad");
  for (const a of assets) assert.ok(html.includes(a.title), `credits ${a.title}`);
  assert.match(html, /not purchased/);
});

test("html in a title cannot break the export", () => {
  const m = buildManifest({
    campaign: "<script>alert(1)</script>",
    creator: "x",
    assets: [{ id: "photo", kind: "photograph", title: "<b>x</b>", source: "s", state: "covered" }],
    grants: {},
  });
  const html = buildAdDocument(m);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(escapeHtml("<b>"), /&lt;b&gt;/);
});

test("an offer stops being open when bought, revoked or expired", () => {
  const now = Date.parse("2026-11-19T15:00:00Z");
  const base = { active: true, purchasedBy: null, expiry: "2026-12-19T00:00:00Z" };
  assert.equal(offerIsOpen(base, now), true);
  assert.equal(offerIsOpen({ ...base, purchasedBy: "buyer" }, now), false);
  assert.equal(offerIsOpen({ ...base, active: false }, now), false);
  assert.equal(offerIsOpen({ ...base, expiry: "2026-11-01T00:00:00Z" }, now), false);
});

test("the exported grant keeps the hash that binds the licence to the file", () => {
  const hash = "a6f5294e3b41d19791f9fb307ddbaa7747b1911c70e714fbaf44be441a56d943";
  const m = buildManifest({
    campaign: { name: "x" },
    creator: "c",
    assets: [{ id: "clip", kind: "video", title: "t", source: "s", state: "covered", hash }],
    grants: { clip: { offerId: 0, buyer: "b", paidMicroCcd: 1_000_000, scope: "s", grantedAt: "g", transaction: "t", assetHash: hash } },
    generatedAt: "now",
  });
  assert.equal(m.assets[0].grant.assetHash, hash);
  assert.equal(m.assets[0].assetHash, hash);
});

test("the exported ad embeds permitted media and says when it matches the grant", () => {
  const hash = "a6f5294e3b41d19791f9fb307ddbaa7747b1911c70e714fbaf44be441a56d943";
  const m = buildManifest({
    campaign: { name: "x" },
    creator: "c",
    assets: [{ id: "clip", kind: "video", title: "t", source: "s", state: "covered", hash }],
    grants: { clip: { offerId: 0, buyer: "b", paidMicroCcd: 1_000_000, scope: "s", grantedAt: "g", transaction: "t", assetHash: hash } },
    generatedAt: "now",
  });
  const html = buildAdDocument(m, { dataUri: "data:video/mp4;base64,AAA", sha256: hash });
  assert.match(html, /<video[^>]+src="data:video\/mp4;base64,AAA"/);
  assert.match(html, /matches the grant/);

  const without = buildAdDocument(m, null);
  assert.equal(/<video/.test(without), false, "no media, no video element");
});

test("an expired grant is not presented as authorisation", () => {
  const grant = { offerId: 0, scope: "paid-social:EU:30d", expiry: "2026-12-19T15:37:06.939Z" };
  const before = Date.parse("2026-12-01T00:00:00Z");
  const after = Date.parse("2027-01-01T00:00:00Z");
  assert.match(briefDecision(grant, before), /second, separate purchase/);
  const expired = briefDecision(grant, after);
  assert.match(expired, /expired/);
  assert.equal(/covers/.test(expired), false, "an expired grant is never described as covering anything");
});

test("no grant means no paid use at all", () => {
  assert.match(briefDecision(null), /No grant on record/);
});

test("the changed-brief example uses a market outside the grant's EU scope", () => {
  const grant = { offerId: 0, scope: "paid-social:EU:30d", expiry: "2026-12-19T00:00:00Z" };
  const text = briefDecision(grant, Date.parse("2026-12-01T00:00:00Z"));
  assert.match(text, /GB/, "the added market is GB, which is outside the EU");
  assert.equal(/\bDE\b/.test(text), false, "Germany is inside the EU, so it cannot be the extension example");
});

test("grantIsActive treats a missing expiry as active and a past one as dead", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  assert.equal(grantIsActive({ scope: "s" }, now), true);
  assert.equal(grantIsActive({ scope: "s", expiry: "2027-01-01T00:00:00Z" }, now), true);
  assert.equal(grantIsActive({ scope: "s", expiry: "2026-11-01T00:00:00Z" }, now), false);
  assert.equal(grantIsActive(null, now), false);
  assert.equal(grantIsActive({ scope: "s", expiry: "not a date" }, now), false, "unparseable expiry fails closed");
});
