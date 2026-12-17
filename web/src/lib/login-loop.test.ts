import { expect, test } from "bun:test";
import { createLoginLoop, runLoginAttempt } from "./login-loop";
import { createAuthClient } from "./auth";
import { createWorkspaceState } from "./workspace-store";
import type { SurrealConn } from "./surreal";

function setup() {
  const m = new Map<string,string>(); let time = 0;
  const storage: Storage = {get length(){ return m.size; }, key:i=>[...m.keys()][i]??null,
    clear:()=>m.clear(),getItem:k=>m.get(k)??null,setItem:(k,v)=>{m.set(k,v)},removeItem:k=>{m.delete(k)}};
  return {storage, gate:createLoginLoop(()=>storage,()=>time), tick:(t:number)=>{time=t}};
}

test("fourth automatic redirect pauses; exactly 60s old is outside the rolling window", () => {
  const a=setup();
  expect(a.gate.automatic()).toBe(true); a.tick(50_000);
  expect(a.gate.automatic()).toBe(true); expect(a.gate.automatic()).toBe(true);
  a.tick(60_000); expect(a.gate.automatic()).toBe(true);
  a.tick(60_001); expect(a.gate.automatic()).toBe(false);
  a.tick(180_000); expect(a.gate.automatic()).toBe(false);
  expect(setup().gate.automatic()).toBe(true); // independent tab
});
test("manual action runs exactly once, never clears latch; logout cleanup and callback don't unlock", async () => {
  const {storage,gate}=setup();
  for(let i=0;i<3;i++) expect(gate.automatic()).toBe(true);
  expect(gate.automatic()).toBe(false);
  let n=0; const action=async()=>{n++};
  expect(await runLoginAttempt(false,action,gate)).toBe(true);
  expect(await runLoginAttempt(true,action,gate)).toBe(false); expect(n).toBe(1);
  const auth=createAuthClient({storage,navigate:()=>{},userManager:{
    signinRedirectCallback:async()=>({access_token:"synthetic", expires_at:1999999999, state:{returnTo:"/"}}),
  }});
  expect((await auth.handleCallback("https://app.invalid/auth/callback?code=x&state=y")).ok).toBe(true);
  expect(gate.automatic()).toBe(false);
  await auth.switchAccount();
  expect(storage.getItem("oidc.access_token")).toBeNull();
  expect(gate.automatic()).toBe(false);
});
test("only successful workspace entry resets; rejected DB connection does not", async () => {
  const {gate}=setup(); for(let i=0;i<4;i++) gate.automatic();
  let ready=false;
  const state=createWorkspaceState({namespace:"main",surrealUrl:"wss://fixture.invalid", onAuthenticatedEntry:gate.workspaceEntered,
    connect:async()=>{if(!ready)throw Error("offline");return {subscribe:()=>()=>{}} as unknown as SurrealConn;}});
  const input={dbName:"test",rawToken:"synthetic"};
  await expect(state.enterWorkspace(input)).rejects.toThrow("offline"); expect(gate.automatic()).toBe(false);
  ready=true; await state.enterWorkspace(input); expect(gate.automatic()).toBe(true);
});
test("storage unavailable blocks automatic but never prevents a deliberate attempt", async()=>{
  const gate=createLoginLoop(()=>{throw Error()}); expect(gate.automatic()).toBe(false);
  expect(await runLoginAttempt(false,async()=>{},gate)).toBe(true);
});

test("manual retry bypasses a still-valid local token without forcing IdP credential entry", async()=>{
  const {storage}=setup();storage.setItem("oidc.access_token","local");storage.setItem("oidc.exp","1999999999");
  let prompt: unknown="not-called";let navigations=0;
  const auth=createAuthClient({storage,navigate:()=>{navigations++},userManager:{signinRedirect:async args=>{prompt=(args as {prompt?:string})?.prompt;}}});
  await auth.login("/w/test",{bypassLocalSession:true});
  expect(navigations).toBe(0);expect(prompt).toBeUndefined();
  await auth.prepareAccountSwitch();expect(auth.getToken()).toBeNull();
});
