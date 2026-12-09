import { expect, test } from "@playwright/test";

test("真实匿名访客页面先告知；拒绝凭据后不连接、不打开设备、不降级 Mesh", async ({ page }) => {
  const commands: string[] = [];
  const local = "f".repeat(64);
  const snapshot = { workspace:"qa", room:{id:"qa-room", code:"V2"+"7".repeat(64), host:"qa-host", status:"open", version:1, expires_unix:0},
    local_join:local, members:[{member:"guest:qa",join_id:local,lease_expires_unix:9999999999}], server_unix:0,
    media:{topology:"sfu",generation:3,recording:true,interrupted:false,stopped:false} };
  await page.route("**/api/meeting/v2/guest", async route => {
    const req = route.request().postDataJSON() as {op:string; consent?:boolean; generation?:number; connection?:string};
    commands.push(req.op);
    if (req.op === "media_credentials") {
      expect(req).toMatchObject({consent:true, generation:3, connection:"synthetic"}); return route.fulfill({status:403,json:{error:{code:"denied"}}});
    }
    await route.fulfill({json:req.op==="status" ? {status:"admitted"} : req.op==="connect" ? {connection:"synthetic",snapshot} : ["snapshot","renew"].includes(req.op) ? snapshot : {}});
  });
  await page.goto("/meeting/guest?lang=zh");
  const notice = page.getByTestId("daily-recording-consent");
  await expect(notice).toBeEnabled();
  await expect(page.getByTestId("daily-recording-media")).toContainText(/录制|record/i);
  expect(commands).toContain("media_ack");
  expect(commands).not.toContain("media_credentials");
  await notice.click();
  await expect(page.getByTestId("daily-recording-media").getByRole("alert")).toBeVisible();
  await expect(page.getByTestId("daily-sfu-connected")).toHaveCount(0);
  for (const op of ["ice","post_offer","poll_offers"]) expect(commands).not.toContain(op);
  expect(commands.filter(op=>op==="media_credentials")).toHaveLength(1);
});
