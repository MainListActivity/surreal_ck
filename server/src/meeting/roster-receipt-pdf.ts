import { archivedBallotText, ballotExclusionMessages, formatVoterStandingEn, formatVoterStandingZh } from "@surreal-ck/shared/roster-meeting-voting";
import { fileURLToPath } from "node:url";
import { documentTime, formatBeijingTime } from "@surreal-ck/shared/date-format";
import PDFDocument from "pdfkit";
import type { receipt } from "./roster-votes";
import type { EvidenceEvent } from "./evidence-ledger";

const font = fileURLToPath(new URL("../fonts/NotoSansHans-Regular.otf", import.meta.resolve("@embedpdf/fonts-sc")));

const receiptMessages = {
  zh: {
    title: "会议表决个人回执", separator: "：", number: "回执编号", name: "核验姓名", item: "议题", version: "议题版本",
    deadline: "截止时间（北京时间）", submitted: "提交时间（北京时间）", revision: "提交序号", selection: "选择",
    standing: "表决模式与本户表决权口径", closedStanding: "本户当前表决权口径", noStanding: "暂未取得本户表决权口径", comment: "本人说明", corrected: "结果已更正，更正时间（北京时间）",
    formatStanding: formatVoterStandingZh,
  },
  en: {
    title: "Personal meeting ballot receipt", separator: ": ", number: "Receipt number", name: "Verified name", item: "Voting item", version: "Item version",
    deadline: "Deadline (Beijing time)", submitted: "Submitted (Beijing time)", revision: "Submission number", selection: "Selection",
    standing: "Voting procedure and your voting eligibility", closedStanding: "Your current voting eligibility", noStanding: "Your voting eligibility is not yet available", comment: "Your comment", corrected: "Result corrected at (Beijing time)",
    formatStanding: formatVoterStandingEn,
  },
};

export function renderVoteReceipt(record: Awaited<ReturnType<typeof receipt>>, language: "zh" | "en" = "zh", zone?: string): Promise<Buffer> {
  const time = zone ? documentTime(zone) : formatBeijingTime;
  const copy = receiptMessages[language];
  const { title } = copy;
  const document = new PDFDocument({ size: "A4", margin: 44, info: { Title: title } });
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.once("end", () => resolve(Buffer.concat(chunks)));
    document.once("error", reject);
    document.font(font).fontSize(18).text(title).moveDown().fontSize(11);
    const line = (label: string, value: string | number) => document.text((zone ? label.replace("（北京时间）", "").replace(" (Beijing time)", "") : label) + copy.separator + value);
    line(copy.number, record.receiptNo);
    line(copy.name, record.name);
    line(copy.item, record.title);
    line(copy.version, record.version);
    line(copy.deadline, time(record.deadline));
    line(copy.submitted, time(record.at));
    line(copy.revision, record.revision);
    line(copy.selection, record.label);
    line(record.closed ? copy.closedStanding : copy.standing,
      record.voterStanding ? copy.formatStanding(record.voterStanding) : copy.noStanding);
    const tally = record.closed ? archivedBallotText(language, record.archivedCounted)
      : record.exclusion && ballotExclusionMessages[language][record.exclusion];
    if (record.correctedAt) line(copy.corrected, time(record.correctedAt));
    if (tally) document.text(tally);
    if (record.note) line(copy.comment, record.note);
    document.end();
  });
}

export function renderEvidenceSummary(meeting: string, title: string, sealedAt: string, events: readonly EvidenceEvent[]): Promise<Buffer> {
  const at = new Date(sealedAt);
  const document = new PDFDocument({ size: "A4", margin: 44, info: { Title: "会议存证摘要", CreationDate: at, ModDate: at } });
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.once("end", () => resolve(Buffer.concat(chunks)));
    document.once("error", reject);
    document.font(font).fontSize(18).text("会议存证摘要").moveDown().fontSize(11);
    document.text(`${title} · ${meeting}`).moveDown();
    for (const event of events) {
      document.text(`${event.at} · ${event.kind} · ${JSON.stringify(event.payload)}`);
    }
    document.end();
  });
}
