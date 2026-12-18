import {expect,test} from "bun:test";
import {inspectPurgeResidue,purgeResidueAlertsEnabled,runPurgeResiduePatrol} from "./purge-residue-patrol";

test("关闸巡检只读并按来源匹配，真实关联才给固定 UTC 日去重键",async()=>{
  const queries:string[]=[];
  const db={query:async(sql:string)=>{
    queries.push(sql);
    if(sql.includes("FROM ops_invitation")) return [[{idp_user_id:"test-subject",operator_subject:"synthetic-agent"}]];
    return [[{owner_subject:"test-subject",test_origin:"test-kit:synthetic-agent"},{owner_subject:"test-subject",test_origin:"test-kit:wrong-agent"}]];
  }};
  const records:unknown[]=[];
  expect(await inspectPurgeResidue(db)).toEqual({matches:1,truncated:false});
  expect(records).toEqual([]);
  const alert=async(x:unknown)=>{ records.push(x); };
  const now=()=>new Date("2026-01-01T11:00:00Z");
  await runPurgeResiduePatrol({systemDb:db,alert,now});
  await runPurgeResiduePatrol({systemDb:db,alert,now});
  expect(queries.every(s=>s.trimStart().startsWith("SELECT"))).toBeTrue();
  expect(records).toHaveLength(2);
  for(const row of records){
    expect(row).toMatchObject({key:"test-kit-purge-residue:2026-01-01",detail:{count:1,kind:"processing"}});
    expect(JSON.stringify(row)).not.toContain("test-subject");
    expect(JSON.stringify(row)).not.toContain("synthetic-agent");
  }
});

test("没有活跃同来源库不告警；读回形态异常不假装零",async()=>{
  const db={query:async()=>[[]]};
  expect(await runPurgeResiduePatrol({systemDb:db,alert:async()=>{throw new Error("unexpected alert");}})).toEqual({matches:0,truncated:false});
  await expect(inspectPurgeResidue({query:async()=>[null]})).rejects.toThrow("purge_residue_read_unavailable");
});

test("仅明确的 on 启用巡检告警",()=>{
  expect([undefined,"off","true","on"].map(purgeResidueAlertsEnabled)).toEqual([false,false,false,true]);
});
