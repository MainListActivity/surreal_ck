import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { ApiError, json, request, type CloudIO } from "./io";
import { apiFailure, CloudError } from "./types";

type SigningKey = { key: KeyObject; keyId: string; fingerprint: string; pem: string };

export function ociSigningKey(tenancy: string, user: string, privateKey: string): SigningKey {
  const bytes = Buffer.from(privateKey, "base64");
  try {
    const key = createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
      throw new CloudError("credentials_invalid");
    }
    const publicKey = createPublicKey(key).export({ format: "der", type: "spki" });
    const fingerprint = createHash("md5").update(publicKey).digest("hex").match(/../gu)?.join(":") ?? apiFailure();
    return { key, keyId: [tenancy, user, fingerprint].join("/"), fingerprint, pem: key.export({ format: "pem", type: "pkcs8" }).toString() };
  } catch {
    throw new CloudError("credentials_invalid");
  } finally {
    bytes.fill(0);
  }
}

export function ociApi(io: CloudIO, access: SigningKey, signal: AbortSignal) {
  const call = (endpoint: string, operation: string, path: string, query: Record<string, string> = {}, method = "GET", payload?: object) => {
    const url = new URL("https://" + endpoint + path);
    url.search = Object.entries(query).map(([key, value]) => encodeURIComponent(key) + "=" + encodeURIComponent(value)).join("&");
    const headers: Record<string, string> = { host: url.host, date: new Date().toUTCString() };
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(body));
      headers["x-content-sha256"] = createHash("sha256").update(body).digest("base64");
    }
    const signed = ["(request-target)", ...Object.keys(headers)];
    const canonical = ["(request-target): " + method.toLowerCase() + " " + url.pathname + url.search,
      ...Object.entries(headers).map(([key, value]) => key + ": " + value)].join("\n");
    const signature = sign("RSA-SHA256", Buffer.from(canonical), access.key).toString("base64");
    headers.authorization = 'Signature version="1",keyId="' + access.keyId + '",algorithm="rsa-sha256",headers="'
      + signed.join(" ") + '",signature="' + signature + '"';
    return request(io, "oci:" + operation, url, signal, { method, headers, body }).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof ApiError) throw error;
      return apiFailure();
    });
  };
  const body = (response: Response): Promise<unknown> => response.json().catch(() => apiFailure());
  return {
    call,
    read: async (endpoint: string, operation: string, path: string, query?: Record<string, string>, payload?: object) =>
      body(await call(endpoint, operation, path, query, payload ? "POST" : "GET", payload)),
    list: async <T extends z.ZodType>(endpoint: string, operation: string, path: string, schema: T, query: Record<string, string>) => {
      const rows: z.infer<T>[] = [];
      const pageSchema = z.array(schema);
      let page: string | undefined;
      for (let index = 0; index < 1000; index++) {
        const response = await call(endpoint, operation, path, { ...query, ...(page ? { page } : {}) });
        rows.push(...json(pageSchema, await body(response)));
        const cursor = response.headers.get("opc-next-page");
        if (cursor === null) return rows;
        if (!cursor || cursor.length > 4096 || cursor === page) apiFailure();
        page = cursor;
      }
      return apiFailure();
    },
  };
}
