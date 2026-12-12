/** Synthetic double for route/unit tests; the restart suite runs the fork. */
export function memoryAttachmentQueries(store: { attachments: Record<string, unknown>[] }) {
  const intents = new Map<string, Record<string, unknown>>();
  return (sql: string, vars: Record<string, unknown>) => {
      if (sql.includes("INFO FOR TABLE claim_upload_intent")) return [{ fields: { sha256: true, writer: true, write_until: true }, indexes: { claims_upload_due: true } }];
      if (sql.includes("count() AS total FROM claim_upload_intent")) return [[{ total: 0 }]];
      if (sql.includes("CREATE $intent SET")) {
        const id = String(vars.intent);
        if (!intents.has(id)) intents.set(id, { id, attachment_id: String(vars.attachment), submission_id: String(vars.submission),
          attachment_type: vars.attachmentType, file_name: vars.fileName, content_type: vars.contentType, byte_size: vars.byteSize,
          storage_key: vars.storageKey, sha256: vars.digest, writer: vars.writer, state: "pending" });
        return [[]];
      }
      if (sql.includes("CREATE $attachment SET")) {
        const i = intents.get(String(vars.intent))!;
        if (i.state !== "ready") { store.attachments.push({ ...i, id: i.attachment_id, uploaded_at: new Date().toISOString() }); i.state = "ready"; }
        return [[]];
      }
      if (sql.startsWith("SELECT * FROM $intent")) return [[intents.get(String(vars.intent))].filter(Boolean)];
      if (sql.startsWith("SELECT * FROM $attachment")) return [store.attachments.filter(r => String(r.id) === String(vars.attachment))];
    return undefined;
  };
}
