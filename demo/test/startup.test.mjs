// Runs the real demo entry point (app.js) against a minimal DOM, so a startup
// crash or an export without the verified clip fails here rather than in a
// browser. No jsdom: the page touches a small, known surface.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const HERE = new URL("../", import.meta.url);

function makeDom({ clipBytes, failFetch = false }) {
  const elements = new Map();
  const downloads = [];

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
  };

  const fetch = async (url) => {
    assert.equal(url, "assets/clip.mp4");
    if (failFetch) throw new Error("network down");
    return {
      arrayBuffer: async () =>
        clipBytes.buffer.slice(clipBytes.byteOffset, clipBytes.byteOffset + clipBytes.byteLength),
    };
  };

  return { document, window, fetch, elements, downloads, el };
}

async function start({ clipBytes, failFetch, config }) {
  const dom = makeDom({ clipBytes, failFetch });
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
      offerId: 0,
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
  assert.match(dom.el("brief-decision").textContent, /second, separate purchase/);
  assert.equal(dom.el("buy").disabled, true, "a bought offer cannot be bought again");
  assert.equal(dom.el("buy").textContent, "Already purchased");
});

test("exporting produces an ad with the verified clip embedded", async () => {
  const { dom, urls } = await start({ clipBytes, config });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dom.el("export-ad").disabled, false, "export unlocks once media is verified");
  await dom.el("export-ad").fire("click");

  const download = dom.downloads.find((d) => d.name === "everyday-weather-ad.html");
  assert.ok(download, "the ad was downloaded");
  const html = [...urls.values()].find((t) => t.includes("<!doctype html>"));
  assert.ok(html, "the downloaded document is html");
  assert.match(html, /<video[^>]+src="data:video\/mp4;base64,/);
  assert.match(html, new RegExp(clipHash));
  assert.match(html, /matches the grant/);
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
    assert.equal(dom.el("export-ad").disabled, false, "export opens while the grant is live");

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
