// Runs each Worker's invoice code (live copies downloaded from Cloudflare into <dir>/iptv-trial-<name>.js, or a repo
// worker.js) with a fake clock, a fake KV and a fake Resend: no email is ever sent. Checks that:
//  - at any hour a paid order emails the client the invoice and the site inbox gets a copy;
//  - /invoice-flush sends invoices left in the old queue at any hour, exactly once;
//  - a new order also drains any remaining queued invoices;
//  - all sites use the same card and crypto link tables, including the GBP and NOK sites.
// Usage: node night-queue-test.mjs <dir> [--pages <path to mojo4k.uk functions/api/invoice.js>]
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

// Read the configured links so a payment-provider change does not invalidate the scheduling test.
function paymentLinks(src, table) {
  const block = src.match(new RegExp(`^const ${table} = \\{([\\s\\S]*?)^\\};`, "m"));
  if (!block) throw new Error(`Missing invoice link table ${table}`);
  return Object.fromEntries([...block[1].matchAll(/^\s*(\d+): "(https?:\/\/[^"]+)",?$/gm)]
    .map(([, price, link]) => [price, link]));
}
// [months, devices, price] for the shared plans, and mojo4k.uk's GBP plans with their shared amount.
const PLANS = [[1,1,9],[3,1,29],[6,1,39],[12,1,49],[1,2,18],[3,2,50],[6,2,69],[12,2,89],[1,3,27],[3,3,75],[6,3,105],[12,3,135],
  [1,4,36],[3,4,99],[6,4,140],[12,4,180],[1,5,45],[3,5,120],[6,5,175],[12,5,225]];
const UK = [[1,1,7,9],[1,2,12,18],[1,3,17,27],[1,4,23,36],[1,5,27,45],[6,1,29,39],[6,2,49,69],[6,3,71,105],[6,4,90,140],[6,5,117,175],
  [12,1,39,49],[12,2,62,89],[12,3,83,135],[12,4,110,180],[12,5,138,225]];
const en = (m, d, p) => `${m} Month${m > 1 ? "s" : ""} - ${d} Device${d > 1 ? "s" : ""} — $${p}`;
const de = (m, d, p) => `${m} Monat${m > 1 ? "e" : ""} / ${d} ${d > 1 ? "Geräte" : "Gerät"} / ${p} €`;
const fr = (m, d, p) => `${d} Appareil${d > 1 ? "s" : ""} — ${m} Mois — ${p}€`;
const no = (m, d, p) => `${m} måned${m > 1 ? "er" : ""} – ${d} tilkobling${d > 1 ? "er" : ""} – kr ${p * 9}`;
const SITES = [
  ["maplestreamtv", "maplestreamtv.ca", en], ["maple4k", "maple4k.ca", en], ["maplehd", "maplehd.ca", en],
  ["iptvmapletv", "iptvmapletv.com", en], ["iptvmojo", "iptvmojo.com", en], ["mojo4ktv", "mojo4ktv.com", en],
  ["buyiptvnorway", "buyiptvnorway.com", en], ["flimmerkanal", "flimmerkanal.de", de], ["iptvvde", "iptvv.de", de],
  ["mojo4kde", "mojo4k.de", de], ["streamdeutschland", "streamdeutschland.de", de], ["mojo4kfr", "mojo4k.fr", fr],
  ["streambleu", "streambleu.fr", fr], ["norgesiptv", "norgesiptv.com", no],
];

const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
  constructor(...a) { super(...(a.length ? a : [fakeNow])); }
  static now() { return fakeNow; }
}
globalThis.Date = FakeDate;
let sent = [];
globalThis.fetch = async (u, init) => {
  if (String(u).startsWith("https://api.resend.com/")) { sent.push(JSON.parse(init.body)); return new Response('{"id":"fake"}', { status: 200 }); }
  throw new Error("unexpected fetch " + u);
};
const fakeKV = () => {
  const m = new Map();
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); },
    list: async ({ prefix = "" } = {}) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }) };
};
const at = (t) => { fakeNow = RealDate.parse(`2026-11-19T${t}Z`); };

function scriptOf(file) {
  let src = fs.readFileSync(file, "utf8");
  if (src.startsWith("--")) { // Cloudflare's multipart download: keep only the script part
    const boundary = src.slice(0, src.search(/\r?\n/));
    const part = src.split(boundary)[1];
    src = part.slice(part.search(/\r?\n\r?\n/)).replace(/^\r?\n\r?\n/, "").replace(/\r?\n$/, "");
  }
  return src;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nq-"));
let fail = 0, n = 0;
const check = (ok, label, extra) => { n++; if (!ok) { fail++; console.log("  FAIL", label, extra ?? ""); } return ok; };

function checkButtons(html, domain, amount, links, cards) {
  const hrefs = [...html.matchAll(/<a href="([^"]+)"[^>]*>[^<]* &nbsp;&rarr;<\/a>/g)].map(([, href]) => href);
  const [paypal, ...otherButtons] = hrefs;
  const paypalPrefix = `https://${domain}/paypal?amountUsd=${amount}&amp;`;
  const crypto = links[amount];
  const card = cards[amount];
  if (!paypal?.startsWith(paypalPrefix) || !crypto) return false;
  const expected = (card ? [card, crypto] : [crypto]).map((url) => url.replaceAll("&", "&amp;"));
  return otherButtons.length === expected.length &&
    expected.every((href, index) => otherButtons[index] === href);
}

async function runSite(label, domain, call, plans, links, cards) {
  const before = fail;
  const env = () => { const kv = fakeKV(); return { kv, e: { RESEND_KEY: "fake", RESEND_API_KEY: "fake", TRIALS: kv, TRIAL_KV: kv } }; };
  const order = async (e, plan, email) => {
    sent = [];
    const r = await call(new Request(`https://worker.example${label === "pages" ? "/api" : ""}/invoice`, { method: "POST", headers: { Origin: `https://${domain}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Test Client", email, plan }) }), e);
    return { status: r.status, j: await r.json(), mails: sent.slice() };
  };
  const flush = async (e) => { sent = []; const r = await call(new Request(`https://worker.example${label === "pages" ? "/api" : ""}/invoice-flush`, { method: "POST" }), e); return { status: r.status, j: await r.json(), mails: sent.slice() }; };

  if (domain === "norgesiptv.com") {
    at("02:30:00");
    for (const plan of ["1 måned – 6 tilkoblinger – kr 486", "12 måneder – 1 tilkobling – $441"]) {
      const { e } = env();
      const r = await order(e, plan, "unsupported@example.com");
      check(r.status === 200 && r.j.invoice === false && r.mails.length === 1 &&
        r.mails[0].subject.startsWith("invoice NOT sent / norgesiptv.com"), `${domain} manual fallback for ${plan}`);
    }
  }
  // Every price at the old boundaries, during the former hold, and during the day.
  for (const [plan, usd] of plans) for (const t of ["00:59:00", "01:00:00", "02:30:00", "04:59:00", "05:00:00", "14:00:00"]) {
    at(t); const { e, kv } = env(); const c = `order${usd}@example.com`;
    const r = await order(e, plan, c);
    const toC = r.mails.filter((m) => [].concat(m.to).includes(c));
    check(r.status === 200 && r.j.invoice === true && toC.length === 1 && checkButtons(toC[0].html, domain, usd, links, cards),
      `${domain} ${t} ${plan} → configured payment buttons for the correct price`, r.mails.map((m) => m.subject));
    check(![...kv.m.keys()].some((key) => key.startsWith("invoiceq:")), `${domain} ${t} leaves no queued invoice`);
    check(r.mails.length === 2 && r.mails.some((m) => m.subject.startsWith(`invoice / ${domain} / $${usd} /`)), `${domain} ${t} ${plan} admin copy`, r.mails.map((m) => m.subject));
  }
  const { kv, e } = env();
  const seedQueued = async (email, planText) => {
    const timestamp = new Date().toISOString();
    await kv.put(`invoiceq:${domain}:${timestamp}:${email}`, JSON.stringify({
      name: "Queued Client", email, planText, at: timestamp, tries: 0,
    }));
  };
  at("02:30:00");
  const [plan, price] = plans[0];
  await seedQueued("queued@example.com", plan);
  const result = await flush(e);
  const queued = result.mails.filter((mail) => [].concat(mail.to).includes("queued@example.com"));
  check(result.status === 200 && result.j.sent === 1 && queued.length === 1 && checkButtons(queued[0].html, domain, price, links, cards),
    `${domain} sends previously queued invoices at 02:30`, result.j);
  check((await flush(e)).mails.length === 0, `${domain} second flush sends nothing`);

  await seedQueued("waiting@example.com", plan);
  const r = await order(e, plans[1][0], "new@example.com");
  check(r.j.invoice === true && ["waiting@example.com", "new@example.com"].every((email) =>
    r.mails.filter((mail) => [].concat(mail.to).includes(email)).length === 1),
    `${domain} new order at 02:30 also drains previously queued invoices`, r.j);
  return fail === before;
}

const dir = process.argv[2];
const pagesAt = process.argv.indexOf("--pages");
const reference = path.join(dir, "iptv-trial-maplestreamtv.js");
const shared = fs.existsSync(reference) ? scriptOf(reference) : null;
function siteLinkTables(src, domain) {
  return ["LINKS", "CARD_LINKS"].map((table) => {
    const links = paymentLinks(src, table);
    if (shared) {
      const standard = paymentLinks(shared, table);
      check(JSON.stringify(links) === JSON.stringify(standard), `${domain} ${table} matches MapleStreamTV`);
    }
    return links;
  });
}
for (const [w, domain, fmt] of SITES) {
  const file = path.join(dir, `iptv-trial-${w}.js`);
  if (!fs.existsSync(file)) { console.log(`${domain.padEnd(22)} (no script, skipped)`); continue; }
  const copy = path.join(tmp, w + ".mjs");
  const src = scriptOf(file);
  fs.writeFileSync(copy, src);
  const mod = await import(pathToFileURL(copy).href);
  const call = (req, env) => mod.default.fetch(req, env, { waitUntil() {} });
  const plans = PLANS.map(([m, d, p]) => [fmt(m, d, p), p]);
  const [links, cards] = siteLinkTables(src, domain);
  const ok = await runSite("worker", domain, call, plans, links, cards);
  console.log(`${domain.padEnd(22)} ${ok ? "PASS" : "FAIL"}`);
}
if (pagesAt > 0) {
  const src = fs.readFileSync(process.argv[pagesAt + 1], "utf8");
  const copy = path.join(tmp, "mojo4kuk.mjs");
  fs.writeFileSync(copy, src);
  const mod = await import(pathToFileURL(copy).href);
  const call = async (req, env) => (await mod.onRequest({ request: req, env }));
  const plans = UK.map(([m, d, gbp, usd]) => [`${m} Month${m > 1 ? "s" : ""} · ${d} Device${d > 1 ? "s" : ""} — £${gbp}`, usd]);
  const [links, cards] = siteLinkTables(src, "mojo4k.uk");
  const ok = await runSite("pages", "mojo4k.uk", call, plans, links, cards);
  console.log(`${"mojo4k.uk".padEnd(22)} ${ok ? "PASS" : "FAIL"}`);
}
console.log(`${n - fail}/${n} checks passed`);
process.exit(fail ? 1 : 0);
