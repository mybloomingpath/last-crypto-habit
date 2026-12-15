export const START = Date.UTC(2026, 11, 15), N = 40; // game start (UTC) and number of habits
export const dayNow = () => Math.max(1, Math.floor((Date.now() - START) / 864e5) + 1);
export const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const tie = (d, i) => ((d * 2654435761 + i * 40503) % 1000) / 1000 * 0.9;

export async function results(db) {
  const r = await db.prepare("SELECT day,gone,top,total FROM results ORDER BY day").all();
  return r.results.map(x => ({ day: x.day, out: x.gone, top: JSON.parse(x.top), total: x.total }));
}

// Lazy "daily reveal": the first request after 00:00 UTC closes every finished day. No cron needed.
export async function resolve(db, today) {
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
