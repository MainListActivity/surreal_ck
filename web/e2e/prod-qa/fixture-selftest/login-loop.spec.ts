import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

let js = "";
test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const route = root + "/src/routes/auth/login.svelte";
  // Compile the real login screen and gate, substituting only the external OAuth transport.
  const output = await build({ configFile:false, envFile:false, root, logLevel:"error",
    plugins:[{ name:"local-only-fixture", enforce:"pre",
      resolveId(id) {
        if(id === "fixture-entry") return "\0fixture-entry";
        if(id === "../../lib/auth") return "\0fixture-oidc";
      },
      load(id) {
        if(id === "\0fixture-entry") return `import { mount } from "svelte";import Login from ${JSON.stringify(route)};mount(Login,{target:document.body});`;
        if(id === "\0fixture-oidc") return `
          export async function login(){location.assign("/synthetic-idp");}
          export async function prepareAccountSwitch(){sessionStorage.setItem("fixture-switch-cleaned","1");}
          export async function createAccountSwitchUrl(){return location.origin+"/synthetic-switch";}
          export async function handleCallback(){return {ok:false,error:"unused"};}`;
      },
    }, svelte()], build:{ write:false,minify:false,rolldownOptions:{input:"fixture-entry",output:{codeSplitting:false}} }});
  const bundles=Array.isArray(output)?output:[output];
  for(const item of bundles) if("output" in item) for(const chunk of item.output) if(chunk.type==="chunk" && chunk.isEntry) js=chunk.code;
  expect(js.length).toBeGreaterThan(0);
});

test("real LoginRoute, same tab: three redirects, sticky fourth, manual retry and switch", async ({page})=>{
  const login="http://fixture.invalid/auth/login"; let attempts=0;
  await page.route("**/*",route=>{
    const url=new URL(route.request().url());
    if(url.origin!=="http://fixture.invalid") return route.abort();
    if(url.pathname==="/fixture.js") return route.fulfill({contentType:"text/javascript",body:js});
    if(url.pathname==="/synthetic-idp") {attempts++;return route.fulfill({contentType:"text/html",body:"done"});}
    if(url.pathname==="/auth/login") return route.fulfill({contentType:"text/html",body:'<body><script type="module" src="/fixture.js"></script></body>'});
    return route.fulfill({contentType:"text/html",body:"isolated"});
  });
  for(let i=0;i<3;i++){await page.goto(login);await page.waitForURL("**/synthetic-idp");}
  await page.goto(login); await expect(page.getByRole("heading",{name:"登录遇到问题"})).toBeVisible();
  await expect(page.getByText("登录尝试了几次都没成功，已暂停自动重试。可以点重试再登录一次，或换个账号。",{exact:true})).toBeVisible();
  await page.reload(); await expect(page.getByRole("heading",{name:"登录遇到问题"})).toBeVisible();
  expect(attempts).toBe(3);
  await page.getByRole("button",{name:"重试"}).click();await page.waitForURL("**/synthetic-idp");
  await page.goto(login); await expect(page.getByRole("heading",{name:"登录遇到问题"})).toBeVisible();
  expect(attempts).toBe(4);
  await page.getByRole("button",{name:"换账号"}).click();
  await expect(page).toHaveURL(login+"?switchAccount=1");
  expect(await page.evaluate(()=>sessionStorage.getItem("fixture-switch-cleaned"))).toBe("1");
  if(await page.evaluate(()=>"credentialless" in HTMLIFrameElement.prototype)) {
    await expect(page.locator("iframe")).toHaveAttribute("src","http://fixture.invalid/synthetic-switch");
  } else {await expect(page.locator("input[type=url]")).toBeVisible();}
  expect(attempts).toBe(4);
});
