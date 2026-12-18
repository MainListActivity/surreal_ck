import { sendCompanyOpsAlert } from "../ops-alert/ops-alert";
import type { TestSubjectReaperDeps } from "./reaper";
import type { Queryable } from "./store";

export const purgeResidueAlertsEnabled=(value:string|undefined)=>value==="on";

function decode(result:unknown) {
  if (!Array.isArray(result) || result.length!==1 || !Array.isArray(result[0])
      || result[0].some((row:unknown)=>!row||typeof row!=="object"||Array.isArray(row))) {
    throw new Error("purge_residue_read_unavailable");
  }
  return result[0] as Record<string,unknown>[];
}

/** 只返回计数。不回传账号地址、成员、库名；不主张旧回执已完成。 */
export async function inspectPurgeResidue(db:Queryable) {
  const done=decode(await db.query(`SELECT idp_user_id, operator_subject, workspace_db FROM ops_invitation
    WHERE test_kit_purged_at!=NONE AND idp_user_id!=NONE AND string::starts_with(idempotency_key,'test-kit:')
    LIMIT 501;`));
  const checked=done.slice(0,500);
  const owners=[...new Set(checked.map(r=>r.idp_user_id).filter((v):v is string=>typeof v==="string"&&v.length>0))];
  if(!owners.length) return {matches:0,truncated:done.length>500};
  const mapping=new Map<string,{origins:Set<string>;databases:Set<string>}>();
  for(const r of checked) {
    if(typeof r.idp_user_id!=="string"||typeof r.operator_subject!=="string") continue;
    const refs=mapping.get(r.idp_user_id)??{origins:new Set<string>(),databases:new Set<string>()};
    refs.origins.add("test-kit:"+r.operator_subject);
    if(typeof r.workspace_db==="string" && /^ws_[a-zA-Z0-9_]{1,120}$/.test(r.workspace_db)) refs.databases.add(r.workspace_db);
    mapping.set(r.idp_user_id,refs);
  }
  const active=decode(await db.query(`SELECT owner_subject,test_origin,db_name FROM workspace
    WHERE status='active' AND owner_subject IN $owners
    LIMIT 501;`,{owners}));
  return {matches:active.slice(0,500).filter(w=>{
      const refs=mapping.get(String(w.owner_subject));
      return refs?.origins.has(String(w.test_origin))||refs?.databases.has(String(w.db_name));
    }).length,
    truncated:done.length>500||active.length>500};
}

/** 复用测试物料巡检时钟与公司去重告警。不开清扫、不修复历史数据。 */
export async function runPurgeResiduePatrol(d:Pick<TestSubjectReaperDeps,"systemDb"|"alert"|"now">) {
  const result=await inspectPurgeResidue(d.systemDb);
  if(result.matches||result.truncated) {
    const day=(d.now?.()??new Date()).toISOString().slice(0,10);
    await (d.alert??sendCompanyOpsAlert)({
      key:`test-kit-purge-residue:${day}`, severity:"warning",
      title:result.truncated ? "测试物料已清理回执巡检有缺项，需人工核对" : "测试物料已标记清理但仍有活动工作区，需人工核对",
      detail:{count:result.matches,kind:"processing"},
    });
  }
  return result;
}
