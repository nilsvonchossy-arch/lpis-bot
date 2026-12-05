import { readFileSync, existsSync } from "node:fs";
const dir = process.argv[2];
const files = ["cdp-5-allein", "goto-5-allein", "cdp-10-allein", "goto-10-allein", "cdp-5-last", "goto-5-last", "cdp-10-last", "goto-10-last"];
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
console.log("| Reihe | Läufe | REGISTERED + rc 0 | Staffel ≤ 10 ms | Median | p95 | Max | syncMs Median / Max | load1 Median |");
console.log("|---|---|---|---|---|---|---|---|---|");
for (const f of files) {
  const p = `${dir}/${f}.jsonl`;
  if (!existsSync(p)) continue;
  const rows = readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const spreads = rows.map((r) => r.spreadMs ?? Number.NaN);
  const okRuns = rows.filter((r) => r.rc === 0).length;
  const within = rows.filter((r) => Number.isFinite(r.spreadMs) && r.spreadMs <= 10).length;
  const sync = rows.flatMap((r) => r.syncMs ?? []);
  const fin = spreads.filter(Number.isFinite);
  console.log(`| ${f} | ${rows.length} | ${okRuns}/${rows.length} | **${within}/${rows.length}** | ${q(fin, 0.5)?.toFixed(2)} | ${q(fin, 0.95)?.toFixed(2)} | ${Math.max(...fin).toFixed(2)} | ${q(sync, 0.5)?.toFixed(2)} / ${Math.max(...sync).toFixed(2)} | ${q(rows.map((r) => r.load1), 0.5)} |`);
}
