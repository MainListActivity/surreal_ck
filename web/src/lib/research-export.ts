import { researchRuntime } from "./i18n/research-runtime";
/**
 * LCA09 研究报告导出：仅包含当前可展示的引用信息。
 *
 * 导出在前端完成，不重新读取或嵌入锁定正文（不发起任何平台内容请求）；
 * 引用按当前权限状态分级呈现：可核验 → 版本/定位/哈希/时间；锁定 → 摘录按
 * 服务端判定（捕获依据 ∧ 当前展示许可）保留、全文注明锁定；墓碑（撤回/许可
 * 终止/删除）→ 只显示 tombstone 与原因类别；不可核验 → 说明原因。
 * 此前已合法交付的本地导出不宣称远程回收。
 */
import { aiZh, type AiMessages } from "./i18n/ai.zh";
import type { CitationStatusEntry } from "@surreal-ck/shared";
import type { ResourceCitationDTO } from "@surreal-ck/shared";
import { citationProbeKey } from "./citation-status";
import { researchCitationHref } from "./research-citation";

export type ReportExportInput = {
  workspaceSlug: string | null;
  question: string;
  citationReasons?: AiMessages["citationReason"];
  /** 报告原文（用户成果，原样导出，不重写）。 */
  answerText: string;
  citations: ResourceCitationDTO[];
  /** versionPublicId → 当前权限状态（loadCitationStatuses 结果）。 */
  statuses: Map<string, CitationStatusEntry>;
  /** 引用捕获时间（报告消息或资源的可用时间戳）；缺失时省略该行。 */
  capturedAt?: string;
  exportedAt: string;
};

export function buildReportMarkdown(input: ReportExportInput): string {
  const copy = researchRuntime();
  const reasons = input.citationReasons ?? aiZh.citationReason;
  const lines: string[] = [];
  lines.push(copy.reportTitle);
  lines.push("");
  lines.push(copy.question(input.question));
  lines.push(copy.exportedAt(input.exportedAt));
  lines.push(copy.exportNotice);
  lines.push("");
  lines.push(copy.original);
  lines.push("");
  lines.push(input.answerText);
  lines.push("");
  lines.push(copy.references);
  lines.push("");

  if (input.citations.length === 0) {
    lines.push(copy.none);
    return lines.join("\n");
  }

  for (const citation of input.citations) {
    const platform = citation.platformContent;
    const status = platform?.versionPublicId
      ? input.statuses.get(citationProbeKey({ versionPublicId: platform.versionPublicId, captureEntitlementRevision: platform.entitlementRevision }))
      : undefined;
    if (!platform) {
      // 工作区资料引用：按其原有 workspace 权限继续可用。
      lines.push(`### [${citation.index}] ${citation.title}`);
      lines.push("");
      lines.push(copy.workspaceSource);
      appendExcerpt(lines, citation);
      continue;
    }
    lines.push(`### [${citation.index}] ${citation.title}`);
    lines.push("");
    if (!platform.versionPublicId) {
      lines.push(copy.incompleteReference);
      continue;
    }
    if (!status) {
      lines.push(copy.unknownAccess);
      continue;
    }
    const capturedLine = input.capturedAt ? copy.captureDate(input.capturedAt) : "";
    if (status.state === "verifiable") {
      lines.push(copy.verified(capturedLine));
      lines.push(copy.version(platform.versionPublicId));
      if (platform.locator) {
        lines.push(copy.location(platform.locator.start, platform.locator.end, platform.locator.bodyDigest));
      }
      if (platform.quoteSha256) lines.push(copy.excerptHash(platform.quoteSha256));
      if (platform.entitlementRevision) lines.push(copy.revision(platform.entitlementRevision));
      const href = researchCitationHref(input.workspaceSlug, citation);
      if (href) lines.push(copy.fullText(href));
      appendDisplayableExcerpt(lines, citation, status, copy.noExcerpt);
    } else if (status.state === "locked") {
      lines.push(copy.locked(capturedLine, reasons[status.reason ?? "unknown"]));
      if (platform.versionPublicId) lines.push(copy.capturedVersion(platform.versionPublicId));
      appendDisplayableExcerpt(lines, citation, status, copy.retention);
      if (status.excerptDisplayable) {
        lines.push(copy.retained);
      }
    } else if (status.state === "tombstoned") {
      lines.push(copy.unavailable(capturedLine, reasons[status.reason ?? "unknown"]));
      lines.push(copy.withdrawn);
    } else {
      lines.push(copy.unverified(capturedLine, reasons[status.reason ?? "unknown"]));
      lines.push(copy.recheck);
    }
  }
  return lines.join("\n");
}

/** 摘录只在服务端判定可展示（捕获依据 ∧ 当前留存展示约束）时进入导出。 */
function appendDisplayableExcerpt(
  lines: string[],
  citation: ResourceCitationDTO,
  status: CitationStatusEntry,
  hiddenNote: string,
): void {
  if (!status.excerptDisplayable) {
    lines.push(`- ${hiddenNote}`);
    return;
  }
  appendExcerpt(lines, citation);
}

function appendExcerpt(lines: string[], citation: ResourceCitationDTO): void {
  const excerpt = citation.evidence?.[0]?.text;
  if (!excerpt) return;
  lines.push("");
  lines.push("> " + excerpt.replaceAll("\n", "\n> "));
}

/** 触发浏览器下载；导出在本地完成，服务端不留存。 */
export function downloadReportMarkdown(filename: string, markdown: string): void {
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
