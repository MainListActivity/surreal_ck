// No arbitrary queries, identifiers or caller-supplied URLs. Exact counts stay local.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { countBand, closedWindow, DAY_MS } from "./public-report-policy.mjs";

const metrics = new Set(["TOKEN_START", "PICKER_READY", "BOOK_COLD", "BOOK_HOT", "CELL_EDITABLE"]);
export const sql = readFileSync(new URL("./startup-rum.sql", import.meta.url), "utf8");
export const synthetic = readFileSync(new URL("./startup-synthetic.sql", import.meta.url), "utf8");

export function render(rows, probe, publicLog) {
  return rows.flatMap(row => {
    const { hour, day, metric, release, n, p50, p75, p95, invalid } = row;
    if (typeof release !== "string" || !/^[a-f0-9]{40}$/.test(release) || !metrics.has(metric)
        || !Number.isSafeInteger(n) || n < 1) throw Error();
    if (probe) {
      if (typeof hour !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:00Z$/.test(hour) || invalid !== 0) throw Error();
      return ["synthetic " + [hour, release, metric, n, "invalid=0"].join(" ")];
    }
    if (typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(day)
        || ![p50,p75,p95].every(x => Number.isFinite(x) && x >= 0 && x <= 600000)
        || p50 > p75 || p75 > p95) throw Error();
    const count = publicLog ? countBand(n) : n;
    return count ? [[day, release, metric, count, p50, p75, p95].join(" ")] : [];
  });
}

async function run() {
  const { CF_ACCOUNT_ID: account, CF_API_TOKEN: token, GITHUB_ACTIONS } = process.env;
  if (!account || !token || process.argv.length > 2) throw Error();
  async function cf(path, body) {
    const response = await fetch("https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account) + path, {
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      method: body ? "POST" : "GET", body: body && JSON.stringify(body), redirect: "error",
    });
    const data = await response.json();
    if (!response.ok || data.success !== true || !Array.isArray(data.result)) throw Error();
    return data.result;
  }
  const db = (await cf("/d1/database?per_page=100")).find(d => d.name === "sck-rum");
  if (!db?.uuid) throw Error();
  async function query(statement, params) {
    const [r] = await cf("/d1/database/" + encodeURIComponent(db.uuid) + "/query", { sql: statement, params });
    if (!r?.success || !Array.isArray(r.results)) throw Error();
    return r.results;
  }
  const end = closedWindow(DAY_MS)[1];
  const now = Date.now();
  const daily = render(await query(sql, [end - 7 * DAY_MS, end]), false, GITHUB_ACTIONS === "true");
  const checks = render(await query(synthetic, [now - 3600000, now]), true, true);
  console.log(["UTC_day release metric n p50_ms p75_ms p95_ms", ...daily, "synthetic_check last_hour", ...checks].join("\n"));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(() => { console.error("stage=startup_rum status=failed"); process.exitCode = 1; });
}
