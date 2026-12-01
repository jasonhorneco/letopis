import { DatabaseSync } from "node:sqlite";

export function statsSpan(db, world) {
  const r = db.prepare("SELECT MIN(year) a, MAX(year) b FROM stats WHERE world = ?").get(world);
  return { first: r.a ?? 0, last: r.b ?? 0 };
}

export function statsRows(db, world, max = 400, from = -1e9, to = 1e9) {
  const rows = db.prepare("SELECT tick, year, population, bands, era, techs, villages, born, died, kingdoms, disaster FROM stats WHERE world = ? AND year >= ? AND year <= ? ORDER BY tick").all(world, from, to);
  if (rows.length <= max) return rows;
  const step = rows.length / max;
  const out = [];
  for (let i = 0; i < max; i++) out.push(rows[Math.floor(i * step)]);
  out.push(rows[rows.length - 1]);
  return out;
}

export function readStats(db, world, from, to, spanYears) {
  const span = statsSpan(db, world);
  return { ...span, rows: statsRows(db, world, 400, from ?? (spanYears === undefined ? undefined : span.last - spanYears), to) };
}

export function openStatsReader(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  return (world, params) => {
    const number = (key) => params.has(key) ? Number(params.get(key)) : undefined;
    db.exec("BEGIN");
    try {
      return readStats(db, world, number("from"), number("to"), number("span"));
    } finally {
      db.exec("ROLLBACK");
    }
  };
}
