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

test("a failed media fetch keeps the export honest rather than silent", async () => {
  const { dom, urls } = await start({ clipBytes, config, failFetch: true });
  await new Promise((r) => setTimeout(r, 20));

  assert.match(dom.el("clip-hash").textContent, /Could not verify the clip/);
  assert.equal(dom.el("export-ad").disabled, false, "export still works, it just has no media");

  await dom.el("export-ad").fire("click");
  const html = [...urls.values()].find((t) => t.includes("<!doctype html>"));
  assert.ok(html, "the ad is still produced");
  assert.equal(/<video/.test(html), false, "no unverified media is embedded");
  assert.match(html, /No permitted media attached/);
});
