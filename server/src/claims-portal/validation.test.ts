import { describe, expect, test } from "bun:test";
import { HttpError } from "../http-error";
import { MAX_ATTACHMENT_BYTES } from "./constants";
import { assertAttachmentMeta, normalizeDraft } from "./validation";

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
      ["明细.txt", "text/plain"],
      ["回单.pdf", "application/octet-stream"],
    ]) {
      expect(() => assertAttachmentMeta({ ...attachment, fileName, contentType }))
        .toThrow("请上传 PDF、PNG、JPEG/JPG、DOCX、XLSX、XLS 或 CSV 文件");
    }
    expect(() => assertAttachmentMeta({ ...attachment, fileName: "../明细.csv", contentType: "" }))
      .toThrow("请使用 512 字以内且不含路径或控制字符的文件名");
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
