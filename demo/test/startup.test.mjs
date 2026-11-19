// Runs the real demo entry point (app.js) against a minimal DOM, so a startup
// crash or an export without the verified clip fails here rather than in a
// browser. No jsdom: the page touches a small, known surface.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const HERE = new URL("../", import.meta.url);

function defaultAllocation() {
  return {
    offerId: 9,
    priceMicroCcd: "1000000",
    scope: "paid-social:EU:30d",
    expiry: "2026-12-17T18:17:06.939Z",
  };
}

function makeDom({ clipBytes, failFetch = false, grant = null, tx = null, purchase = null, intentGrant = null, allocation = defaultAllocation() }) {
  const elements = new Map();
  const downloads = [];
  const calls = [];

  const el = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: "",
        disabled: false,
        handlers: {},
        addEventListener(name, fn) {
          (this.handlers[name] ??= []).push(fn);
        },
        async fire(name) {
          for (const fn of this.handlers[name] ?? []) await fn();
        },
      });
    }
    return elements.get(id);
  };

  const document = {
    getElementById: el,
    createElement(tag) {
      assert.equal(tag, "a");
      return {
        href: "",
        download: "",
        click() {
          downloads.push({ name: this.download });
        },
      };
    },
  };

  const window = {
    CLEARED_CONFIG: null,
    crypto: globalThis.crypto,
    // A real URL, so a page opened from a receipt link recovers its grant the
    // same way a reload does.
    location: { search: tx ? `?tx=${tx}` : "" },
    localStorage: {
      store: new Map(),
      getItem(key) {
        return this.store.has(key) ? this.store.get(key) : null;
      },
      setItem(key, value) {
        this.store.set(key, String(value));
      },
    },
  };

  // The page talks to two endpoints besides the clip: session issuance and grant
  // recovery. Anything else is a bug in the page, not something to ignore.
  const fetch = async (url) => {
    calls.push(url);
    if (url === "assets/clip.mp4") {
      if (failFetch) throw new Error("network down");
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          clipBytes.buffer.slice(clipBytes.byteOffset, clipBytes.byteOffset + clipBytes.byteLength),
      };
    }
    if (url === "/api/session") {
      return { ok: true, status: 200, json: async () => ({ sessionId: "session-under-test" }) };
    }
    if (url === "/api/offer") {
      if (!allocation) return { ok: false, status: 409, json: async () => ({ depleted: true, error: "no unsold creator-approved offer is available right now" }) };
      return { ok: true, status: 200, json: async () => allocation };
    }
    if (url.startsWith("/api/grant?tx=")) {
      if (!grant) return { ok: false, status: 404, json: async () => ({ error: "no grant for that transaction" }) };
      return {
        ok: true,
        status: 200,
        json: async () => ({ transaction: tx, finality: "finalized", grant }),
      };
    }
    if (url.startsWith("/api/grant?offer=")) {
      if (!intentGrant) return { ok: false, status: 404, json: async () => ({ error: "no intent recorded" }) };
      return {
        ok: true,
        status: 200,
        json: async () => ({ transaction: intentGrant.transaction, finality: "finalized", grant: intentGrant.grant, recovered: true }),
      };
    }
    if (url === "/api/purchase") {
      calls.push("purchase");
      if (!purchase) throw new Error("unexpected purchase request");
      return { ok: purchase.status < 400, status: purchase.status, json: async () => purchase.body };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  return { document, window, fetch, elements, downloads, el, calls };
}

async function start({ clipBytes, failFetch, config, grant, tx, purchase, intentGrant, allocation = defaultAllocation() }) {
  const dom = makeDom({ clipBytes, failFetch, grant, tx, purchase, intentGrant, allocation });
  globalThis.window = dom.window;
  globalThis.document = dom.document;
  globalThis.fetch = dom.fetch;
  globalThis.Blob = class {
    constructor(parts) {
      this.text = parts.join("");
    }
  };
  const urls = new Map();
  globalThis.URL.createObjectURL = (blob) => {
    const id = `blob:${urls.size}`;
    urls.set(id, blob.text);
    return id;
  };
  globalThis.URL.revokeObjectURL = () => {};

  dom.window.CLEARED_CONFIG = config;

  await import(pathToFileURL(new URL("app.js", HERE).pathname).href + `?v=${Date.now()}`);

  return { dom, urls };
}

const clipBytes = readFileSync(new URL("assets/clip.mp4", HERE));
const clipHash = createHash("sha256").update(clipBytes).digest("hex");

const config = {
  network: "testnet",
  contract: "<13087,0>",
  registry: "<12802,0>",
  grants: {
    clip: {
      // Fixture only: this is the shape a grant has after THIS session recovered
      // it. The shipped config carries no grant, and a grant without
      // source: "session" is inert by design.
      source: "session",
      offerId: 9,
      buyer: "4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy",
      paidMicroCcd: 1_000_000,
      scope: "paid-social:EU:30d",
      grantedAt: "2026-11-19T15:37:06.939Z",
      expiry: "2026-12-19T15:37:06.939Z",
      assetHash: clipHash,
      transaction: "5a7a744b80085412514f5cc23eb29d116d7baa11a0fa24a410a67d85c18c6e2f",
    },
  },
};

test("the configured page starts, verifies the clip and renders the brief", async () => {
  const { dom } = await start({ clipBytes, config });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dom.el("net").textContent, "testnet · contract set", "header reflects the configured contract");
  assert.equal(dom.el("build").textContent, "contract: <13087,0>");
  assert.match(dom.el("clip-hash").textContent, /verified against the on-chain grant/);
  assert.match(dom.el("brief-decision").textContent, /needs no extension/, "an organic brief needs no extension");
  assert.equal(dom.el("buy").disabled, true, "a bought offer cannot be bought again");
  assert.equal(dom.el("buy").textContent, "Already purchased");
});

test("exporting produces an ad with the verified clip embedded", async () => {
  const { dom, urls } = await start({ clipBytes, config });
  await new Promise((r) => setTimeout(r, 20));
  // The export is a paid-social ad, so it follows the brief on screen: only the
  // brief the grant actually covers may be exported.
  setBrief(dom, { use: "paid", market: "EU", term: 30 });
  await dom.el("brief-use").fire("change");

  assert.equal(dom.el("export-ad").disabled, false, "export unlocks once media is verified and the brief is covered");
  await dom.el("export-ad").fire("click");

  const download = dom.downloads.find((d) => d.name === "everyday-weather-ad.html");
  assert.ok(download, "the ad was downloaded");
  const html = [...urls.values()].find((t) => t.includes("<!doctype html>"));
  assert.ok(html, "the downloaded document is html");
  assert.match(html, /<video[^>]+src="data:video\/mp4;base64,/);
  assert.match(html, new RegExp(clipHash));
  assert.match(html, /matches the grant/);
  assert.match(html, /Paid social · EU · 30 days/);
  assert.match(html, /Purchase transaction/);
  await dom.el("export-manifest").fire("click");
  const parsed = JSON.parse([...urls.values()].find((value) => value.includes('"cleared.manifest/1"')));
  assert.deepEqual(parsed.evaluation, {
    brief: { use: "paid", market: "EU", termDays: 30 },
    status: "covered",
    additionalSpendMicroCcd: 0,
  });
  assert.equal(parsed.deployment.contract, config.contract);
  const clip = parsed.assets.find((asset) => asset.id === "clip");
  assert.equal(clip.grant.paidMicroCcd, config.grants.clip.paidMicroCcd);
  assert.equal(clip.grant.expiry, config.grants.clip.expiry);
  assert.equal(clip.briefDecision.status, "covered");
  assert.ok(html.includes(clip.grant.transaction));
  const originalMusic = parsed.assets.find((asset) => asset.id === "music");
  assert.equal(originalMusic.state, "replaced");
  assert.equal(originalMusic.licence, null);
  assert.equal(originalMusic.briefDecision, undefined);
  assert.match(originalMusic.decision, /Removed and replaced/);
  assert.match(html, /Removed and replaced/);
});

test("the evidence download reflects a changed brief that the held grant cannot cover", async () => {
  const { dom, urls } = await start({ clipBytes, config });
  setBrief(dom, { use: "paid", market: "GB", term: 30 });
  await dom.el("brief-market").fire("change");
  assert.equal(dom.el("export-ad").disabled, true);
  await dom.el("export-manifest").fire("click");

  const manifest = JSON.parse([...urls.values()].find((value) => value.includes('"cleared.manifest/1"')));
  assert.equal(manifest.evaluation.brief.market, "GB");
  assert.equal(manifest.evaluation.status, "blocked");
  assert.equal(manifest.evaluation.additionalSpendMicroCcd, 0);
  const clip = manifest.assets.find((asset) => asset.id === "clip");
  assert.equal(clip.briefDecision.status, "unsupported");
  assert.equal(clip.grant.scope, "paid-social:EU:30d", "the archived grant remains available");
});

test("a click before the clip is verified cannot publish an unplayable ad", async () => {
  const { dom, urls } = await start({ clipBytes, config, failFetch: true });

  // The button is disabled in the markup and stays disabled while checking.
  assert.equal(dom.el("export-ad").disabled, true, "no export while the clip is unverified");
  await dom.el("export-ad").fire("click");
  assert.equal([...urls.values()].filter((t) => t.includes("<!doctype html>")).length, 0, "nothing was exported");

  await new Promise((r) => setTimeout(r, 20));
  assert.match(dom.el("clip-hash").textContent, /Could not verify the clip/);
  assert.equal(dom.el("export-ad").disabled, true, "still disabled after a failed check");
  assert.match(dom.el("export-fine").textContent, /export is disabled/i);
});

test("a mismatched clip is refused, not exported", async () => {
  const wrongHash = "0".repeat(64);
  const wrongConfig = { ...config, grants: { clip: { ...config.grants.clip, assetHash: wrongHash } } };
  const { dom, urls } = await start({ clipBytes, config: wrongConfig });
  await new Promise((r) => setTimeout(r, 20));

  assert.match(dom.el("clip-hash").textContent, /does NOT match/);
  assert.equal(dom.el("export-ad").disabled, true);
  await dom.el("export-ad").fire("click");
  assert.equal([...urls.values()].filter((t) => t.includes("<!doctype html>")).length, 0);
});

test("an expired grant cannot supply media to the export, even with a matching hash", async () => {
  const expired = {
    ...config,
    grants: {
      clip: { ...config.grants.clip, expiry: "2026-01-01T00:00:00.000Z" }, // already past
    },
  };
  const { dom, urls } = await start({ clipBytes, config: expired });
  await new Promise((r) => setTimeout(r, 20));

  assert.match(dom.el("clip-hash").textContent, /expired/, "expiry is stated at verification");
  assert.equal(dom.el("export-ad").disabled, true, "no ad export from an expired grant");
  assert.match(dom.el("export-fine").textContent, /grant has expired/i);

  await dom.el("export-ad").fire("click");
  assert.equal([...urls.values()].filter((t) => t.includes("<!doctype html>")).length, 0, "nothing exported");

  // The manifest stays available: it records the grant, expired or not.
  await dom.el("export-manifest").fire("click");
  const manifest = [...urls.values()].find((t) => t.includes("cleared.manifest/1"));
  assert.ok(manifest, "the archive manifest is still downloadable");
  assert.match(manifest, /2026-01-01T00:00:00.000Z/);
});

test("no grant means no video, so the ad export stays closed", async () => {
  const noGrant = { ...config, grants: {} };
  const { dom, urls } = await start({ clipBytes, config: noGrant });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dom.el("export-ad").disabled, true, "nothing purchased, nothing to export");
  assert.match(dom.el("export-fine").textContent, /no purchased clip/i);
  assert.match(dom.el("clip-hash").textContent, /No purchased clip on record/);

  await dom.el("export-ad").fire("click");
  assert.equal([...urls.values()].filter((t) => t.includes("<!doctype html>")).length, 0, "no ad written");

  await dom.el("export-manifest").fire("click");
  assert.ok([...urls.values()].some((t) => t.includes("cleared.manifest/1")), "manifest still available");
});

test("a grant that lapses while the page is open closes the button, not just the download", async () => {
  // A fixed clock, so a slow runner cannot let the grant expire on its own.
  const fixed = Date.parse("2026-12-01T00:00:00Z");
  const realNow = Date.now;
  const grant = { ...config.grants.clip, expiry: new Date(fixed + 60 * 60 * 1000).toISOString() };
  let dom;
  let urls;
  try {
    Date.now = () => fixed;
    ({ dom, urls } = await start({ clipBytes, config: { ...config, grants: { clip: grant } } }));
    await new Promise((r) => setTimeout(r, 20));
    setBrief(dom, { use: "paid", market: "EU", term: 30 });
    await dom.el("brief-use").fire("change");
    assert.equal(dom.el("export-ad").disabled, false, "export opens while the grant is live and the brief covered");

    // Advance past the expiry, then click. Wall-clock time is irrelevant here.
    Date.now = () => fixed + 2 * 60 * 60 * 1000;
    await dom.el("export-ad").fire("click");

    assert.equal(dom.el("export-ad").disabled, true, "the button is closed once the grant has lapsed");
    assert.match(dom.el("export-fine").textContent, /grant has expired/i);
    assert.equal(
      [...urls.values()].filter((t) => t.includes("<!doctype html>")).length,
      0,
      "nothing exported",
    );
  } finally {
    Date.now = realNow;
  }
});

function setBrief(dom, { use, market, term }) {
  dom.el("brief-use").value = use;
  dom.el("brief-market").value = market;
  dom.el("brief-term").value = String(term);
}

test("a covered brief shows zero spend and offers nothing to buy", async () => {
  const { dom } = await start({ clipBytes, config: { ...config, grants: {} } });
  await new Promise((r) => setTimeout(r, 20));
  setBrief(dom, { use: "organic", market: "EU", term: 30 });
  await dom.el("brief-use").fire("change");

  assert.match(dom.el("spend").textContent, /0\.00 test CCD/);
  assert.equal(dom.el("buy-missing").disabled, true);
  assert.equal(dom.el("buy-missing").textContent, "Nothing to buy");
});

test("a paid brief names exactly one missing permission and its price", async () => {
  const { dom } = await start({ clipBytes, config: { ...config, grants: {} } });
  await new Promise((r) => setTimeout(r, 20));
  setBrief(dom, { use: "paid", market: "EU", term: 30 });
  await dom.el("brief-use").fire("change");

  assert.match(dom.el("spend").textContent, /1\.00 test CCD/);
  assert.equal(dom.el("buy-missing").disabled, false);
  assert.match(dom.el("buy-missing").textContent, /missing permission/i);
  assert.match(dom.el("buy-missing-fine").textContent, /Hands, kettle, steam/);
});

test("an unsupported brief refuses to buy anything", async () => {
  const { dom } = await start({ clipBytes, config: { ...config, grants: {} } });
  await new Promise((r) => setTimeout(r, 20));
  setBrief(dom, { use: "paid", market: "GB", term: 30 });
  await dom.el("brief-use").fire("change");

  assert.match(dom.el("spend").textContent, /0\.00 test CCD/);
  assert.equal(dom.el("buy-missing").disabled, true);
  assert.equal(dom.el("buy-missing").textContent, "Cannot buy this brief");
  assert.match(dom.el("buy-missing-fine").textContent, /No payment/);
});

test("an unsupported brief is never described as already covered", async () => {
  const { dom } = await start({ clipBytes, config: { ...config, grants: {} } });
  await new Promise((r) => setTimeout(r, 20));
  setBrief(dom, { use: "paid", market: "GB", term: 30 });
  await dom.el("brief-use").fire("change");
  assert.match(dom.el("spend").textContent, /cannot be cleared/);
  assert.doesNotMatch(dom.el("spend").textContent, /already covered/);
});

test("a configured grant for the same scope counts as coverage, not a second buy", async () => {
  const { dom } = await start({ clipBytes, config });
  await new Promise((r) => setTimeout(r, 20));
  setBrief(dom, { use: "paid", market: "EU", term: 30 });
  await dom.el("brief-use").fire("change");
  assert.match(dom.el("spend").textContent, /0\.00 test CCD/);
  assert.equal(dom.el("buy-missing").disabled, true);
});

// --- the shipped preview, and the grant recovered through the real entry point --

test("the shipped preview starts with nothing bought", () => {
  const source = readFileSync(new URL("config.js", HERE), "utf8");
  assert.match(source, /grants:\s*\{\s*\}/, "the preview ships empty grants");
  assert.doesNotMatch(source, /5a7a744b/, "no earlier transaction is carried over");
  assert.doesNotMatch(source, /offerId/, "no earlier offer is carried over");
});

const recoveredTx = "5a7a744b80085412514f5cc23eb29d116d7baa11a0fa24a410a67d85c18c6e2f";
const recoveredGrant = {
  offerId: 8,
  buyer: "4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy",
  paid: 1_000_000,
  scope: "paid-social:EU:30d",
  assetHash: clipHash,
  grantedAtMs: Date.parse("2026-11-19T18:00:00Z"),
};

test("a grant recovered on load authorises playback only for the brief it covers", async () => {
  // Nothing is configured as bought: the only grant on the page is the one this
  // session recovers from its own finalized transaction.
  const { dom, urls } = await start({
    clipBytes,
    config: { ...config, grants: {} },
    grant: recoveredGrant,
    tx: recoveredTx,
  });
  await new Promise((r) => setTimeout(r, 30));

  assert.match(dom.el("clip-hash").textContent, /verified against the on-chain grant/);
  assert.match(dom.el("clip-status").textContent, /Extended — paid-social:EU:30d/);

  // The default brief is organic; the paid grant says nothing about it.
  assert.equal(dom.el("export-ad").disabled, true, "an organic brief is not the paid one the grant covers");

  setBrief(dom, { use: "paid", market: "EU", term: 30 });
  await dom.el("brief-use").fire("change");
  assert.equal(dom.el("export-ad").disabled, false, "the covered brief opens the export");
  assert.match(dom.el("brief-decision").textContent, /covers paid-social:EU:30d/);

  // Changing to a brief the creator and the grant do not cover closes the ad
  // again — the purchase refusal and the playable export must agree.
  setBrief(dom, { use: "paid", market: "GB", term: 30 });
  await dom.el("brief-market").fire("change");
  assert.equal(dom.el("export-ad").disabled, true, "an unsupported brief cannot export");
  assert.match(dom.el("export-fine").textContent, /does not authorise this brief/);
  assert.match(dom.el("buy-missing").textContent, /Cannot buy this brief/);

  await dom.el("export-ad").fire("click");
  assert.equal(
    [...urls.values()].filter((t) => t.includes("<!doctype html>")).length,
    0,
    "no playable ad for a brief the grant does not cover",
  );

  // A longer term is outside the grant too.
  setBrief(dom, { use: "paid", market: "EU", term: 60 });
  await dom.el("brief-term").fire("change");
  assert.equal(dom.el("export-ad").disabled, true, "days 31-60 need their own purchase");

  // Back to the covered brief and the ad returns, without a second purchase.
  setBrief(dom, { use: "paid", market: "EU", term: 30 });
  await dom.el("brief-term").fire("change");
  assert.equal(dom.el("export-ad").disabled, false, "the covered brief reopens the export");
  await dom.el("export-ad").fire("click");
  const ad = [...urls.values()].find((t) => t.includes("<!doctype html>"));
  assert.ok(ad, "the covered brief exports again");
  assert.match(ad, /data:video\/mp4;base64,/);
});

test("an unsupported brief after recovery still cannot buy or play the clip", async () => {
  const { dom, urls } = await start({
    clipBytes,
    config: { ...config, grants: {} },
    grant: recoveredGrant,
    tx: recoveredTx,
  });
  await new Promise((r) => setTimeout(r, 30));

  setBrief(dom, { use: "paid", market: "GB", term: 30 });
  await dom.el("brief-market").fire("change");

  assert.equal(dom.el("buy-missing").disabled, true);
  assert.equal(dom.el("export-ad").disabled, true);
  assert.match(dom.el("brief-decision").textContent, /separate purchase would be needed/);

  await dom.el("export-ad").fire("click");
  assert.equal([...urls.values()].filter((t) => t.includes("<!doctype html>")).length, 0);
});

test("a grant for one scope never enables export for a different brief", async () => {
  const { dom } = await start({ clipBytes, config });
  await new Promise((r) => setTimeout(r, 30));
  // Default config grant is paid-social:EU:30d; the brief is organic, then GB.
  setBrief(dom, { use: "paid", market: "GB", term: 30 });
  await dom.el("brief-market").fire("change");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(dom.el("export-ad").disabled, true, "EU/30d grant cannot authorise a GB brief");
  assert.match(dom.el("export-fine").textContent, /does not authorise this brief|no purchased clip|expired/i);
});

test("export follows the brief: EU/30d opens it, switching to 60 days closes it", async () => {
  const { dom } = await start({ clipBytes, config });
  await new Promise((r) => setTimeout(r, 30));
  setBrief(dom, { use: "paid", market: "EU", term: 30 });
  await dom.el("brief-term").fire("change");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(dom.el("export-ad").disabled, false, "the held EU/30d grant authorises this brief");

  setBrief(dom, { use: "paid", market: "EU", term: 60 });
  await dom.el("brief-term").fire("change");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(dom.el("export-ad").disabled, true, "60 days is outside the held grant");
});

test("a purchase that returns an unrecorded hash is recovered through this session's intent", async () => {
  // The service accepted the signed transaction but could not store its hash, so
  // the page gets a 202 with no transaction. It must not claim success, must not
  // poll a hash it does not have, and must recover the grant by offer.
  const { dom } = await start({
    clipBytes,
    config: { ...config, grants: {} },
    purchase: {
      status: 202,
      body: { pending: true, transaction: null, outcome: "uncertain", message: "recorded, reconciled" },
    },
    intentGrant: { transaction: "tx-intent-recovered", grant: recoveredGrant },
  });
  await new Promise((r) => setTimeout(r, 20));

  setBrief(dom, { use: "paid", market: "EU", term: 30 });
  await dom.el("brief-use").fire("change");
  assert.equal(dom.el("buy-missing").disabled, false, "the paid brief can be bought");

  await dom.el("buy-missing").fire("click");
  await new Promise((r) => setTimeout(r, 30));

  const polls = dom.calls.filter((u) => String(u).startsWith("/api/grant"));
  assert.ok(polls.length > 0, "the page polls for the outcome");
  assert.ok(
    polls.every((u) => !String(u).includes("undefined")),
    "no poll is made against a hash the service never recorded",
  );
  assert.ok(polls.some((u) => String(u).startsWith("/api/grant?offer=")), "the intent route does the recovering");

  assert.match(dom.el("clip-status").textContent, /Extended — paid-social:EU:30d/, "the recovered grant is adopted");
  assert.match(dom.el("purchase-state").textContent, /Finalized in tx-intent-recovered/);
  assert.equal(
    dom.calls.filter((u) => u === "purchase").length,
    1,
    "one purchase request, never a second signature",
  );

  // The grant the page recovered is the one that authorises the export.
  assert.equal(dom.el("export-ad").disabled, false, "the covered brief can now export");
});

test("a grant that did not come from this session authorises nothing", async () => {
  const shipped = { ...config, grants: { clip: { ...config.grants.clip, source: undefined } } };
  delete shipped.grants.clip.source;
  const { dom, urls } = await start({ clipBytes, config: shipped });
  await new Promise((r) => setTimeout(r, 40));

  // Paid EU/30d must still be a purchase, not "already covered".
  setBrief(dom, { use: "paid", market: "EU", term: 30 });
  await dom.el("brief-use").fire("change");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(dom.el("buy-missing").disabled, false, "a shipped grant cannot pre-cover the brief");
  assert.match(dom.el("spend").textContent, /1\.00 test CCD/);
  assert.equal(dom.el("export-ad").disabled, true, "and it cannot open export");

  await dom.el("export-ad").fire("click");
  assert.equal([...urls.values()].filter((t) => t.includes("<!doctype html>")).length, 0);
});

test("a depleted pool refuses to buy and says so plainly", async () => {
  const { dom } = await start({ clipBytes, config: { ...config, grants: {} }, allocation: null });
  await new Promise((r) => setTimeout(r, 40));
  setBrief(dom, { use: "paid", market: "EU", term: 30 });
  await dom.el("brief-use").fire("change");
  assert.equal(dom.el("buy-missing").disabled, true);
  assert.match(dom.el("buy-missing-fine").textContent, /no unsold creator-approved offer/i);
  assert.match(dom.el("clip-status").textContent, /no offer available/i);
});

test("a first visit asks for one session, not two", async () => {
  // Recovery and allocation both need a session; issuing two for one page load
  // would rate-count the visitor twice and let the offer be allocated under a
  // session the retained cookie does not name.
  const { dom } = await start({ clipBytes, config });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(dom.calls.filter((call) => call === "/api/session").length, 1);
});
