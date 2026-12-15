import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const labels = new Map([
  ["investigating", "排查中 / Investigating"],
  ["monitoring", "观察中 / Monitoring"],
  ["resolved", "已恢复 / Resolved"],
  ["maintenance", "维护公告 / Maintenance"],
]);

function check(ok) {
  if (!ok) throw new Error("Invalid public notice. See README.md.");
}

function shape(x, fields) {
  check(x && typeof x === "object" && !Array.isArray(x));
  check(Object.keys(x).length === fields.length && fields.every(k => Object.hasOwn(x, k)));
}

function utc(value) {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value));
  check(Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value.slice(0,-1) + ".000Z");
  return '<time datetime="' + value + '">' + value.slice(0,19).replace("T"," ") + ' UTC</time>';
}

function prose(value) {
  check(typeof value === "string" && value.trim() && value.length <= 800);
  check(!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value));
  return value.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
    .replaceAll('"',"&quot;").replaceAll("'","&#39;");
}

export function render(data) {
  shape(data, ["updated", "notices"]);
  const stamp = utc(data.updated);
  check(Array.isArray(data.notices) && data.notices.length <= 50);
  const notices = data.notices.map(n => {
    shape(n, ["state","at","next","zh","en"]);
    check(labels.has(n.state) && n.at <= data.updated);
    const at = utc(n.at);
    let next = "";
    if (n.state === "resolved") check(n.next === null);
    else {
      check(n.next > data.updated);
      next = '<footer>下次更新 / Next update · ' + utc(n.next) + '</footer>';
    }
    return '<article><header><strong>' + labels.get(n.state) + '</strong>' + at +
      '</header><p>' + prose(n.zh) + '</p><p lang="en">' + prose(n.en) + '</p>' + next + '</article>';
  });
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="status-build-probe" content="pages-20261215">
<title>吉吉 · 服务公告 | Jiji service notices</title>
<link rel="stylesheet" href="/style.css"></head>
<body><main>
<div class="brand">吉吉 / JIJI</div>
<h1>服务公告 <span lang="en">Service notices</span></h1>
<p>最近更新 / Last updated · ${stamp}</p>
${notices.join("\n") || '<article><strong>暂无已发布的公告</strong><p lang="en">No notices have been published.</p></article>'}
<footer>本页由值班人员更新，不代表实时服务状态。<br>
<span lang="en">Manually updated. This page does not report real-time availability.</span></footer>
</main></body></html>\n`;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const html = render(JSON.parse(readFileSync(new URL("notices.json", import.meta.url),"utf8")));
  const dir = new URL("dist/",import.meta.url);
  mkdirSync(dir, {recursive:true});
  writeFileSync(new URL("index.html", dir), html);
  writeFileSync(new URL("style.css", dir), readFileSync(new URL("style.css",import.meta.url)));
  writeFileSync(new URL("_headers", dir), `/*
  Cache-Control: no-store
  Content-Security-Policy: default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
`);
}
