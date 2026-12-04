// Manual sales check (3 Dec 2026). Runs each Worker's invoice code (live copies downloaded from Cloudflare into
// <dir>/iptv-trial-<name>.js) with a fake clock, fake KV and fake Resend: no email is ever really sent. Checks that for
// every price, day or night, the buyer gets NO email, nothing is queued, and the site inbox gets exactly one
// "sale / ..." email with the buyer's name, email, plan and the payment link; and /invoice-flush never emails a buyer.
// Usage: node manual-sales-test.mjs <dir> [--pages <path to mojo4k.uk functions/api/invoice.js>]
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

const LINKS = {
  9: "https://www.copperkitepressbooks.com/l/Feathers?wanted=true", 18: "https://copperkitepress.gumroad.com/l/Flutter?wanted=true", 27: "https://www.copperkitepressbooks.com/l/Dragon?wanted=true", 29: "https://www.copperkitepressbooks.com/l/Dragon?wanted=true", 36: "https://www.copperkitepressbooks.com/l/Trailhead?wanted=true", 39: "https://www.copperkitepressbooks.com/l/Pebble?wanted=true", 45: "https://www.copperkitepressbooks.com/l/Farmyard?wanted=true", 49: "https://www.copperkitepressbooks.com/l/WhiskersandWags?wanted=true", 50: "https://www.copperkitepressbooks.com/l/WhiskersandWags?wanted=true", 69: "https://copperkitepress.gumroad.com/l/KeyChanges?wanted=true", 75: "https://www.copperkitepressbooks.com/l/Rainforest?wanted=true", 89: "https://www.copperkitepressbooks.com/l/Lab?wanted=true", 99: "https://www.copperkitepressbooks.com/l/Trivia?wanted=true", 105: "https://copperkitepress.gumroad.com/l/Parrot?wanted=true", 120: "https://www.copperkitepressbooks.com/l/Junction?wanted=true", 135: "https://www.copperkitepressbooks.com/l/Casebook?wanted=true", 140: "https://www.copperkitepressbooks.com/l/PassporttoTrivia?wanted=true", 175: "https://www.copperkitepressbooks.com/l/WordsoftheRainforest?wanted=true", 180: "https://www.copperkitepressbooks.com/l/WagsSpot?wanted=true", 225: "https://www.copperkitepressbooks.com/l/CopperKite?wanted=true",
};
const url = (k) => k;
// [months, devices, price] for the USD/EUR plans, and mojo4k.uk's GBP plans with the USD price they map to.
const PLANS = [[1,1,9],[3,1,29],[6,1,39],[12,1,49],[1,2,18],[3,2,50],[6,2,69],[12,2,89],[1,3,27],[3,3,75],[6,3,105],[12,3,135],
  [1,4,36],[3,4,99],[6,4,140],[12,4,180],[1,5,45],[3,5,120],[6,5,175],[12,5,225]];
const UK = [[1,1,7,9],[1,2,12,18],[1,3,17,27],[1,4,23,36],[1,5,27,45],[6,1,29,39],[6,2,49,69],[6,3,71,105],[6,4,90,140],[6,5,117,175],
  [12,1,39,49],[12,2,62,89],[12,3,83,135],[12,4,110,180],[12,5,138,225]];
const en = (m, d, p) => `${m} Month${m > 1 ? "s" : ""} - ${d} Device${d > 1 ? "s" : ""} — $${p}`;
const de = (m, d, p) => `${m} Monat${m > 1 ? "e" : ""} / ${d} ${d > 1 ? "Geräte" : "Gerät"} / ${p} €`;
const fr = (m, d, p) => `${d} Appareil${d > 1 ? "s" : ""} — ${m} Mois — ${p}€`;
const SITES = [
  ["maplestreamtv", "maplestreamtv.ca", en], ["maple4k", "maple4k.ca", en], ["maplehd", "maplehd.ca", en],
  ["iptvmapletv", "iptvmapletv.com", en], ["iptvmojo", "iptvmojo.com", en], ["mojo4ktv", "mojo4ktv.com", en],
  ["buyiptvnorway", "buyiptvnorway.com", en], ["flimmerkanal", "flimmerkanal.de", de], ["iptvvde", "iptvv.de", de],
  ["mojo4kde", "mojo4k.de", de], ["streamdeutschland", "streamdeutschland.de", de], ["mojo4kfr", "mojo4k.fr", fr],
  ["streambleu", "streambleu.fr", fr], ["norgesiptv", "norgesiptv.com", null],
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

async function runSite(label, domain, call, plans) {
  const before = fail;
  const pre = label === "pages" ? "/api" : "";
  const env = () => { const kv = fakeKV(); return { kv, e: { RESEND_KEY: "fake", RESEND_API_KEY: "fake", TRIALS: kv, TRIAL_KV: kv } }; };
  const order = async (e, plan, email) => {
    sent = [];
    const r = await call(new Request(`https://worker.example${pre}/invoice`, { method: "POST", headers: { Origin: `https://${domain}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Test Buyer", email, plan }) }), e);
    return { status: r.status, j: await r.json(), mails: sent.slice() };
  };
  const flush = async (e) => { sent = []; const r = await call(new Request(`https://worker.example${pre}/invoice-flush`, { method: "POST" }), e); return { status: r.status, j: await r.json(), mails: sent.slice() }; };
  const all = plans || [["12 måneder – 1 tilkobling – kr 441", null]];
  for (const [plan, usd] of all) for (const t of TIMES) {
    at(t); const { kv, e } = env(); const c = `buyer${usd ?? "nok"}_${t.slice(0, 2)}@example.com`;
    const r = await order(e, plan, c);
    const toBuyer = r.mails.filter((m) => [].concat(m.to, m.cc || [], m.bcc || []).map(String).some((x) => x.toLowerCase().includes(c)));
    check(r.status === 200 && r.j.invoice === false && !r.j.queued, `${domain} ${t} ${plan}: no invoice, nothing queued`, r.j);
    check(toBuyer.length === 0, `${domain} ${t} ${plan}: buyer gets no email`, toBuyer.map((m) => m.subject));
    const m = r.mails[0] || {};
    check(r.mails.length === 1 && String(m.subject).startsWith(`sale / ${domain} /`) && String(m.subject).includes(c), `${domain} ${t} ${plan}: exactly one "sale /" email to the site inbox`, r.mails.map((x) => [x.to, x.subject]));
    check(String(m.html).includes(c) && String(m.html).includes("Test Buyer") && (!usd || String(m.html).includes(url(LINKS[usd]))), `${domain} ${t} ${plan}: sale email has buyer name, email, plan and payment link`);
    check([...kv.m.keys()].filter((k) => k.startsWith("invoiceq:")).length === 0, `${domain} ${t}: queue stays empty`);
    inboxes.add(`${domain} → ${[].concat(m.to).join(", ")}`);
  }
  // An order left in the old night queue is never emailed to the buyer by /invoice-flush.
  { at("06:00:00"); const { kv, e } = env();
    kv.m.set("invoiceq:2026-11-19T02:00:00.000Z:x", JSON.stringify({ name: "Old", email: "queued@example.com", planText: all[0][0], at: "2026-11-19T02:00:00.000Z", tries: 0 }));
    const f = await flush(e);
    check(f.mails.every((m) => ![].concat(m.to).includes("queued@example.com")), `${domain} flush never emails a queued buyer`, f.mails.map((m) => [m.to, m.subject])); }
  return fail === before;
}

const TIMES = ["00:59:00", "02:00:00", "04:59:00", "05:00:00", "14:00:00"];
const inboxes = new Set();
const dir = process.argv[2];
const pagesAt = process.argv.indexOf("--pages");
for (const [w, domain, fmt] of SITES) {
  const file = path.join(dir, `iptv-trial-${w}.js`);
  if (!fs.existsSync(file)) { console.log(`${domain.padEnd(22)} (no script, skipped)`); continue; }
  const copy = path.join(tmp, w + ".mjs");
  fs.writeFileSync(copy, scriptOf(file));
  const mod = await import(pathToFileURL(copy).href);
  const call = (req, env) => mod.default.fetch(req, env, { waitUntil() {} });
  const plans = fmt && PLANS.map(([m, d, p]) => [fmt(m, d, p), p]);
  const ok = await runSite("worker", domain, call, plans);
  console.log(`${domain.padEnd(22)} ${ok ? "PASS" : "FAIL"}`);
}
if (pagesAt > 0) {
  const copy = path.join(tmp, "mojo4kuk.mjs");
  fs.writeFileSync(copy, fs.readFileSync(process.argv[pagesAt + 1], "utf8"));
  const mod = await import(pathToFileURL(copy).href);
  const call = async (req, env) => (await mod.onRequest({ request: req, env }));
  const plans = UK.map(([m, d, gbp, usd]) => [`${m} Month${m > 1 ? "s" : ""} · ${d} Device${d > 1 ? "s" : ""} — £${gbp}`, usd]);
  const ok = await runSite("pages", "mojo4k.uk", call, plans);
  console.log(`${"mojo4k.uk".padEnd(22)} ${ok ? "PASS" : "FAIL"}`);
}
console.log([...inboxes].join("\n"));
console.log(`${n - fail}/${n} checks passed`);
process.exit(fail ? 1 : 0);
