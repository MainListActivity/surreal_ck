import { describe, expect, test } from "bun:test";
import { HttpError } from "../http-error";
import { MAX_ATTACHMENT_BYTES } from "./constants";
import { assertAttachmentMeta, assertPlainTextAttachment, normalizeDraft } from "./validation";

describe("claims-portal validation", () => {
  test("normalizeDraft 拒绝非法 interest_method 与颠倒日期", () => {
    expect(() => normalizeDraft({ interest_method: "compound" })).toThrow(HttpError);
    expect(() =>
      normalizeDraft({
        interest_start: "2024-07-01T00:00:00.000Z",
        interest_end: "2024-01-01T00:00:00.000Z",
      }),
    ).toThrow(HttpError);
    expect(normalizeDraft({ principal: 100, interest_method: "simple" }).principal).toBe(100);
  });

  test("附件类型 / MIME / 大小超限拒绝", () => {
    expect(() =>
      assertAttachmentMeta({
        attachmentType: "unknown",
        fileName: "a.pdf",
        contentType: "application/pdf",
        byteSize: 10,
      }),
    ).toThrow(HttpError);

    expect(() =>
      assertAttachmentMeta({
        attachmentType: "contract",
        fileName: "a.bin",
        contentType: "application/octet-stream",
        byteSize: 10,
      }),
    ).toThrow(HttpError);

    expect(() =>
      assertAttachmentMeta({
        attachmentType: "contract",
        fileName: "a.pdf",
        contentType: "application/pdf",
        byteSize: MAX_ATTACHMENT_BYTES + 1,
      }),
    ).toThrow(HttpError);

    expect(
      assertAttachmentMeta({
        attachmentType: "judgment",
        fileName: "j.pdf",
        contentType: "application/pdf",
        byteSize: 100,
      }).attachmentType,
    ).toBe("judgment");
  });

  test("按允许的扩展名回退，归一化 CSV 和 JPEG MIME", () => {
    const csv = "text/csv";
    for (const [fileName, contentType, expected] of [
      ["材料.DOCX", "", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["明细.XLSX", "application/octet-stream", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["旧明细.xls", undefined, "application/vnd.ms-excel"],
      ["明细.CSV", "text/plain; charset=UTF-8", csv],
      ["明细.csv", "application/vnd.ms-excel", csv],
      ["明细.csv", "application/csv", csv],
      ["回单.JPG", "image/jpg", "image/jpeg"],
      ["情况说明.TXT", "text/plain; charset=UTF-8", "text/plain"],
      ["情况说明.txt", "application/octet-stream", "text/plain"],
    ] as const) {
      expect(assertAttachmentMeta({ attachmentType: "invoice", fileName, contentType, byteSize: 10 }))
        .toMatchObject({ attachmentType: "invoice", fileName, contentType: expected });
    }
  });

  test("回退拒绝不支持的扩展名、明确不符的 MIME 与伪装路径", () => {
    const attachment = { attachmentType: "other", byteSize: 1 };
    for (const [fileName, contentType] of [
      ["明细.xlsx.html", "application/octet-stream"],
      ["明细.xlsx", "text/html"],
      ["明细.csv", "application/pdf"],
      ["明细.txt", "application/pdf"],
      ["明细.txt.html", "text/plain"],
      ["无扩展名", "text/plain"],
      ["回单.pdf", "application/octet-stream"],
    ]) {
      expect(() => assertAttachmentMeta({ ...attachment, fileName, contentType }))
        .toThrow("请上传 PDF、PNG、JPEG/JPG、DOCX、XLSX、XLS、CSV 或 TXT 文件");
    }
    expect(() => assertAttachmentMeta({ ...attachment, fileName: "../明细.csv", contentType: "" }))
      .toThrow("请使用 512 字以内且不含路径或控制字符的文件名");
  });

  test("TXT 内容接受中文及换行，拒绝二进制伪装和超限附件", () => {
    const encoder = new TextEncoder();
    expect(() => assertPlainTextAttachment(encoder.encode("情况说明\r\n测试\t材料"))).not.toThrow();
    expect(() => assertPlainTextAttachment(new Uint8Array([0xff, 0xfe, 0x2d, 0x4e]))).not.toThrow();
    for (const bytes of [new Uint8Array([0x50, 0x4b, 3, 4]), new Uint8Array([0]), encoder.encode("%PDF-1.7")]) {
      expect(() => assertPlainTextAttachment(bytes)).toThrow("TXT 附件须为纯文本");
    }
    expect(() => assertAttachmentMeta({
      attachmentType: "other", fileName: "情况说明.txt", contentType: "text/plain", byteSize: MAX_ATTACHMENT_BYTES + 1,
    })).toThrow("单个附件不得超过 20MB");
  });

  test("多笔债权按明细汇总，保留未填固定利息与显式的零", () => {
    const draft = normalizeDraft({
      principal: 10000,
      fixed_interest: 20,
      penalty: 50,
      claim_items: [
        { title: " 货款 ", nature: "ordinary", principal: 10.1 },
        { title: "工程款", nature: "construction_priority", principal: 20.2, penalty: 0, priority_claim: "工程价款" },
      ],
    });
    expect(draft).toMatchObject({
      principal: 30.3, fixed_interest: null, penalty: 0, rate_segments: null,
      claim_items: [{ title: "货款" }, { priority_claim: "工程价款" }],
    });
    expect(normalizeDraft({ principal: 100, fixed_interest: 20, penalty: 10 }))
      .toMatchObject({ claim_items: null, principal: 100, fixed_interest: 20, penalty: 10 });
    expect(() => normalizeDraft({ claim_items: [{ title: "税款", nature: "tax", fixed_interest: -1 }] }))
      .toThrow("第 1 笔债权固定利息须填写大于或等于 0 的数字");
    expect(() => normalizeDraft({ claim_items: [{ title: "税款", nature: "unknown" }] }))
      .toThrow("请选择第 1 笔债权的债权性质");
  });

  test("申报明细接受劣后债权枚举并保留审核所需的原值", () => {
    expect(normalizeDraft({ claim_items: [{ title: "补充款项", nature: "subordinated", principal: 50 }] }))
      .toMatchObject({ principal: 50, claim_items: [{ nature: "subordinated", principal: 50 }] });
  });

  test("纯固定利息、纯违约金的空本金按 0 汇总，全空明细仍可暂存", () => {
    const draft = normalizeDraft({ claim_items: [
      { title: "逾期利息", nature: "ordinary", fixed_interest: 10.25 },
      { title: "违约金", nature: "ordinary", penalty: 5 },
      { title: "待录入", nature: "ordinary" },
    ] });
    expect(draft).toMatchObject({
      principal: 0, fixed_interest: 10.25, penalty: 5,
      claim_items: [{ principal: 0 }, { principal: 0 }, { principal: null }],
    });
  });
});

test("留空的止息日以有效受理日规范化，显式终止日优先", () => {
  expect(normalizeDraft({ interest_start: "2025-01-01", interest_end: " " }, "2025-03-01").interest_end).toBe("2025-03-01");
  expect(normalizeDraft({ interest_start: "2025-01-01" }, "2025-02-30").interest_end).toBeNull();
  expect(normalizeDraft({ interest_start: "2025-01-01", interest_end: "2025-02-01" }, "2025-03-01").interest_end).toBe("2025-02-01");
  const rate_segments = [
    { start: "2025-01-01", end: "2025-02-01", annual_rate: 0.05 },
    { start: "2025-02-01", end: "2025-04-01", annual_rate: 0.06 },
    { start: "2025-04-01", end: "2025-05-01", annual_rate: 0.07 },
  ];
  expect(normalizeDraft({ rate_segments }, "2025-03-01")).toMatchObject({
    interest_start: "2025-01-01", interest_end: "2025-03-01",
    rate_segments: [rate_segments[0], { ...rate_segments[1], end: "2025-03-01" }],
  });
});

test("逐笔计息保留明细覆盖，按受理日裁切并允许沿用主单条件", () => {
  const claim = { title: "测试借款", nature: "secured", principal: 100 };
  const item = { ...claim, interest_start: "2024-01-01", interest_end: "2024-08-01", annual_rate: 0,
    rate_segments: [{ start: "2024-01-01", end: "2024-08-01", annual_rate: 0.05 }] };
  const draft = normalizeDraft({ interest_start: "2024-01-01", interest_end: "2024-08-01T00:00:00Z",
    claim_items: [item, { ...claim, interest_end: "", interest_start: "2024-02-01" }, claim] }, "2024-06-01");
  expect(draft.interest_end).toBe("2024-06-01");
  expect(draft.claim_items).toMatchObject([
    { ...item, interest_end: "2024-06-01", rate_segments: [{ ...item.rate_segments[0], end: "2024-06-01" }] },
    { title: claim.title, interest_start: "2024-02-01" }, { title: claim.title },
  ]);
  expect(draft.claim_items?.[1]).not.toHaveProperty("interest_end");
  expect(draft.claim_items?.[2]).not.toHaveProperty("annual_rate");
  expect(normalizeDraft({ claim_items: [{ ...claim, interest_start: "2024-02-01", interest_end: " " }] }, "2024-06-01")
    .claim_items?.[0]?.interest_end).toBe("2024-06-01");
  expect(item.rate_segments[0]?.end).toBe("2024-08-01");
});

test("不合法的逐笔计息输入可定位至具体明细", () => {
  const claim = { title: "测试借款", nature: "ordinary", principal: 100 };
  for (const [fields, label] of [
    [{ interest_start: "2025-02-29" }, "计息起始日"],
    [{ interest_end: "2024-03-01T00:00:00Z" }, "计息终止日"],
    [{ annual_rate: -0.01 }, "年利率"],
    [{ annual_rate: Number.POSITIVE_INFINITY }, "年利率"],
    [{ rate_segments: "{}" }, "分段利率"],
    [{ rate_segments: [[]] }, "每段利率"],
  ] as const) {
    expect(() => normalizeDraft({ claim_items: [claim, { ...claim, ...fields }] }))
      .toThrow(new RegExp(`第 2 笔债权${label}`, "u"));
  }
});
