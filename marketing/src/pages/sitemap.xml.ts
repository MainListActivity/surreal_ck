import type { APIRoute } from "astro";
import { ENGLISH_HOME_READY } from "../edge/routing";
import { helpPaths } from "../i18n/help";
import { SITE_ORIGIN } from "../i18n/locales";

const englishPages = ["/", helpPaths.en, "/early-access/", "/pricing/", "/legal/terms/", "/legal/privacy/", "/legal/refunds/"];
const chinesePages = ["/zh/", helpPaths.zh, "/zh/bankruptcy/", "/zh/pricing/", "/zh/trial/", "/zh/terms/", "/zh/privacy/"];

export const GET: APIRoute = () => {
  const pages = ENGLISH_HOME_READY ? [...englishPages, ...chinesePages] : chinesePages;
  const urls = pages.map((path) => `  <url><loc>${new URL(path, SITE_ORIGIN).href}</loc></url>`);
  return new Response([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    "</urlset>",
    "",
  ].join("\n"), { headers: { "content-type": "application/xml; charset=utf-8" } });
};
