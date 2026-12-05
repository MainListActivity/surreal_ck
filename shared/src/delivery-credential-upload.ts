import { Encrypter } from "age-encryption";
import { deliveryUploadPaths, type DeliveryUploadTicket } from "./delivery-order";

export class DeliveryUploadError extends Error {
  constructor(readonly status: number) {
    super(`交付服务拒绝了凭证上传（${status}）`);
  }
}

/** 在浏览器内用交付服务给出的 age X25519 公钥加密凭证；明文不离开浏览器。 */
export async function encryptCredential(recipient: string, fields: Record<string, string>): Promise<Uint8Array> {
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  return encrypter.encrypt(JSON.stringify(fields));
}

/** 直接向交付服务提交密文；主应用只签发一次性上传令牌，不经手凭证。 */
export async function submitCredential(
  ticket: DeliveryUploadTicket,
  fields: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const headers = { Authorization: `Bearer ${ticket.token}` };
  const recipientResponse = await fetchImpl(new URL(deliveryUploadPaths.recipient(ticket.orderId, ticket.credentialId), ticket.url), {
    method: "POST", headers,
  });
  if (!recipientResponse.ok) throw new DeliveryUploadError(recipientResponse.status);
  const { recipient } = await recipientResponse.json() as { recipient: string };
  const ciphertext = await encryptCredential(recipient, fields);
  const upload = await fetchImpl(new URL(deliveryUploadPaths.ciphertext(ticket.orderId, ticket.credentialId), ticket.url), {
    method: "PUT", headers: { ...headers, "Content-Type": "application/octet-stream" }, body: new Uint8Array(ciphertext),
  });
  if (!upload.ok) throw new DeliveryUploadError(upload.status);
}
