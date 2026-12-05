import { createHash, createHmac } from "node:crypto";
import { ApiError, request, type CloudIO } from "./io";
import { apiFailure } from "./types";

export type HuaweiAccess = { accessKey: string; secretKey: string; token?: string };

const algorithm = "SDK-HMAC-SHA256";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const uriEncode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/gu, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase());

function safeRequest(io: CloudIO, operation: string, url: URL, signal: AbortSignal, init: RequestInit) {
  return request(io, "huawei:" + operation, url, signal, init).catch((error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof ApiError) throw error;
    return apiFailure();
  });
}

export function huaweiApi(io: CloudIO, access: HuaweiAccess, region: string, signal: AbortSignal, project?: string) {
  return async function call(service: "sts" | "iam" | "ecs" | "vpc" | "ims" | "evs", operation: string, path: string,
    method = "GET", payload?: object): Promise<unknown> {
    const host = service === "iam" ? "iam.myhuaweicloud.com" : service + "." + region + ".myhuaweicloud.com";
    const url = new URL("https://" + host + path);
    const date = new Date().toISOString().replace(/[-:]|\.\d{3}/gu, "");
    const body = payload ? JSON.stringify(payload) : "";
    const headers: Record<string, string> = { host, "x-sdk-date": date, "content-type": "application/json" };
    if (access.token) headers["x-security-token"] = access.token;
    if (project && service !== "sts" && service !== "iam") headers["x-project-id"] = project;

    // API Gateway 使用排序后的 RFC 3986 查询参数、带末尾斜杠的路径和小写请求头。
    const keys = Object.keys(headers).sort();
    const signed = keys.join(";");
    const canonicalPath = url.pathname.split("/").map(segment => uriEncode(decodeURIComponent(segment))).join("/");
    const canonicalQuery = [...url.searchParams].map(([key, value]) => uriEncode(key) + "=" + uriEncode(value)).sort().join("&");
    const canonical = [
      method, canonicalPath.endsWith("/") ? canonicalPath : canonicalPath + "/", canonicalQuery,
      keys.map(key => key + ":" + headers[key] + "\n").join(""), signed, sha256(body),
    ].join("\n");
    const signature = createHmac("sha256", access.secretKey).update([algorithm, date, sha256(canonical)].join("\n")).digest("hex");
    headers.authorization = algorithm + " Access=" + access.accessKey + ", SignedHeaders=" + signed + ", Signature=" + signature;

    const response = await safeRequest(io, operation, url, signal, { method, headers, body: payload ? body : undefined });
    if (response.status === 204) return undefined;
    return response.json().catch(() => apiFailure());
  };
}

export function huaweiBucket(io: CloudIO, access: HuaweiAccess & { token: string }, region: string, bucket: string, signal: AbortSignal) {
  return (method: "HEAD" | "GET" | "DELETE", tagging = false) => {
    const date = new Date().toUTCString();
    const query = tagging ? "?tagging" : "";
    const url = new URL("https://" + bucket + ".obs." + region + ".myhuaweicloud.com/" + query);
    // OBS 虚拟主机请求的签名资源仍包含桶名，临时凭证通过 x-obs-security-token 传递。
    const canonical = [method, "", "", date, "x-obs-security-token:" + access.token, "/" + bucket + "/" + query].join("\n");
    const signature = createHmac("sha1", access.secretKey).update(canonical).digest("base64");
    return safeRequest(io, tagging ? "obs:tags" : "obs:" + method.toLowerCase(), url, signal, {
      method, headers: { date, authorization: "OBS " + access.accessKey + ":" + signature, "x-obs-security-token": access.token },
    });
  };
}
