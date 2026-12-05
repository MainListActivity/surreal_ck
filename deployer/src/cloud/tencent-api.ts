import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { ApiError, audited, json, request, type CloudIO } from "./io";
import { apiFailure } from "./types";

export type TencentAccess = { secretId: string; secretKey: string; token?: string };
const versions = { sts: "2018-08-13", cam: "2019-01-16", cvm: "2017-03-12", vpc: "2017-03-12",
  cbs: "2017-03-12", tag: "2018-08-13" } as const;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string) => createHmac("sha256", key).update(value).digest();

export function tencentRpc(io: CloudIO, access: TencentAccess, region: string, signal: AbortSignal) {
  return (service: keyof typeof versions, action: string, input: Record<string, unknown> = {}) =>
    audited(io, "tencent:" + action, async () => {
      const host = service + ".tencentcloudapi.com";
      const contentType = "application/json; charset=utf-8";
      const body = JSON.stringify(input);
      const timestamp = Math.floor(Date.now() / 1000);
      const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
      const scope = date + "/" + service + "/tc3_request";
      const headers = "content-type;host";
      const canonical = `POST\n/\n\ncontent-type:${contentType}\nhost:${host}\n\n${headers}\n${sha256(body)}`;
      const key = hmac(hmac(hmac("TC3" + access.secretKey, date), service), "tc3_request");
      const signature = hmac(key, `TC3-HMAC-SHA256\n${timestamp}\n${scope}\n${sha256(canonical)}`).toString("hex");
      const response = await io.fetch("https://" + host + "/", {
        method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), body,
        headers: {
          "Content-Type": contentType, "X-TC-Version": versions[service], "X-TC-Action": action, "X-TC-Timestamp": String(timestamp),
          "X-TC-Region": region,
          Authorization: `TC3-HMAC-SHA256 Credential=${access.secretId}/${scope}, SignedHeaders=${headers}, Signature=${signature}`,
          ...(access.token ? { "X-TC-Token": access.token } : {}),
        },
      }).catch(() => { signal.throwIfAborted(); return apiFailure(); });
      const result: unknown = await response.json().catch(() => apiFailure());
      const envelope = json(z.object({ Response: z.looseObject({ Error: z.object({ Code: z.string() }).optional() }) }), result).Response;
      const code = envelope.Error?.Code;
      if (response.ok && !code) return envelope;
      if (response.status === 404 || code?.endsWith(".NotFound")) throw new ApiError(404);
      if (code && /^(?:AuthFailure|UnauthorizedOperation|FailedOperation\.IllegalRole)/u.test(code)) throw new ApiError(403);
      const retry = response.status >= 500 || response.status === 429
        || Boolean(code && /InUse|Conflict|Incorrect.*Status|Dependency|LimitExceeded\.Request|ResourceUnavailable|InternalError/u.test(code));
      throw new ApiError(response.ok ? 400 : response.status, retry);
    });
}

export function tencentBucket(io: CloudIO, access: TencentAccess & { token: string }, host: string, signal: AbortSignal) {
  return (method: "HEAD" | "GET" | "DELETE") => {
    const query = method === "GET" ? "tagging" : "";
    const now = Math.floor(Date.now() / 1000);
    const time = now + ";" + (now + 60);
    const key = createHmac("sha1", access.secretKey).update(time).digest("hex");
    const format = `${method.toLowerCase()}\n/\n${query ? "tagging=" : ""}\nhost=${host}\n`;
    const hash = createHash("sha1").update(format).digest("hex");
    const signature = createHmac("sha1", key).update(`sha1\n${time}\n${hash}\n`).digest("hex");
    const authorization = `q-sign-algorithm=sha1&q-ak=${access.secretId}&q-sign-time=${time}&q-key-time=${time}`
      + `&q-header-list=host&q-url-param-list=${query}&q-signature=${signature}`;
    const operation = { HEAD: "HeadBucket", GET: "GetBucketTagging", DELETE: "DeleteBucket" }[method];
    return request(io, "tencent:cos:" + operation, "https://" + host + "/" + (query ? "?" + query : ""), signal, {
      method, headers: { Authorization: authorization, "x-cos-security-token": access.token },
    }).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof ApiError && error.status === 409 && method === "DELETE") throw new ApiError(409);
      if (error instanceof ApiError) throw error;
      return apiFailure();
    });
  };
}
