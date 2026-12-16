import { chromium } from "playwright";
for (const port of ["9333", "9334"]) {
  try {
    const b = await chromium.connectOverCDP(`http://localhost:${port}`);
    for (const c of b.contexts()) for (const p of c.pages()) {
      if (!p.url().includes("meeting")) continue;
      const t = await p.evaluate(() => {
        const inp = document.querySelector('input[name="cf-turnstile-response"]');
        const all = [...document.querySelectorAll("input[type=hidden]")].map((i) => ({ n: i.name, len: (i.value ?? "").length }));
        return { cfLen: inp?.value?.length ?? -1, hidden: all };
      }).catch((e) => ({ err: String(e).slice(0, 80) }));
      console.log(port, JSON.stringify(t));
    }
    await b.close();
  } catch (e) { console.log(port, "connect-fail"); }
}
