const START = Date.UTC(2026, 11, 15), BASE = 40;   // game start (UTC) and number of built-in habits
const PROMOTE_EVERY = 7, MIN_VOTES = 5;            // every 7th day the top suggestion with 5+ votes joins the game
const LINEUP = 6, LINEUP_FROM = 4;                // from day 4 only 6 habits are up for the vote each day, the rest wait their turn
const dayNow = () => Math.max(1, Math.floor((Date.now() - START) / 864e5) + 1);
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const tie = (d, i) => ((d * 2654435761 + i * 40503) % 1000) / 1000 * 0.9;

// ---------- moderation ----------
const BLOCK_EXTRA = []; // add your own banned words here, e.g. ["badword1","badword2"]
const RESERVED = ["admin", "administrator", "moderator", "mod", "support", "official", "team", "babystonks", "stonks", "system"];
const LEET = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s" };
const AI_BLOCK = new Set(["S1", "S3", "S4", "S5", "S9", "S10", "S11", "S12"]);
const EMO = /^\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]?(\u200D\p{Extended_Pictographic}\uFE0F?)*$/u;
const cleanText = (t, max) => String(t || "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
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
async function modError(env, text) {
  if (badContact(text)) return "No links, @handles, contacts or wallet addresses. Edit it and try again.";
  if (badWords(text) || await aiUnsafe(env, text)) return "That text breaks the rules (insults, hate or threats). Edit it and try again.";
  return "";
}

// ---------- helpers ----------
async function ipHash(request, today) {
  const ip = request.headers.get("CF-Connecting-IP") || "x";
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + ":" + today + ":lch"));
  return [...new Uint8Array(buf)].slice(0, 8).map(x => x.toString(16).padStart(2, "0")).join("");
}
const validUid = u => typeof u === "string" && u.length >= 8 && u.length <= 64;
const played = async (db, uid) => !!(await db.prepare("SELECT 1 AS x FROM votes WHERE uid=? LIMIT 1").bind(uid).first());
const habitRows = async db => (await db.prepare("SELECT id,emoji,name,epitaph,added_day FROM habits ORDER BY id").all()).results;
const poolFor = (day, hs) => [...Array(BASE).keys()].concat(hs.filter(h => h.added_day <= day).map(h => h.id));
// Today's lineup: the 6 living habits shown least often so far. Always gives the same answer for the same day, so nothing extra is stored.
const mix = (d, i) => { let x = Math.imul(d * 1009 + i + 1, 2654435761) >>> 0; x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0; return (x ^ (x >>> 13)) >>> 0; };
function lineupFor(day, rs, hs) {
  const aliveOn = d => { const dead = new Set(rs.filter(r => r.day < d).map(r => r.out)); return poolFor(d, hs).filter(i => !dead.has(i)); };
  if (day < LINEUP_FROM) return aliveOn(day);
  const shown = {};
  let pick = [];
  for (let d = LINEUP_FROM; d <= day; d++) {
    const alive = aliveOn(d), low = Math.min(...alive.map(i => shown[i]).filter(n => n !== undefined), 99);
    for (const i of alive) if (shown[i] === undefined) shown[i] = low === 99 ? 0 : low - 1; // a new community habit goes up for the vote right away
    pick = alive.sort((a, b) => shown[a] - shown[b] || mix(d, a) - mix(d, b) || a - b).slice(0, LINEUP);
    for (const i of pick) shown[i]++;
  }
  return pick.sort((a, b) => a - b);
}
async function results(db) {
  const r = await db.prepare("SELECT day,gone,top,total FROM results ORDER BY day").all();
  return r.results.map(x => ({ day: x.day, out: x.gone, top: JSON.parse(x.top), total: x.total }));
}
async function cached(db, key, ttl, fn) {
  const row = await db.prepare("SELECT v,t FROM cache WHERE k=?").bind(key).first();
  const now = Date.now();
  if (row && now - row.t < ttl) return JSON.parse(row.v);
  const v = await fn();
  await db.prepare("INSERT INTO cache(k,v,t) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,t=excluded.t").bind(key, JSON.stringify(v), now).run();
  return v;
}

// ---------- daily reveal (lazy, no cron) ----------
async function promote(db, addDay) {
  const s = await db.prepare("SELECT id,emoji,name,epitaph FROM suggestions WHERE hidden=0 AND promoted=0 AND votes>=? ORDER BY votes DESC,id ASC LIMIT 1").bind(MIN_VOTES).first();
  if (!s) return;
  await db.prepare("INSERT INTO habits(id,emoji,name,epitaph,added_day) VALUES((SELECT COALESCE(MAX(id),39)+1 FROM habits),?,?,?,?)").bind(s.emoji, s.name, s.epitaph, addDay).run();
  await db.prepare("UPDATE suggestions SET promoted=1 WHERE id=?").bind(s.id).run();
}
async function resolve(db, today) {
  const rows = await results(db);
  const last = rows.length ? rows[rows.length - 1].day : 0;
  const dead = new Set(rows.map(r => r.out));
  for (let d = last + 1; d < today; d++) {
    const hs = await habitRows(db);
    const alive = poolFor(d, hs).filter(i => !dead.has(i));
    if (alive.length < 2) break;
    const vs = (await db.prepare("SELECT v,COUNT(*) AS n FROM votes WHERE day=? GROUP BY v").bind(d).all()).results;
    const cnt = {}; let total = 0;
    for (const x of vs) { cnt[x.v] = x.n; total += x.n; }
    const lineup = lineupFor(d, rows, hs);
    const running = alive.filter(i => lineup.includes(i) || cnt[i]); // votes cast before the lineup rule was deployed still count
    const sc = running.map(i => ({ i, n: cnt[i] || 0, s: (cnt[i] || 0) + tie(d, i) })).sort((a, b) => b.s - a.s);
    const ins = await db.prepare("INSERT OR IGNORE INTO results(day,gone,top,total) VALUES(?,?,?,?)")
      .bind(d, sc[0].i, JSON.stringify(sc.slice(0, 5).map(x => ({ i: x.i, n: x.n }))), total).run();
    const row = await db.prepare("SELECT gone FROM results WHERE day=?").bind(d).first();
    dead.add(row.gone);
    rows.push({ day: d, out: row.gone });
    if (ins.meta.changes && d % PROMOTE_EVERY === 0 && alive.length > 3) await promote(db, d + 1);
  }
}

// ---------- game endpoints ----------
async function state(request, db) {
  const today = dayNow();
  const uid = (new URL(request.url).searchParams.get("uid") || "").slice(0, 64);
  await resolve(db, today);
  const picks = {};
  let nick = null;
  if (uid) {
    for (const p of (await db.prepare("SELECT day,v,g FROM votes WHERE uid=?").bind(uid).all()).results) picks[p.day] = { v: p.v, g: p.g };
    const me = await db.prepare("SELECT nick FROM players WHERE uid=?").bind(uid).first();
    nick = me ? me.nick : null;
  }
  const vt = await db.prepare("SELECT COUNT(*) AS n FROM votes WHERE day=?").bind(today).first();
  const rs = await results(db);
  const L = rs[rs.length - 1];
  let reasons = [];
  if (L) reasons = (await db.prepare("SELECT id,text FROM reasons WHERE day=? AND v=? AND hidden=0 ORDER BY RANDOM() LIMIT 6").bind(L.day, L.out).all()).results;
  const hs = await habitRows(db);
  return json({ day: today, results: rs, lineup: lineupFor(today, rs, hs), picks, votesToday: vt.n, reasons, nick, habits: hs.map(h => ({ id: h.id, e: h.emoji, n: h.name, p: h.epitaph, a: h.added_day })) });
}

// Tx 1/2: vote (+ optional reason). The prediction is signed later via /api/predict.
async function vote(request, db, env) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), v = b.v, g = (b.g === undefined || b.g === null) ? -1 : b.g; // g = -1: prediction not signed yet
  if (!validUid(uid) || !Number.isInteger(v) || !Number.isInteger(g) || v < 0 || g < -1) return json({ error: "Bad vote" }, 400);
  const why = cleanText(b.why, 140);
  if (why) {
    if (why.length < 3) return json({ error: "Reason is too short. Write at least 3 characters or leave it blank." }, 400);
    const m = await modError(env, why);
    if (m) return json({ error: m }, 400);
  }
  const today = dayNow();
  await resolve(db, today);
  const lineup = lineupFor(today, await results(db), await habitRows(db));
  if (lineup.length < 2) return json({ error: "Game over" }, 400);
  if (!lineup.includes(v) || (g !== -1 && !lineup.includes(g))) return json({ error: "That habit is not up for the vote today. Refresh the page." }, 400);
  const h = await ipHash(request, today); // anti-spam: max 10 votes per network per day (IP hashed, never stored raw)
  const c = await db.prepare("SELECT COUNT(*) AS n FROM votes WHERE day=? AND ip=?").bind(today, h).first();
  if (c.n >= 10) return json({ error: "Too many votes from this network today" }, 429);
  const r = await db.prepare("INSERT OR IGNORE INTO votes(day,uid,v,g,ip) VALUES(?,?,?,?,?)").bind(today, uid, v, g, h).run();
  if (!r.meta.changes) return json({ error: "You already voted today" }, 409);
  if (why) await db.prepare("INSERT OR IGNORE INTO reasons(day,uid,v,text,created) VALUES(?,?,?,?,?)").bind(today, uid, v, why, Date.now()).run();
  return json({ ok: true });
}

// Tx 2/2: lock the prediction for a vote already signed today.
async function predict(request, db) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), g = b.g;
  if (!validUid(uid) || !Number.isInteger(g) || g < 0) return json({ error: "Bad prediction" }, 400);
  const today = dayNow();
  await resolve(db, today);
  if (!lineupFor(today, await results(db), await habitRows(db)).includes(g)) return json({ error: "That habit is not up for the vote today. Refresh the page." }, 400);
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
  if (!validUid(uid) || !Number.isInteger(id)) return json({ error: "Bad request" }, 400);
  const r = await db.prepare("SELECT day FROM reasons WHERE id=?").bind(id).first();
  if (!r) return json({ error: "Not found" }, 404);
  const me = await db.prepare("SELECT 1 AS x FROM votes WHERE day=? AND uid=?").bind(r.day, uid).first();
  if (!me) return json({ error: "Only players who voted that day can report" }, 403);
  const ins = await db.prepare("INSERT OR IGNORE INTO reports(rid,uid) VALUES(?,?)").bind(id, uid).run();
  if (ins.meta.changes) await db.prepare("UPDATE reasons SET reports=reports+1, hidden=CASE WHEN reports+1>=3 THEN 1 ELSE hidden END WHERE id=?").bind(id).run();
  return json({ ok: true });
}

// ---------- leaderboard + profiles ----------
function stats(nick, days, L) { // days: Map(day -> prediction was correct)
  let streak = 0; for (let d = L; d >= 1 && days.get(d) === true; d--) streak++;
  let best = 0, run = 0, correct = 0;
  for (let d = 1; d <= L; d++) { if (days.get(d) === true) { run++; correct++; if (run > best) best = run; } else run = 0; }
  const played = days.size;
  return { nick, streak, best, correct, played, acc: played ? Math.round(correct / played * 100) : 0 };
}
async function lastDay(db) { return (await db.prepare("SELECT MAX(day) AS m FROM results").first()).m || 0; }
async function leaderboard(db) {
  return cached(db, "leaderboard", 120000, async () => {
    const L = await lastDay(db);
    const rows = (await db.prepare("SELECT p.nick AS nick,v.uid AS uid,v.day AS day,v.g AS g,r.gone AS gone FROM players p JOIN votes v ON v.uid=p.uid JOIN results r ON r.day=v.day ORDER BY v.uid,v.day").all()).results;
    const by = new Map();
    for (const r of rows) { let o = by.get(r.uid); if (!o) { o = { nick: r.nick, days: new Map() }; by.set(r.uid, o); } o.days.set(r.day, r.g === r.gone); }
    const out = [...by.values()].map(o => stats(o.nick, o.days, L));
    out.sort((a, b) => b.streak - a.streak || b.best - a.best || b.correct - a.correct || a.nick.localeCompare(b.nick));
    return { updated: Date.now(), list: out.slice(0, 20) };
  });
}
async function profile(db, nick) {
  const me = await db.prepare("SELECT uid,nick FROM players WHERE nick=?").bind(nick).first();
  if (!me) return null;
  const L = await lastDay(db);
  const rows = (await db.prepare("SELECT v.day AS day,v.g AS g,r.gone AS gone FROM votes v JOIN results r ON r.day=v.day WHERE v.uid=? ORDER BY v.day").bind(me.uid).all()).results;
  const days = new Map(rows.map(r => [r.day, r.g === r.gone]));
  const recent = [];
  for (let d = Math.max(1, L - 9); d <= L; d++) recent.push(days.has(d) ? (days.get(d) ? "ok" : "no") : "skip");
  return Object.assign(stats(me.nick, days, L), { recent });
}
async function setNick(request, db, env) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), nick = cleanText(b.nick, 16);
  if (!validUid(uid)) return json({ error: "Bad request" }, 400);
  if (!/^[\p{L}\p{N}_-]{3,16}$/u.test(nick)) return json({ error: "Nickname: 3-16 characters, letters, numbers, _ or -" }, 400);
  if (RESERVED.includes(nick.toLowerCase())) return json({ error: "That nickname is reserved" }, 400);
  if (!(await played(db, uid))) return json({ error: "Vote at least once to claim a nickname" }, 403);
  if (await db.prepare("SELECT 1 AS x FROM players WHERE uid=?").bind(uid).first()) return json({ error: "You already have a nickname" }, 409);
  const m = await modError(env, nick);
  if (m) return json({ error: m }, 400);
  try { await db.prepare("INSERT INTO players(uid,nick,created) VALUES(?,?,?)").bind(uid, nick, Date.now()).run(); }
  catch (e) { return json({ error: "Nickname taken" }, 409); }
  return json({ ok: true });
}

// ---------- community habit suggestions ----------
async function suggestions(request, db) {
  const uid = (new URL(request.url).searchParams.get("uid") || "").slice(0, 64);
  const rows = (await db.prepare("SELECT id,emoji,name,epitaph,votes FROM suggestions WHERE hidden=0 AND promoted=0 ORDER BY votes DESC,id DESC LIMIT 15").all()).results;
  let mine = [];
  if (uid && rows.length) mine = (await db.prepare("SELECT sid FROM sv WHERE uid=?").bind(uid).all()).results.map(x => x.sid);
  return json({ list: rows.map(r => ({ id: r.id, e: r.emoji, n: r.name, p: r.epitaph, v: r.votes, m: mine.includes(r.id) })), every: PROMOTE_EVERY, min: MIN_VOTES });
}
async function suggest(request, db, env) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), e = cleanText(b.e, 12), n = cleanText(b.n, 40), p = cleanText(b.p, 100) || "Gone, but never forgotten.";
  if (!validUid(uid)) return json({ error: "Bad request" }, 400);
  if (n.length < 3) return json({ error: "Habit name is too short (3+ characters)" }, 400);
  if (e && !EMO.test(e)) return json({ error: "Use a single emoji (or leave it blank)" }, 400);
  if (!(await played(db, uid))) return json({ error: "Vote at least once before suggesting a habit" }, 403);
  const today = dayNow();
  const mine = await db.prepare("SELECT COUNT(*) AS n FROM suggestions WHERE uid=? AND day=?").bind(uid, today).first();
  if (mine.n >= 2) return json({ error: "Max 2 suggestions per day" }, 429);
  const ip = await ipHash(request, today);
  const byIp = await db.prepare("SELECT COUNT(*) AS n FROM suggestions WHERE ip=? AND day=?").bind(ip, today).first();
  if (byIp.n >= 5) return json({ error: "Too many suggestions from this network today" }, 429);
  const m = await modError(env, n + ". " + p);
  if (m) return json({ error: m }, 400);
  try { await db.prepare("INSERT INTO suggestions(uid,emoji,name,epitaph,day,ip,created) VALUES(?,?,?,?,?,?,?)").bind(uid, e || "🧩", n, p, today, ip, Date.now()).run(); }
  catch (x) { return json({ error: "This habit was already suggested" }, 409); }
  return json({ ok: true });
}
async function sVote(request, db) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), id = b.id;
  if (!validUid(uid) || !Number.isInteger(id)) return json({ error: "Bad request" }, 400);
  if (!(await played(db, uid))) return json({ error: "Vote in the game first to support a habit" }, 403);
  if (!(await db.prepare("SELECT 1 AS x FROM suggestions WHERE id=? AND hidden=0 AND promoted=0").bind(id).first())) return json({ error: "Not found" }, 404);
  const r = await db.prepare("INSERT OR IGNORE INTO sv(sid,uid) VALUES(?,?)").bind(id, uid).run();
  if (r.meta.changes) await db.prepare("UPDATE suggestions SET votes=votes+1 WHERE id=?").bind(id).run();
  return json({ ok: true });
}
async function sReport(request, db) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), id = b.id;
  if (!validUid(uid) || !Number.isInteger(id)) return json({ error: "Bad request" }, 400);
  if (!(await played(db, uid))) return json({ error: "Vote in the game first to report" }, 403);
  const ins = await db.prepare("INSERT OR IGNORE INTO sreports(sid,uid) VALUES(?,?)").bind(id, uid).run();
  if (ins.meta.changes) await db.prepare("UPDATE suggestions SET reports=reports+1, hidden=CASE WHEN reports+1>=3 THEN 1 ELSE hidden END WHERE id=?").bind(id).run();
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), p = url.pathname, m = request.method;
    if (p.startsWith("/api/")) {
      if (!env.DB) return json({ error: "Database binding DB is missing" }, 500);
      const db = env.DB;
      try {
        if (m === "GET") {
          if (p === "/api/state") return await state(request, db);
          if (p === "/api/leaderboard") return json(await leaderboard(db));
          if (p === "/api/profile") { const r = await profile(db, cleanText(url.searchParams.get("nick"), 16)); return r ? json(r) : json({ error: "Not found" }, 404); }
          if (p === "/api/suggestions") return await suggestions(request, db);
        } else if (m === "POST") {
          if (p === "/api/vote") return await vote(request, db, env);
          if (p === "/api/predict") return await predict(request, db);
          if (p === "/api/report") return await report(request, db);
          if (p === "/api/nick") return await setNick(request, db, env);
          if (p === "/api/suggest") return await suggest(request, db, env);
          if (p === "/api/svote") return await sVote(request, db);
          if (p === "/api/sreport") return await sReport(request, db);
        }
      } catch (e) { return json({ error: "Server error" }, 500); }
      return json({ error: "Not found" }, 404);
    }
    return env.ASSETS.fetch(request);
  }
};
