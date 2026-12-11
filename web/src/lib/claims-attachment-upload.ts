// No browser storage: repeatable even after reload, in another tab or with storage disabled.
// Scope with the original invitation, NOT the short-lived verified session or mutable draft ID.
export async function claimUploadKey(slug: string, invitation: string, type: string, file: File): Promise<string> {
  const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
  const utf8 = new TextEncoder();
  const digest = hex(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
  const key = await crypto.subtle.importKey("raw", utf8.encode(invitation), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, utf8.encode(JSON.stringify(["claims-attachment-v1", slug, type, file.name, digest]))));
}

// An ambiguous transport reply, accepted/pending operation or stale list is not confirmation.
export function confirmedClaimAttachment(id: unknown, visible: readonly { id: string | null }[]): id is string {
  return typeof id === "string" && id.length > 0 && visible.some(row => row.id === id);
}
