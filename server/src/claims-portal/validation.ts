import { TextDecoder } from "node:util";
import { isClaimAttachmentType, isClaimNature, summarizeClaimItems, type ClaimAttachmentType, type ClaimItem } from "@surreal-ck/shared/claims-portal";
import { HttpError } from "../http-error";
import {
  ALLOWED_ATTACHMENT_MIME,
  ATTACHMENT_OFFICE_MIME_BY_EXTENSION,
  INTEREST_METHOD_SIMPLE,
  MAX_ATTACHMENT_BYTES,
} from "./constants";

export type SubmissionDraftInput = {
  claim_items?: unknown;
  principal?: unknown;
  fixed_interest?: unknown;
  rate_segments?: unknown;
  interest_start?: unknown;
  interest_end?: unknown;
  interest_method?: unknown;
  penalty?: unknown;
  statement?: unknown;
};

type ClaimAmounts = Pick<ClaimItem, "principal" | "fixed_interest" | "penalty">;

export type NormalizedSubmissionAmounts = ClaimAmounts & {
  claim_items: ClaimItem[] | null;
};

export type NormalizedDraft = NormalizedSubmissionAmounts & {
  rate_segments: Array<Record<string, unknown>> | null;
  interest_start: string | null;
  interest_end: string | null;
  interest_method: typeof INTEREST_METHOD_SIMPLE | null;
  statement: string | null;
};

function draftError(message: string): never {
  throw new HttpError(400, "claims-draft-invalid", message);
}

function optionalAmount(value: unknown, label: string): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    draftError(`${label}须填写大于或等于 0 的数字`);
  }
  return value;
}

function hasPositiveAmount({ principal, fixed_interest, penalty }: ClaimAmounts): boolean {
  return (principal ?? 0) > 0 || (fixed_interest ?? 0) > 0 || (penalty ?? 0) > 0;
}

function normalizeAmounts(input: SubmissionDraftInput, label = ""): ClaimAmounts {
  const amounts = {
    principal: optionalAmount(input.principal, `${label}本金`),
    fixed_interest: optionalAmount(input.fixed_interest, `${label}固定利息`),
    penalty: optionalAmount(input.penalty, `${label}违约金或其他费用`),
  };
  if (amounts.principal === null && hasPositiveAmount(amounts)) amounts.principal = 0;
  return amounts;
}

function optionalText(value: unknown, label: string, maxLength: number): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || value.length > maxLength) {
    draftError(`${label}须为 ${maxLength} 字以内的文本`);
  }
  return value;
}

function calendarDay(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

function optionalItemDate(value: unknown, label: string): string | null {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  return calendarDay(value) ?? draftError(`请填写有效的${label}（YYYY-MM-DD）`);
}

function normalizeRateSegments(input: unknown, label = ""): Record<string, unknown>[] | null {
  if (input == null) return null;
  if (!Array.isArray(input)) draftError(`请按列表填写${label}分段利率`);
  return input.map((segment: unknown) => {
    if (!segment || typeof segment !== "object" || Array.isArray(segment)) {
      draftError(`请检查${label}每段利率的填写格式`);
    }
    return { ...(segment as Record<string, unknown>) };
  });
}

function capRateSegments(segments: Record<string, unknown>[] | null, cutoff: string) {
  const cutoffMs = Date.parse(cutoff);
  return segments?.flatMap((segment, index) => {
    if (typeof segment.start === "string" && Date.parse(segment.start) >= cutoffMs) return [];
    if ((typeof segment.end === "string" && Date.parse(segment.end) > cutoffMs)
      || (index === segments.length - 1 && (segment.end == null || segment.end === ""))) {
      return [{ ...segment, end: cutoff }];
    }
    return [segment];
  }) ?? null;
}

function normalizeClaimItems(input: unknown, cutoff: string | null, inheritedEnd: string | null): ClaimItem[] | null {
  if (input == null) return null;
  if (!Array.isArray(input)) draftError("请按列表填写债权明细");
  if (input.length === 0) return null;
  return input.map((item: unknown, index): ClaimItem => {
    const label = `第 ${index + 1} 笔债权`;
    if (!item || typeof item !== "object" || Array.isArray(item)) draftError(`${label}的明细格式有误`);
    const fields = item as Record<string, unknown>;
    if (!isClaimNature(fields.nature)) draftError(`请选择${label}的债权性质`);
    const collateralTag = optionalText(fields.collateral_tag, `${label}担保物标签`, 256)?.trim();
    const start = optionalItemDate(fields.interest_start, `${label}计息起始日`);
    const requestedEnd = optionalItemDate(fields.interest_end, `${label}计息终止日`);
    const rate = optionalAmount(fields.annual_rate, `${label}年利率`);
    let segments = normalizeRateSegments(fields.rate_segments, label);
    let end = requestedEnd;
    if (cutoff && (requestedEnd ? requestedEnd >= cutoff : !inheritedEnd && (start || rate !== null || segments?.length))) {
      end = cutoff;
    }
    if (cutoff && (!end || end === cutoff)) segments = capRateSegments(segments, cutoff);
    return {
      ...(collateralTag && { collateral_tag: collateralTag }),
      title: optionalText(fields.title, `${label}名称`, 512)?.trim() ?? "",
      nature: fields.nature,
      ...normalizeAmounts(fields, label),
      priority_claim: optionalText(fields.priority_claim, `${label}担保或优先权说明`, 4096),
      note: optionalText(fields.note, `${label}备注`, 4096),
      ...(start && { interest_start: start }),
      ...(end && { interest_end: end }),
      ...(rate !== null && { annual_rate: rate }),
      ...(segments && { rate_segments: segments }),
    };
  });
}

function normalizeSubmissionAmounts(input: SubmissionDraftInput, cutoff: string | null, interestEnd: string | null): NormalizedSubmissionAmounts {
  const claim_items = normalizeClaimItems(input.claim_items, cutoff, interestEnd);
  const amounts = claim_items ? summarizeClaimItems(claim_items) : normalizeAmounts(input);
  if (Object.values(amounts).some((amount) => amount !== null && !Number.isFinite(amount))) {
    draftError("债权金额合计超出可处理范围，请核对后重试");
  }
  return { claim_items, ...amounts };
}

export function assertSubmissionComplete(amounts: NormalizedSubmissionAmounts): void {
  const items = amounts.claim_items;
  if (!items && !hasPositiveAmount(amounts)) {
    throw new HttpError(400, "claims-submit-incomplete", "请至少填写一项大于 0 的申报金额");
  }
  for (const [index, item] of items?.entries() ?? []) {
    const label = `第 ${index + 1} 笔债权`;
    if (!hasPositiveAmount(item)) {
      throw new HttpError(400, "claims-submit-incomplete", `${label}请至少填写一项大于 0 的金额`);
    }
    if (!item.title) {
      throw new HttpError(400, "claims-submit-incomplete", `请填写${label}的名称`);
    }
  }
}

function needsDefaultInterestEnd(input: SubmissionDraftInput): boolean {
  return (input.interest_end == null || (typeof input.interest_end === "string" && !input.interest_end.trim()))
    && (Boolean(input.interest_start) || (Array.isArray(input.rate_segments) && input.rate_segments.length > 0));
}

export function normalizeDraft(input: SubmissionDraftInput, acceptanceDate?: unknown): NormalizedDraft {
  const cutoff = calendarDay(acceptanceDate);
  let rate_segments = normalizeRateSegments(input.rate_segments);

  let interest_start: string | null = null;
  if (input.interest_start !== undefined && input.interest_start !== null) {
    if (typeof input.interest_start !== "string" || Number.isNaN(Date.parse(input.interest_start))) {
      draftError("请填写有效的计息起始日");
    }
    interest_start = input.interest_start;
  } else {
    const segmentStart = rate_segments?.[0]?.start;
    if (typeof segmentStart === "string" && Number.isFinite(Date.parse(segmentStart))) interest_start = segmentStart;
  }

  let interest_end: string | null = null;
  if (input.interest_end != null && !(typeof input.interest_end === "string" && !input.interest_end.trim())) {
    if (typeof input.interest_end !== "string" || Number.isNaN(Date.parse(input.interest_end))) {
      draftError("请填写有效的计息终止日");
    }
    interest_end = input.interest_end;
  }
  if (cutoff && (interest_end ? Date.parse(interest_end) >= Date.parse(cutoff) : needsDefaultInterestEnd(input))) {
    interest_end = cutoff;
    rate_segments = capRateSegments(rate_segments, cutoff);
  }

  if (interest_end === null) {
    const segmentEnd = rate_segments?.at(-1)?.end;
    if (typeof segmentEnd === "string" && Number.isFinite(Date.parse(segmentEnd))) interest_end = segmentEnd;
  }

  if (interest_start && interest_end && Date.parse(interest_end) <= Date.parse(interest_start)) {
    draftError("计息终止日须晚于起始日");
  }

  let interest_method: typeof INTEREST_METHOD_SIMPLE | null = null;
  if (input.interest_method !== undefined && input.interest_method !== null) {
    if (input.interest_method !== INTEREST_METHOD_SIMPLE) {
      draftError("请选择单利计息");
    }
    interest_method = INTEREST_METHOD_SIMPLE;
  }

  return {
    ...normalizeSubmissionAmounts(input, cutoff, interest_end),
    rate_segments,
    interest_start,
    interest_end,
    interest_method,
    statement: optionalText(input.statement, "申报说明", 8192),
  };
}

const attachmentMimeByExtension: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  txt: "text/plain",
  ...ATTACHMENT_OFFICE_MIME_BY_EXTENSION,
};

function attachmentMime(fileName: string, contentType: unknown): string {
  const dot = fileName.lastIndexOf(".");
  const extension = dot < 0 ? "" : fileName.slice(dot + 1).toLowerCase();
  const expectedMime = Object.hasOwn(attachmentMimeByExtension, extension) ? attachmentMimeByExtension[extension] : null;
  const suppliedMime = typeof contentType === "string" ? contentType.trim() : contentType;
  const mime = typeof suppliedMime === "string" ? suppliedMime.split(";", 1)[0].trim().toLowerCase() : suppliedMime;

  if (expectedMime && (extension === "txt" || Object.hasOwn(ATTACHMENT_OFFICE_MIME_BY_EXTENSION, extension))
      && (suppliedMime == null || suppliedMime === "" || mime === "application/octet-stream")) {
    return expectedMime;
  }
  if (extension === "csv" && (mime === "text/plain" || mime === "application/vnd.ms-excel")) {
    return "text/csv";
  }
  if (typeof mime === "string" && (ALLOWED_ATTACHMENT_MIME as readonly string[]).includes(mime)) {
    const canonical = mime === "image/jpg" ? "image/jpeg" : mime === "application/csv" ? "text/csv" : mime;
    if ((dot < 0 && canonical !== "text/plain") || expectedMime === canonical) return canonical;
  }
  throw new HttpError(400, "claims-attachment-mime-invalid", "请上传 PDF、PNG、JPEG/JPG、DOCX、XLSX、XLS、CSV 或 TXT 文件，并确认文件格式与扩展名一致");
}

export function assertPlainTextAttachment(bytes: Uint8Array): void {
  const encodings = bytes[0] === 0xff && bytes[1] === 0xfe ? ["utf-16le"]
    : bytes[0] === 0xfe && bytes[1] === 0xff ? ["utf-16be"]
      : ["utf-8", "gb18030"];
  for (const encoding of encodings) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      // TXT 没有统一魔数。按常见编码解码后，排除二进制控制字符及 PDF 文件头。
      if (!/[^\P{Cc}\t\r\n]/u.test(text) && !text.startsWith("%PDF-")) return;
    } catch { /* 尝试下一种文本编码。 */ }
  }
  throw new HttpError(400, "claims-attachment-text-invalid", "TXT 附件须为纯文本，请检查文件格式后重新上传");
}

export function assertAttachmentMeta(input: {
  attachmentType: unknown;
  fileName: unknown;
  contentType: unknown;
  byteSize: unknown;
}): {
  attachmentType: ClaimAttachmentType;
  fileName: string;
  contentType: string;
  byteSize: number;
} {
  if (!isClaimAttachmentType(input.attachmentType)) {
    throw new HttpError(400, "claims-attachment-type-invalid", "请选择附件分类");
  }
  const fileName = typeof input.fileName === "string" ? input.fileName.trim() : "";
  if (!fileName || fileName.length > 512 || /[/\\]/u.test(fileName)
      || Array.from(fileName).some((character) => character.charCodeAt(0) < 32 || character === "\x7f")) {
    throw new HttpError(400, "claims-attachment-name-invalid", "请使用 512 字以内且不含路径或控制字符的文件名");
  }
  const contentType = attachmentMime(fileName, input.contentType);
  if (typeof input.byteSize !== "number" || !Number.isSafeInteger(input.byteSize) || input.byteSize < 0) {
    throw new HttpError(400, "claims-attachment-size-invalid", "附件大小无效，请重新选择文件");
  }
  if (input.byteSize > MAX_ATTACHMENT_BYTES) {
    throw new HttpError(400, "claims-attachment-too-large", "单个附件不得超过 20MB");
  }
  return {
    attachmentType: input.attachmentType,
    fileName,
    contentType,
    byteSize: input.byteSize,
  };
}
