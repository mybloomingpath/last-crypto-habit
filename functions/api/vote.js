import { dayNow, json, resolve, results, N } from "../_lib.js";
export async function onRequestPost({ request, env }) {
  const db = env.DB;
  if (!db) return json({ error: "Database binding DB is missing" }, 500);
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
