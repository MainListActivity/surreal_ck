import { describe, expect, test } from "bun:test";
import {
  ContractSourceSchema,
  GetDataContractResponseSchema,
  IngestionBatchSchema,
  InspectBatchRequestSchema,
  PublishBatchRequestSchema,
  SearchContentRequestSchema,
  SubmitBatchResponseSchema,
  WithdrawContentPayloadSchema,
} from ".";
import { createSyntheticJudgmentBatch, OFFICIAL_SAMPLE_METADATA } from "./fixtures";
import { validatePlatformContentBatch, validateCitationLocator, utf8ByteLength } from "./validation";

describe("platform content contract v1", () => {
  test("accepts a complete synthetic judicial document with UTF-8 citation location", async () => {
    const batch = await createSyntheticJudgmentBatch();
    expect(IngestionBatchSchema.safeParse(batch).success).toBe(true);
    const result = await validatePlatformContentBatch(batch);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("fixture should validate");
    expect(result.bodyDigests["fixture-judgment-1"]).toMatch(/^[a-f0-9]{64}$/u);
  });

  test("rejects unknown operations and self-reported actors", async () => {
    const batch = await createSyntheticJudgmentBatch();
    const unknownOperation = structuredClone(batch) as Record<string, unknown>;
    const items = (unknownOperation.items as Array<Record<string, unknown>>);
    items[0] = { ...items[0], operation: "delete" };
    const invalid = await validatePlatformContentBatch(unknownOperation);
    expect(invalid).toMatchObject({ ok: false, code: "invalid_request" });

    const forged = { ...batch, actor: { subject: "attacker" } };
    const forgedResult = await validatePlatformContentBatch(forged);
    expect(forgedResult).toMatchObject({ ok: false, code: "forged_actor" });
  });


  test("rejects wrong field types and separates business-unknown fields from missing schema fields", async () => {
    const batch = await createSyntheticJudgmentBatch();
    const wrongType = structuredClone(batch) as Record<string, unknown>;
    ((wrongType.items as Array<Record<string, unknown>>)[0]!.payload as Record<string, unknown>).document = {
      ...((wrongType.items as Array<Record<string, unknown>>)[0]!.payload as { document: unknown }).document,
      title: 42,
    };
    expect((await validatePlatformContentBatch(wrongType)).code).toBe("invalid_request");

    if (batch.items[0]!.operation !== "upsert" || batch.items[0]!.payload.kind !== "judicial_document") throw new Error("fixture kind changed");
    const unexplained = structuredClone(batch);
    if (unexplained.items[0]!.operation !== "upsert" || unexplained.items[0]!.payload.kind !== "judicial_document") throw new Error("fixture kind changed");
    unexplained.items[0]!.payload.judgment.documentType = null;
    const missing = await validatePlatformContentBatch(unexplained);
    expect(missing).toMatchObject({ ok: false, code: "required_field_missing" });
    if (!missing.ok) {
      expect(missing.issues[0]).toMatchObject({ fieldPath: "judgment.documentType" });
    }

    const businessUnknown = structuredClone(batch);
    if (businessUnknown.items[0]!.operation !== "upsert" || businessUnknown.items[0]!.payload.kind !== "judicial_document") throw new Error("fixture kind changed");
    businessUnknown.items[0]!.payload.judgment.documentType = null;
    businessUnknown.items[0]!.payload.document.fieldIssues.push({
      path: "judgment.documentType",
      code: "unknown",
      severity: "warning",
      message: "来源未标明文书类型",
    });
    expect((await validatePlatformContentBatch(businessUnknown)).ok).toBe(true);
  });

  test("date and timestamp precision are distinct contract types", async () => {
    const batch = await createSyntheticJudgmentBatch();
    if (batch.items[0]!.operation !== "upsert") throw new Error("fixture operation changed");

    const dateAsTimestamp = structuredClone(batch);
    if (dateAsTimestamp.items[0]!.operation !== "upsert") throw new Error("fixture operation changed");
    dateAsTimestamp.items[0]!.payload.source.fetchedAt = "2026-09-01";
    expect((await validatePlatformContentBatch(dateAsTimestamp)).ok).toBe(false);

    const timestampAsDate = structuredClone(batch);
    if (timestampAsDate.items[0]!.operation !== "upsert" || timestampAsDate.items[0]!.payload.kind !== "judicial_document") throw new Error("fixture kind changed");
    timestampAsDate.items[0]!.payload.judgment.decidedOn = "2026-09-01T12:00:00Z";
    expect((await validatePlatformContentBatch(timestampAsDate)).ok).toBe(false);

    const invalidCalendarDate = structuredClone(batch);
    if (invalidCalendarDate.items[0]!.operation !== "upsert" || invalidCalendarDate.items[0]!.payload.kind !== "judicial_document") throw new Error("fixture kind changed");
    invalidCalendarDate.items[0]!.payload.judgment.decidedOn = "2026-02-30";
    expect((await validatePlatformContentBatch(invalidCalendarDate)).ok).toBe(false);
  });

  test("distinguishes body/evidence/request limits", async () => {
    const batch = await createSyntheticJudgmentBatch();
    const bodyTooLarge = structuredClone(batch);
    bodyTooLarge.items[0].payload.document.bodyText = "界".repeat(8);
    const bodyResult = await validatePlatformContentBatch(bodyTooLarge, { maxBodyTextBytes: 4 });
    expect(bodyResult).toMatchObject({ ok: false, code: "payload_too_large" });

    const evidenceTooLarge = structuredClone(batch);
    evidenceTooLarge.items[0].payload.document.evidence[0].text = "证".repeat(8);
    const evidenceResult = await validatePlatformContentBatch(evidenceTooLarge, { maxEvidenceTextBytes: 4 });
    expect(evidenceResult).toMatchObject({ ok: false, code: "payload_too_large" });

    const requestResult = await validatePlatformContentBatch(batch, { maxRequestBytes: 32 });
    expect(requestResult).toMatchObject({ ok: false, code: "payload_too_large" });
  });

  test("rejects stale or split UTF-8 locators and accepts exact repeated-text positions", async () => {
    const batch = await createSyntheticJudgmentBatch();
    const entry = batch.items[0];
    if (entry.operation !== "upsert") throw new Error("fixture operation changed");
    const citation = entry.payload.judgment.citations[0];
    expect(await validateCitationLocator(entry.payload.document.bodyText, citation)).toBeNull();

    const split = { ...citation, locator: { ...citation.locator, start: citation.locator.start + 1 } };
    expect((await validateCitationLocator(entry.payload.document.bodyText, split))?.code).toBe("locator_mismatch");

    const repeatedBody = "相同引文。相同引文。";
    const repeated = "相同引文";
    const firstStart = utf8ByteLength("");
    const secondStart = utf8ByteLength("相同引文。");
    const digest = await (await import("./validation")).sha256Hex(repeatedBody);
    expect(
      await validateCitationLocator(repeatedBody, {
        quotedText: repeated,
        locator: { start: firstStart, end: firstStart + utf8ByteLength(repeated), bodyDigest: digest },
      }),
    ).toBeNull();
    expect(
      await validateCitationLocator(repeatedBody, {
        quotedText: repeated,
        locator: { start: secondStart, end: secondStart + utf8ByteLength(repeated), bodyDigest: digest },
      }),
    ).toBeNull();
  });


  test("same case number may appear on distinct judicial documents without collapsing entry identity", async () => {
    const batch = await createSyntheticJudgmentBatch();
    const first = batch.items[0]!;
    if (first.operation !== "upsert" || first.payload.kind !== "judicial_document") throw new Error("fixture kind changed");
    const second = structuredClone(first);
    second.entryKey = "fixture-judgment-same-number-2";
    second.payload.source.recordKey = "judgment-same-number-2";
    second.payload.document.title = "同号不同文书（契约测试）";
    batch.idempotencyKey = "contract-same-case-number-documents";
    batch.items = [first, second];

    const result = await validatePlatformContentBatch(batch);
    expect(result.ok).toBe(true);
    expect(new Set(batch.items.map((item) => item.entryKey)).size).toBe(2);
    expect(batch.items.every((item) => item.operation === "upsert" && item.payload.kind === "judicial_document" && item.payload.judgment.caseNumber === first.payload.judgment.caseNumber)).toBe(true);
  });

  test("withdraw and restore carry no document and require a target", () => {
    expect(
      WithdrawContentPayloadSchema.safeParse({
        target: { itemId: "item-1", expectedVersionId: "version-1", expectedPublicationRevision: 2 },
        reason: "来源许可撤回",
        evidenceRefs: ["evidence-1"],
      }).success,
    ).toBe(true);
    expect(
      WithdrawContentPayloadSchema.safeParse({ reason: "missing target", evidenceRefs: [] }).success,
    ).toBe(false);
  });


  test("freezes contract version and labels synthetic versus official sample completeness honestly", async () => {
    const batch = await createSyntheticJudgmentBatch();
    expect(batch.contractVersion).toBe("1");
    const first = batch.items[0]!;
    if (first.operation !== "upsert") throw new Error("fixture operation changed");
    expect(first.payload.document.processing.methods).toContain("synthetic-fixture");
    expect(OFFICIAL_SAMPLE_METADATA.evidenceStatus).toBe("official_html_read_without_local_snapshot");
    expect(OFFICIAL_SAMPLE_METADATA.bodyIncluded).toBe(false);
  });

  test("parses the five tool envelopes with stable pagination fields", () => {
    expect(SearchContentRequestSchema.parse({ limit: 10, cursor: null }).limit).toBe(10);
    expect(InspectBatchRequestSchema.parse({ batchId: "batch-1", limit: 10 }).limit).toBe(10);
    expect(PublishBatchRequestSchema.parse({ batchId: "batch-1", validationRevision: 1, entryKeys: ["entry-1"], idempotencyKey: "pub-1" }).batchId).toBe("batch-1");
    expect(
      SubmitBatchResponseSchema.parse({
        batchId: "batch-1",
        receivedAt: "2026-09-01T12:00:00Z",
        status: "received",
        entries: [{ entryKey: "entry-1", status: "accepted", issues: [] }],
      }).status,
    ).toBe("received");
    expect(
      GetDataContractResponseSchema.parse({
        contractVersion: "1",
        operations: ["get_data_contract", "search_content", "submit_batch", "inspect_batch", "publish_batch"],
        limits: { maxBatchItems: 50, maxRequestBytes: 5242880, maxBodyTextBytes: 2097152, maxEvidenceTextBytes: 524288 },
        errorCodes: ["invalid_request"],
        sources: [],
        sourceNextCursor: null,
        examples: ["submit_batch"],
      }).contractVersion,
    ).toBe("1");
  });

  test("contract source vocabulary accepts customer actions and still rejects unknown verbs", () => {
    const source = {
      sourceKey: "flk.example.cn",
      label: "官方法规发布",
      status: "active",
      allowedActions: ["submit", "publish", "browse", "search", "read", "cite", "export", "research", "generate"],
    };
    expect(ContractSourceSchema.safeParse(source).success).toBe(true);
    expect(ContractSourceSchema.safeParse({ ...source, allowedActions: ["submit", "delete"] }).success).toBe(false);
    expect(ContractSourceSchema.safeParse({ ...source, allowedActions: ["submit", "read", "read"] }).success).toBe(true);
  });
});
