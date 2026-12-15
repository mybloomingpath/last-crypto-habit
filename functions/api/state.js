import { dayNow, json, resolve, results } from "../_lib.js";
export async function onRequestGet({ request, env }) {
  const db = env.DB;
  if (!db) return json({ error: "Database binding DB is missing" }, 500);
  const today = dayNow();
  const uid = (new URL(request.url).searchParams.get("uid") || "").slice(0, 64);
  await resolve(db, today);
  const picks = {};
  if (uid) for (const p of (await db.prepare("SELECT day,v,g FROM votes WHERE uid=?").bind(uid).all()).results) picks[p.day] = { v: p.v, g: p.g };
  const vt = await db.prepare("SELECT COUNT(*) AS n FROM votes WHERE day=?").bind(today).first();
  return json({ day: today, results: await results(db), picks, votesToday: vt.n });
}
