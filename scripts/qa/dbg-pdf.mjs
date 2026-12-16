import { chromium } from "playwright";
import fs from "node:fs";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
let creditor = null;
for (const p of ctx.pages()) if (p.url().includes("/meeting/roster")) { creditor = p; break; }
if (!creditor) { console.log("no page"); process.exit(1); }
const meetingId = "roster_meeting:⟨6vmhobp8t58jbf91jhmc⟩";
const pollId = "roster_meeting_poll:⟨fe92e56d-65bb-404b-a7ca-d4ce33020203⟩";
const result = await creditor.evaluate(async ({ pollId, meetingId }) => {
  const r = await fetch(`/api/meeting/roster/polls/${encodeURIComponent(pollId)}/receipt.pdf`, {
    credentials: "include",
    headers: { "X-Roster-Meeting": encodeURIComponent(meetingId), "X-Roster-Pass-Slot": "d8908829ad92" },
  });
  const buf = new Uint8Array(await r.arrayBuffer());
  let bin = "";
  const chunk = 8192;
  const parts = [];
  for (let i = 0; i < buf.length; i += chunk) {
    parts.push(String.fromCharCode(...buf.subarray(i, Math.min(i + chunk, buf.length))));
  }
  return { status: r.status, len: buf.length, b64: btoa(parts.join("")) };
}, { pollId, meetingId });
console.log("status:", result.status, "len:", result.len);
if (result.b64) {
  fs.writeFileSync("/home/ubuntu/qa-d45/r096v3-receipt-full.pdf", Buffer.from(result.b64, "base64"));
  console.log("saved");
}
await b.close();
