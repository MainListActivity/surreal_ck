import { createHash } from "node:crypto";
import { parse } from "parse5";
import { legalVersions } from "../src/legal/operator.ts";

function all(node, predicate) {
  return [...(predicate(node) ? [node] : []), ...(node.childNodes ?? []).flatMap(n => all(n, predicate))];
}
const attr = (n, key) => n.attrs?.find(a => a.name === key)?.value;
const texts = node => all(node, n => n.nodeName === "#text").map(n => n.value).join("").replace(/\s+/gu, " ").trim();

export function checkLegalDocument(name, html, expected = legalVersions[name]) {
  const problems = [];
  const fail = why => problems.push(`/legal/${name}/：${why}`);
  const date = new Date(expected.version + "T00:00:00Z");
  if (!/^\d{4}-\d\d-\d\d$/u.test(expected.version) || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== expected.version) fail("无效的版本日期");
  const effective = new Date(expected.effective + " 00:00:00 GMT");
  if (!Number.isFinite(effective.valueOf()) || effective.toLocaleDateString("en-US", {year:"numeric", month:"long", day:"numeric", timeZone:"UTC"}) !== expected.effective) fail("无效的生效日期");
  const articles = all(parse(html), n => n.tagName === "article" && attr(n, "data-legal-document") === name);
  if (articles.length !== 1) { fail("缺少唯一的法律正文"); return { problems }; }
  const article = articles[0];
  const labels = all(article, n => n.tagName === "small");
  if (labels.length !== 1 || texts(labels[0]) !== `Version ${expected.version} · Effective ${expected.effective}`) fail("展示的版本/生效日不匹配");
  // 仅针对法律正文；样式、排版空格及站点外框不参与。链接目标属于文本承诺的一部分。
  const content = (article.childNodes ?? []).filter(n => n.tagName).map(n => [n.tagName, texts(n), all(n,x => x.tagName === "a").map(a => attr(a, "href"))]);
  const digest = createHash("sha256").update(JSON.stringify(content)).digest("hex");
  if (digest !== expected.sha256) fail("法律正文摘要不匹配；审阅变更后更新版本登记与摘要");
  return { problems, digest };
}

export function legalGate(html) {
  return Object.keys(legalVersions).flatMap(key => checkLegalDocument(key, html.get(`/legal/${key}/`) ?? "").problems);
}
