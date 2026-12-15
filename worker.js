const START = Date.UTC(2026, 11, 15), N = 40; // game start (UTC), number of habits
const dayNow = () => Math.max(1, Math.floor((Date.now() - START) / 864e5) + 1);
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const tie = (d, i) => ((d * 2654435761 + i * 40503) % 1000) / 1000 * 0.9;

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
  return json({ day: today, results: await results(db), picks, votesToday: vt.n });
}

async function vote(request, db) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: "Bad request" }, 400); }
  const uid = String(b.uid || ""), v = b.v, g = b.g;
  if (uid.length < 8 || uid.length > 64 || !Number.isInteger(v) || !Number.isInteger(g) || v < 0 || g < 0 || v >= N || g >= N) return json({ error: "Bad vote" }, 400);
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
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const p = new URL(request.url).pathname;
    if (p.startsWith("/api/")) {
      if (!env.DB) return json({ error: "Database binding DB is missing" }, 500);
      try {
        if (p === "/api/state" && request.method === "GET") return await state(request, env.DB);
        if (p === "/api/vote" && request.method === "POST") return await vote(request, env.DB);
      } catch (e) { return json({ error: "Server error" }, 500); }
      return json({ error: "Not found" }, 404);
    }
    return env.ASSETS.fetch(request);
  }
};
