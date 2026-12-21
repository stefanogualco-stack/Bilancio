// Spese – Cloudflare Worker (API + database D1). I file della pagina stanno in /public.
const RULES = [
  ["Spesa Alimentari", /conad|coop|esselunga|carrefour|lidl|eurospin|pam|md |despar|iper|supermerc|panific/i],
  ["Mangiare e Bere", /bar |caff|ristor|pizz|trattor|osteria|mcdonald|burger|gelat|sushi/i],
  ["Trasporti", /trenitalia|italo|atm|taxi|uber|autostrad|benzin|eni |q8|tamoil|ip |parcheggio|flixbus/i],
  ["Salute", /farmac|ospedal|medic|dentist|clinic/i],
  ["Bollette", /enel|iren|tim |vodafone|wind|fastweb|luce|gas /i],
  ["Casa", /leroy|ikea|brico/i],
  ["Svago", /cinema|netflix|spotify|teatro|museo|steam/i],
  ["Viaggi", /booking|airbnb|ryanair|easyjet|hotel/i],
  ["Acquisti", /amazon|zara|decathlon|h&m|mediaworld|unieuro|apple/i],
];
const guess = (m) => (RULES.find(([, r]) => r.test(m || "")) || ["Altro"])[0];

function parseAmount(v) {
  if (typeof v === "number") return Math.abs(v);
  let s = String(v ?? "").replace(/[^\d,.\-]/g, "");
  if (s.includes(",") && s.includes("."))
    s = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else if (s.includes(",")) s = s.replace(",", ".");
  return Math.abs(parseFloat(s));
}
// Memoria degli esercenti: riusa la categoria che hai già assegnato allo stesso esercente.
const mkey = (m) => String(m || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z\s]/g, " ").replace(/\b(srl|spa|sas|snc|italia|italy|pos|pagamento|acquisto)\b/g, " ").replace(/\s+/g, " ").trim();
async function learn(db, merchant) {
  const k = mkey(merchant);
  if (k.length < 3) return null;
  const { results } = await db.prepare("SELECT merchant,category FROM expenses WHERE type='out' AND category IS NOT NULL AND category!='' AND category!='Altro' ORDER BY date DESC LIMIT 3000").all();
  const rows = results.map((r) => [mkey(r.merchant), r.category]);
  return (rows.find(([x]) => x === k) || rows.find(([x]) => x.length >= 5 && k.length >= 5 && (x.includes(k) || k.includes(x))) || [])[1] || null;
}
const J = (d, status = 200) =>
  new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const rid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const pick = (b, ...ks) => { for (const x of Object.keys(b)) if (ks.includes(x.toLowerCase())) return b[x]; };

function norm(b, id) {
  const amount = parseAmount(pick(b, "amount", "importo"));
  if (!amount || isNaN(amount)) return null;
  const merchant = String(pick(b, "merchant", "name", "esercente", "commerciante") || "").trim().slice(0, 120) || "Senza nome";
  const t = String(pick(b, "type", "tipo") || "").toLowerCase();
  const dv = pick(b, "date", "data"), dt = dv ? new Date(dv) : new Date();
  return {
    id: id && /^[\w-]{1,80}$/.test(id) ? id : rid(),
    amount, merchant,
    type: /^(in|entrat)/.test(t) ? "in" : "out",
    category: String(pick(b, "category", "categoria") || guess(merchant)).slice(0, 60),
    card: String(pick(b, "card", "carta") || "").slice(0, 60),
    note: String(pick(b, "note", "nota") || "").slice(0, 200),
    fixed: [true, 1, "true", "1", "si", "sì"].includes(pick(b, "fixed", "fissa")),
    date: isNaN(dt) ? new Date().toISOString() : dt.toISOString(),
  };
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS expenses (id TEXT PRIMARY KEY, date TEXT NOT NULL, amount REAL NOT NULL, merchant TEXT, type TEXT, category TEXT, card TEXT, note TEXT, fixed INTEGER DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(date)",
  "CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT)",
  "CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, method TEXT, path TEXT, ctype TEXT, ua TEXT, body TEXT, status INTEGER, res TEXT)",
];
let ready;
const init = (db) => (ready ??= db.batch(SCHEMA.map((s) => db.prepare(s))).catch((e) => { ready = undefined; throw e; }));

const ins = (db, e) =>
  db.prepare("INSERT OR REPLACE INTO expenses (id,date,amount,merchant,type,category,card,note,fixed) VALUES (?,?,?,?,?,?,?,?,?)")
    .bind(e.id, e.date, e.amount, e.merchant, e.type, e.category, e.card, e.note, e.fixed ? 1 : 0);
const out = (r) => ({ id: r.id, amount: r.amount, merchant: r.merchant, type: r.type, category: r.category, card: r.card, note: r.note, fixed: !!r.fixed, date: r.date });

async function log(db, req, text, status, res) {
  await db.batch([
    db.prepare("INSERT INTO log (at,method,path,ctype,ua,body,status,res) VALUES (?,?,?,?,?,?,?,?)")
      .bind(new Date().toISOString(), req.method, new URL(req.url).pathname, req.headers.get("content-type") || "", req.headers.get("user-agent") || "", text.slice(0, 500), status, res.slice(0, 200)),
    db.prepare("DELETE FROM log WHERE id NOT IN (SELECT id FROM log ORDER BY id DESC LIMIT 30)"),
  ]);
}

async function route(req, db, url) {
  const [, , res, id] = url.pathname.split("/"), m = req.method;

  if (res === "config") {
    if (m === "PUT") {
      const b = await req.json().catch(() => null);
      if (!b || typeof b !== "object") return J({ error: "Dati non validi" }, 400);
      await db.prepare("INSERT INTO config (k,v) VALUES ('cfg',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify(b)).run();
    }
    const r = await db.prepare("SELECT v FROM config WHERE k='cfg'").first();
    return J(r ? JSON.parse(r.v) : { budgets: {} });
  }
  if (res === "log") {
    const { results } = await db.prepare("SELECT at,method,path,ctype,ua,body,status,res FROM log ORDER BY id DESC LIMIT 30").all();
    return J(results);
  }
  if (res === "import" && m === "POST") {
    const { items } = await req.json().catch(() => ({}));
    if (!Array.isArray(items)) return J({ error: "Dati non validi" }, 400);
    const ok = items.slice(0, 45).map((b) => norm(b, b.id)).filter(Boolean);
    if (ok.length) await db.batch(ok.map((e) => ins(db, e)));
    return J({ saved: ok.length });
  }
  if (res !== "expenses") return J({ error: "Percorso non trovato" }, 404);

  if (m === "GET") {
    const { results } = await db.prepare("SELECT * FROM expenses ORDER BY date DESC").all();
    return J(results.map(out));
  }
  if (m === "POST" && !id) {
    const text = await req.text();
    let b;
    try { b = JSON.parse(text); } catch { b = Object.fromEntries(new URLSearchParams(text)); }
    if (!b || typeof b !== "object") b = {};
    const e = norm(b);
    if (e && !pick(b, "category", "categoria")) {
      const l = await learn(db, e.merchant).catch(() => null);
      if (l) e.category = l;
    }
    let status = 201, body;
    if (!e) { status = 400; body = { error: "Importo mancante o non valido" }; }
    else { await ins(db, e).run(); body = e; }
    await log(db, req, text, status, JSON.stringify(body));
    return J(body, status);
  }
  if (!id) return J({ error: "id mancante" }, 400);
  if (m === "PATCH") {
    const cur = await db.prepare("SELECT * FROM expenses WHERE id=?").bind(id).first();
    if (!cur) return J({ error: "Non trovata" }, 404);
    const b = (await req.json().catch(() => ({}))) || {}, o = out(cur);
    for (const k of ["category", "merchant", "card", "note"]) if (b[k] !== undefined) o[k] = String(b[k]);
    if (b.type) o.type = b.type === "in" ? "in" : "out";
    if (b.fixed !== undefined) o.fixed = !!b.fixed;
    if (b.amount) { const a = parseAmount(b.amount); if (a) o.amount = a; }
    if (b.date) { const d = new Date(b.date); if (!isNaN(d)) o.date = d.toISOString(); }
    await ins(db, o).run();
    return J(o);
  }
  if (m === "DELETE") { await db.prepare("DELETE FROM expenses WHERE id=?").bind(id).run(); return J({ ok: true }); }
  return J({ error: "Metodo non supportato" }, 405);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS ? env.ASSETS.fetch(req) : new Response("Non trovato", { status: 404 });
    if (!env.DB) return J({ error: "Database D1 non collegato: serve un binding chiamato DB" }, 500);
    try { await init(env.DB); return await route(req, env.DB, url); }
    catch (e) { return J({ error: "Errore interno: " + e.message }, 500); }
  },
};
