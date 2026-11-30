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

export type NormalizedDraft = {
  claim_items: ClaimItem[] | null;
  principal: number | null;
  fixed_interest: number | null;
  rate_segments: Array<Record<string, unknown>> | null;
  interest_start: string | null;
  interest_end: string | null;
  interest_method: typeof INTEREST_METHOD_SIMPLE | null;
  penalty: number | null;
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

function optionalText(value: unknown, label: string, maxLength: number): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || value.length > maxLength) {
    draftError(`${label}须为 ${maxLength} 字以内的文本`);
  }
  return value;
}

function normalizeClaimItems(input: unknown): ClaimItem[] | null {
  if (input == null) return null;
  if (!Array.isArray(input)) draftError("请按列表填写债权明细");
  if (input.length === 0) return null;
  return input.map((item: unknown, index): ClaimItem => {
    const label = `第 ${index + 1} 笔债权`;
    if (!item || typeof item !== "object" || Array.isArray(item)) draftError(`${label}的明细格式有误`);
    const fields = item as Record<string, unknown>;
    if (!isClaimNature(fields.nature)) draftError(`请选择${label}的债权性质`);
    return {
      title: optionalText(fields.title, `${label}名称`, 512)?.trim() ?? "",
      nature: fields.nature,
      principal: optionalAmount(fields.principal, `${label}本金`),
      fixed_interest: optionalAmount(fields.fixed_interest, `${label}固定利息`),
      penalty: optionalAmount(fields.penalty, `${label}违约金或其他费用`),
      priority_claim: optionalText(fields.priority_claim, `${label}担保或优先权说明`, 4096),
      note: optionalText(fields.note, `${label}备注`, 4096),
    };
  });
}

export function normalizeDraft(input: SubmissionDraftInput): NormalizedDraft {
  const claim_items = normalizeClaimItems(input.claim_items);
  const amounts = claim_items ? summarizeClaimItems(claim_items) : {
    principal: optionalAmount(input.principal, "本金"),
    fixed_interest: optionalAmount(input.fixed_interest, "固定利息"),
    penalty: optionalAmount(input.penalty, "违约金或其他费用"),
  };
  if (Object.values(amounts).some((amount) => amount !== null && !Number.isFinite(amount))) {
    draftError("债权金额合计超出可处理范围，请核对后重试");
  }

  let rate_segments: Array<Record<string, unknown>> | null = null;
  if (input.rate_segments !== undefined && input.rate_segments !== null) {
    if (!Array.isArray(input.rate_segments)) {
      draftError("请按列表填写分段利率");
    }
    rate_segments = input.rate_segments.map((segment) => {
      if (!segment || typeof segment !== "object" || Array.isArray(segment)) {
        draftError("请检查每段利率的填写格式");
      }
      return { ...(segment as Record<string, unknown>) };
    });
  }

  let interest_start: string | null = null;
  if (input.interest_start !== undefined && input.interest_start !== null) {
    if (typeof input.interest_start !== "string" || Number.isNaN(Date.parse(input.interest_start))) {
      draftError("请填写有效的计息起始日");
    }
    interest_start = input.interest_start;
  }

  let interest_end: string | null = null;
  if (input.interest_end !== undefined && input.interest_end !== null) {
    if (typeof input.interest_end !== "string" || Number.isNaN(Date.parse(input.interest_end))) {
      draftError("请填写有效的计息终止日");
    }
    interest_end = input.interest_end;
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
    claim_items,
    ...amounts,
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
  ...ATTACHMENT_OFFICE_MIME_BY_EXTENSION,
};

function attachmentMime(fileName: string, contentType: unknown): string {
  const dot = fileName.lastIndexOf(".");
  const extension = dot < 0 ? "" : fileName.slice(dot + 1).toLowerCase();
  const expectedMime = Object.hasOwn(attachmentMimeByExtension, extension) ? attachmentMimeByExtension[extension] : null;
  const suppliedMime = typeof contentType === "string" ? contentType.trim() : contentType;
  const mime = typeof suppliedMime === "string" ? suppliedMime.split(";", 1)[0].trim().toLowerCase() : suppliedMime;

  if (expectedMime && Object.hasOwn(ATTACHMENT_OFFICE_MIME_BY_EXTENSION, extension)
      && (suppliedMime == null || suppliedMime === "" || mime === "application/octet-stream")) {
    return expectedMime;
  }
  if (extension === "csv" && (mime === "text/plain" || mime === "application/vnd.ms-excel")) {
    return "text/csv";
  }
  if (typeof mime === "string" && (ALLOWED_ATTACHMENT_MIME as readonly string[]).includes(mime)) {
    const canonical = mime === "image/jpg" ? "image/jpeg" : mime === "application/csv" ? "text/csv" : mime;
    if (dot < 0 || expectedMime === canonical) return canonical;
  }
  throw new HttpError(400, "claims-attachment-mime-invalid", "请上传 PDF、PNG、JPEG/JPG、DOCX、XLSX、XLS 或 CSV 文件，并确认文件格式与扩展名一致");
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
