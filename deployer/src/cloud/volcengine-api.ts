import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { ApiError, audited, json, request, type CloudIO } from "./io";
import { apiFailure } from "./types";

export type VolcAccess = { accessKey: string; secretKey: string; token?: string };
type Service = "ecs" | "vpc" | "storage_ebs" | "sts" | "quota";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string) => createHmac("sha256", key).update(value).digest();
const escape = (value: string) => encodeURIComponent(value).replace(/[!'()*]/gu, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
const queryString = (params: Record<string, string>) => Object.keys(params).sort()
  .map(key => escape(key) + "=" + escape(params[key] ?? "")).join("&");

function signedHeaders(url: URL, method: string, region: string, service: Service | "tos", access: VolcAccess) {
  const tos = service === "tos";
  const prefix = tos ? "x-tos-" : "x-";
  const algorithm = tos ? "TOS4-HMAC-SHA256" : "HMAC-SHA256";
  const now = new Date().toISOString().replace(/[-:]|\.\d{3}/gu, "");
  const date = now.slice(0, 8);
  const bodyHash = sha256("");
  const headers: Record<string, string> = { host: url.host, [prefix + "date"]: now, [prefix + "content-sha256"]: bodyHash };
  if (access.token) headers[prefix + "security-token"] = access.token;

  const keys = Object.keys(headers).sort();
  const fields = keys.join(";");
  const canonical = [method, url.pathname, url.search.slice(1),
    keys.map(key => key + ":" + headers[key] + "\n").join(""), fields, bodyHash].join("\n");
  const scope = [date, region, service, "request"].join("/");
  const key = hmac(hmac(hmac(hmac(access.secretKey, date), region), service), "request");
  const signature = hmac(key, [algorithm, now, scope, sha256(canonical)].join("\n")).toString("hex");
  const separator = tos ? "," : ", ";
  headers.authorization = [algorithm + " Credential=" + access.accessKey + "/" + scope, "SignedHeaders=" + fields,
    "Signature=" + signature].join(separator);
  return headers;
}

const envelope = z.object({
  ResponseMetadata: z.object({ Error: z.object({ Code: z.string() }).optional() }),
  Result: z.unknown().optional(),
});

const absent = /^Invalid(?:InstanceId|AllocationId|VolumeId|VpcId|SubnetId|SecurityGroupId)\.NotFound$/u;
const denied = /^(?:AccessDenied|Forbidden|Unauthorized(?:Operation)?|InvalidAccessKeyId)(?:[.:]|$)/u;

export function volcApi(io: CloudIO, access: VolcAccess, region: string, signal: AbortSignal) {
  return (service: Service, action: string, args: Record<string, string> = {}) => audited(io, "volcengine:" + action, async () => {
    const version = service === "sts" ? "2018-01-01" : service === "quota" ? "2022-07-01" : "2020-04-01";
    const scope = service === "sts" || service === "quota" ? "cn-beijing" : region;
    const host = (service === "storage_ebs" ? "open" : service === "sts" || service === "quota" ? service : service + "." + region)
      + ".volcengineapi.com";
    const url = new URL("https://" + host + "/?" + queryString({ ...args, Action: action, Version: version }));
    const response = await io.fetch(url, {
      headers: signedHeaders(url, "GET", scope, service, access),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: "error",
    }).catch(() => { signal.throwIfAborted(); return apiFailure(); });
    const raw = await response.json().catch(() => undefined);
    const parsed = envelope.safeParse(raw).data;
    const code = parsed?.ResponseMetadata.Error?.Code;
    if (code && absent.test(code)) throw new ApiError(404);
    if (code && denied.test(code)) throw new ApiError(403);
    if (!response.ok) throw new ApiError(response.status, [409, 429, 500, 502, 503, 504].includes(response.status));
    if (!parsed || code) apiFailure();
    return parsed.Result;
  });
}

export function volcBucket(io: CloudIO, access: VolcAccess, region: string, bucket: string, signal: AbortSignal) {
  return async (method: "HEAD" | "GET" | "DELETE") => {
    const url = new URL("https://" + bucket + ".tos-" + region + ".volces.com/" + (method === "GET" ? "?tagging=" : ""));
    const response = await request(io, "volcengine:tos:" + method.toLowerCase(), url, signal,
      { method, headers: signedHeaders(url, method, region, "tos", access) }).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof ApiError) throw error;
      return apiFailure();
    });
    if (method !== "GET") return response;
    return json(z.object({ TagSet: z.object({ Tags: z.array(z.object({ Key: z.string(), Value: z.string() })) }) }),
      await response.json().catch(() => apiFailure())).TagSet.Tags;
  };
}
