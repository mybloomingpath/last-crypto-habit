const START = Date.UTC(2026, 11, 15), N = 40; // game start (UTC), number of habits
const dayNow = () => Math.max(1, Math.floor((Date.now() - START) / 864e5) + 1);
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const tie = (d, i) => ((d * 2654435761 + i * 40503) % 1000) / 1000 * 0.9;

// ---------- moderation for "why I voted" reasons ----------
const BLOCK_EXTRA = []; // add your own banned words here, e.g. ["badword1","badword2"]
const LEET = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s" };
const AI_BLOCK = new Set(["S1", "S3", "S4", "S5", "S9", "S10", "S11", "S12"]); // violence, sex crimes, child safety, defamation, weapons, hate, self-harm, sexual
function cleanReason(t) {
  return String(t || "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
}
function badContact(t) {
  const s = t.toLowerCase();
  return /(https?:|www\.|t\.me|discord\.gg|bit\.ly)/.test(s)
    || /[a-z0-9-]+\s*(\.|\(dot\)|\bdot\b)\s*(com|io|xyz|net|org|app|me|gg|sh|fun|finance|site|link|co|ru|ua|info|ly|eth|sol|cc|tk|top|club|online)\b/.test(s)
    || /@[a-z0-9_]{3,}/.test(s) || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(s)
    || /\b0x[a-f0-9]{8,}/.test(s) || /[a-z0-9]{30,}/i.test(t)
    || /\+?\d[\d\s().-]{8,}\d/.test(s)
    || /\b(dm me|pm me|whatsapp|telegram|join my|giveaway|double your|send me|guaranteed|claim your)\b/.test(s);
}
function badWords(t) {
  const s = t.toLowerCase().replace(/[01345 7@$]/g, c => LEET[c] || c);
  const flat = s.replace(/[^a-z]/g, "");
  if (/(killyourself|killurself|hangyourself|hopeyoudie|goanddie|kysnow|killyou\b|rapeyou|bombyou|shootyou|killthem|killall)/.test(flat)) return true;
  if (/\b(kys|gtfo and die)\b/.test(s)) return true;
  return BLOCK_EXTRA.some(w => flat.includes(w.toLowerCase()));
}
async function aiUnsafe(env, text) {
  if (!env.AI) return false;
  try {
    const r = await env.AI.run("@cf/meta/llama-guard-3-8b", { messages: [{ role: "user", content: text }], max_tokens: 24 });
    const x = r && r.response;
    if (typeof x === "string") {
      if (!/^\s*unsafe/i.test(x)) return false;
      const cats = x.match(/S\d+/g);
      return !cats || cats.some(c => AI_BLOCK.has(c));
    }
    if (x && typeof x === "object") {
      if (x.safe !== false) return false;
      return !x.categories || !x.categories.length || x.categories.some(c => AI_BLOCK.has(c));
    }
  } catch (e) { /* AI unavailable or free quota used: fail open, local filter + reports still protect */ }
  return false;
}

async function results(db) {
  const r = await db.prepare("SELECT day,gone,top,total FROM results ORDER BY day").all();
  return r.results.map(x => ({ day: x.day, out: x.gone, top: JSON.parse(x.top), total: x.total }));
}

// Lazy daily reveal: first request after 00:00 UTC closes every finished day. No cron needed.
async function resolve(db, today) {
  const rows = await results(db);
  const last = rows.length ? rows[rows.length - 1].day : 0;
  const dead = new Set(rows.map(r => r.out));
  for (let d = last + 1; d < today && dead.size < N - 1; d++) {
    const vs = (await db.prepare("SELECT v,COUNT(*) AS n FROM votes WHERE day=? GROUP BY v").bind(d).all()).results;
    const cnt = {}; let total = 0;
    for (const x of vs) { cnt[x.v] = x.n; total += x.n; }
    const sc = [...Array(N).keys()].filter(i => !dead.has(i))
      .map(i => ({ i, n: cnt[i] || 0, s: (cnt[i] || 0) + tie(d, i) })).sort((a, b) => b.s - a.s);
    await db.prepare("INSERT OR IGNORE INTO results(day,gone,top,total) VALUES(?,?,?,?)")
      .bind(d, sc[0].i, JSON.stringify(sc.slice(0, 5).map(x => ({ i: x.i, n: x.n }))), total).run();
    const row = await db.prepare("SELECT gone FROM results WHERE day=?").bind(d).first();
    dead.add(row.gone);
  }
}

async function state(request, db) {
  const today = dayNow();
  const uid = (new URL(request.url).searchParams.get("uid") || "").slice(0, 64);
  await resolve(db, today);
  const picks = {};
  if (uid) for (const p of (await db.prepare("SELECT day,v,g FROM votes WHERE uid=?").bind(uid).all()).results) picks[p.day] = { v: p.v, g: p.g };
  const vt = await db.prepare("SELECT COUNT(*) AS n FROM votes WHERE day=?").bind(today).first();
  const rs = await results(db);
  const L = rs[rs.length - 1];
  let reasons = [];
  if (L) reasons = (await db.prepare("SELECT id,text FROM reasons WHERE day=? AND v=? AND hidden=0 ORDER BY RANDOM() LIMIT 6").bind(L.day, L.out).all()).results;
  return json({ day: today, results: rs, picks, votesToday: vt.n, reasons });
}

async function vote(request, db, env) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), v = b.v, g = (b.g === undefined || b.g === null) ? -1 : b.g; // g = -1 means "prediction not signed yet"
  if (uid.length < 8 || uid.length > 64 || !Number.isInteger(v) || !Number.isInteger(g) || v < 0 || g < -1 || v >= N || g >= N) return json({ error: "Bad vote" }, 400);
  const why = cleanReason(b.why);
  if (why) {
    if (why.length < 3) return json({ error: "Reason is too short. Write at least 3 characters or leave it blank." }, 400);
    if (badContact(why)) return json({ error: "No links, @handles, contacts or wallet addresses in reasons. Edit it or leave it blank." }, 400);
    if (badWords(why) || await aiUnsafe(env, why)) return json({ error: "That reason breaks the rules (insults, hate or threats). Edit it or leave it blank." }, 400);
  }
  const today = dayNow();
  await resolve(db, today);
  const dead = new Set((await results(db)).map(r => r.out));
  if (dead.size >= N - 1) return json({ error: "Game over" }, 400);
  if (dead.has(v) || dead.has(g)) return json({ error: "That habit is already dead" }, 400);
  // anti-spam: max 3 votes per network per day (IP is hashed, never stored raw)
  const ip = request.headers.get("CF-Connecting-IP") || "x";
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + ":" + today + ":lch"));
  const h = [...new Uint8Array(buf)].slice(0, 8).map(x => x.toString(16).padStart(2, "0")).join("");
  const c = await db.prepare("SELECT COUNT(*) AS n FROM votes WHERE day=? AND ip=?").bind(today, h).first();
  if (c.n >= 3) return json({ error: "Too many votes from this network today" }, 429);
  const r = await db.prepare("INSERT OR IGNORE INTO votes(day,uid,v,g,ip) VALUES(?,?,?,?,?)").bind(today, uid, v, g, h).run();
  if (!r.meta.changes) return json({ error: "You already voted today" }, 409);
  if (why) await db.prepare("INSERT OR IGNORE INTO reasons(day,uid,v,text,created) VALUES(?,?,?,?,?)").bind(today, uid, v, why, Date.now()).run();
  return json({ ok: true });
}

// Tx 2/2: lock the prediction for a vote that was already signed today.
async function predict(request, db) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), g = b.g;
  if (uid.length < 8 || uid.length > 64 || !Number.isInteger(g) || g < 0 || g >= N) return json({ error: "Bad prediction" }, 400);
  const today = dayNow();
  await resolve(db, today);
  const dead = new Set((await results(db)).map(r => r.out));
  if (dead.has(g)) return json({ error: "That habit is already dead" }, 400);
  const row = await db.prepare("SELECT g FROM votes WHERE day=? AND uid=?").bind(today, uid).first();
  if (!row) return json({ error: "Sign your vote first" }, 404);
  if (row.g !== -1) return json({ error: "Prediction already locked" }, 409);
  await db.prepare("UPDATE votes SET g=? WHERE day=? AND uid=? AND g=-1").bind(g, today, uid).run();
  return json({ ok: true });
}

// Anyone who voted that day can report a reason; 3 reports hide it automatically.
async function report(request, db) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), id = b.id;
  if (uid.length < 8 || uid.length > 64 || !Number.isInteger(id)) return json({ error: "Bad request" }, 400);
  const r = await db.prepare("SELECT day FROM reasons WHERE id=?").bind(id).first();
  if (!r) return json({ error: "Not found" }, 404);
  const me = await db.prepare("SELECT 1 AS x FROM votes WHERE day=? AND uid=?").bind(r.day, uid).first();
  if (!me) return json({ error: "Only players who voted that day can report" }, 403);
  const ins = await db.prepare("INSERT OR IGNORE INTO reports(rid,uid) VALUES(?,?)").bind(id, uid).run();
  if (ins.meta.changes) await db.prepare("UPDATE reasons SET reports=reports+1, hidden=CASE WHEN reports+1>=3 THEN 1 ELSE hidden END WHERE id=?").bind(id).run();
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const p = new URL(request.url).pathname;
    if (p.startsWith("/api/")) {
      if (!env.DB) return json({ error: "Database binding DB is missing" }, 500);
      try {
        if (p === "/api/state" && request.method === "GET") return await state(request, env.DB);
        if (p === "/api/vote" && request.method === "POST") return await vote(request, env.DB, env);
        if (p === "/api/predict" && request.method === "POST") return await predict(request, env.DB);
        if (p === "/api/report" && request.method === "POST") return await report(request, env.DB);
      } catch (e) { return json({ error: "Server error" }, 500); }
      return json({ error: "Not found" }, 404);
    }
    return env.ASSETS.fetch(request);
  }
};
