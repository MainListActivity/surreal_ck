/** D50 QA only: reconstruct the original encrypted vault from an independently authenticated synthetic package. */
import { join } from "node:path";
import { MeetingEvidenceArchive } from "../src/meeting/evidence-archive";
import { privateEvidenceDirectory } from "../src/meeting/evidence-filesystem";
import { MeetingEvidenceLedger, type EvidenceArtifact, type EvidenceEvent, type EvidenceManifest } from "../src/meeting/evidence-ledger";
import { deriveEvidenceWorkspaceKey, EvidenceVault, evidenceHash } from "../src/meeting/evidence-vault";
import { DateTime } from "surrealdb";

const [operation, fixture, evidenceDirectory, keyFile, trustedRoot, output] = process.argv.slice(2);
if (!operation || !fixture || !evidenceDirectory || !keyFile || !trustedRoot || !/^[a-f0-9]{64}$/u.test(trustedRoot)) {
  throw new Error("D50 fixture arguments required");
}
if (!/[/]d50-qa-[^/]+(?:[/]|$)/u.test(evidenceDirectory)) throw new Error("D50 fixture only accepts an isolated QA directory");
const originalManifest = Bun.file(join(fixture, "manifest.json"));
const manifest = await originalManifest.json() as EvidenceManifest;
const closeAt = manifest.metadata as { meeting: string; sealedAt: string; retainUntil: string };
const scope = { workspace: manifest.workspace, meeting: manifest.meeting };
const key = Buffer.from(await Bun.file(keyFile).arrayBuffer());
const vault = new EvidenceVault(privateEvidenceDirectory(evidenceDirectory), deriveEvidenceWorkspaceKey(key));
const ledger = new MeetingEvidenceLedger(vault);
if (!(await originalManifest.arrayBuffer().then((bytes) => evidenceHash(new Uint8Array(bytes)).toString("hex") === trustedRoot))) {
  throw new Error("Fixture bytes do not match the independently supplied root");
}
if (scope.meeting !== evidenceHash(Buffer.from(closeAt.meeting)).toString("hex") || !closeAt.meeting.startsWith("daily:")) {
  throw new Error("Fixture scope mismatch");
}
const projection = { meeting: closeAt.meeting, root_sha256: new Uint8Array(Buffer.from(trustedRoot, "hex")),
  sealed_at: new DateTime(new Date(closeAt.sealedAt)), retain_until: new DateTime(new Date(closeAt.retainUntil)) };
// The projected root is derived from the earlier independent QA receipt; no production DB is contacted.
const archive = new MeetingEvidenceArchive(vault, "synthetic-d50-only", 60, async (workspace) => {
  if (workspace !== scope.workspace) throw new Error("Fixture workspace mismatch");
  return { async query(sql) { if (!sql.startsWith("SELECT")) throw new Error("unexpected fixture query"); return [[projection]]; } };
});
if (operation === "seed") {
  const entries = await Bun.file(join(fixture, "ledger.json")).json() as { event: EvidenceEvent }[];
  for (const { event } of entries) if (event.kind !== "seal") await ledger.append(scope, event);
  const artifacts = new Map<string, EvidenceArtifact>();
  for (const item of manifest.files) {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/u.test(item.path)) throw new Error("Unsafe artifact path");
    if (item.path === "ledger.json") continue;
    const file = Bun.file(join(fixture, item.path));
    artifacts.set(item.path, item.parts === undefined ? new Uint8Array(await file.arrayBuffer()) : file);
  }
  const root = await ledger.seal(scope, closeAt.sealedAt, manifest.metadata, artifacts);
  if (root.toString("hex") !== trustedRoot) throw new Error("Canonical reconstructed root mismatch");
  const status = await archive.status(scope.workspace, closeAt.meeting);
  console.log(JSON.stringify({ root: status.root, objects: manifest.files.length }));
} else if (operation === "seed-neighbor") {
  if (!output) throw new Error("Neighbor tar output required");
  const room = crypto.randomUUID();
  const meeting = `daily:${room}`;
  const neighbor = {workspace: scope.workspace, meeting: evidenceHash(Buffer.from(meeting)).toString("hex")};
  await ledger.append(neighbor, { id: room, kind: "recording-started", at: closeAt.sealedAt, payload: {room, actor:"fixture-admin"} });
  const artifacts = new Map<string, EvidenceArtifact>();
  for (const item of manifest.files) if (item.path === "archive.mp4" || /^TR_[A-Za-z0-9]+-\d+-(?:audio|video)\.(?:ogg|webm)$/u.test(item.path)) {
    artifacts.set(item.path, Bun.file(join(fixture, item.path)));
  }
  const root = (await ledger.seal(neighbor, closeAt.sealedAt, {
    meeting, sealedAt: closeAt.sealedAt, retainUntil: closeAt.retainUntil, meetingMetadata: {title:"D50 synthetic neighbor"},
  }, artifacts)).toString("hex");
  const writer = Bun.file(output).writer();
  try {
    for await (const chunk of await ledger.exportPackage(neighbor, root)) writer.write(chunk);
  } finally { await writer.end(); }
  console.log(JSON.stringify({ root, tarBytes: Bun.file(output).size }));
} else if (operation === "export") {
  if (!output) throw new Error("Fixture tar output required");
  const grant = await archive.grant(scope.workspace, closeAt.meeting, "fixture-admin");
  const stream = await archive.download(scope.workspace, closeAt.meeting, "fixture-admin", grant.token);
  const writer = Bun.file(output).writer();
  try {
    for await (const chunk of stream) writer.write(chunk);
  } finally { await writer.end(); }
  console.log(JSON.stringify({ root: trustedRoot, tarBytes: Bun.file(output).size }));
} else if (operation === "delete") {
  const old = await archive.grant(scope.workspace, closeAt.meeting, "fixture-admin");
  await archive.deleteSealed(scope.workspace, closeAt.meeting, "fixture-admin");
  const status = async (operation: () => Promise<unknown>) => {
    try { await operation(); return 200; } catch (error) { return (error as { status?: number }).status ?? 500; }
  };
  const oldStatus = await status(() => archive.download(scope.workspace, closeAt.meeting, "fixture-admin", old.token));
  const newStatus = await status(() => archive.grant(scope.workspace, closeAt.meeting, "fixture-admin"));
  const intent = !!await vault.read(scope, "audit/delete-intent.json");
  if (oldStatus !== 410 || newStatus !== 410 || !intent) throw new Error("Fixture deletion failed");
  console.log(JSON.stringify({ oldStatus, newStatus, intent }));
} else if (operation === "deleted") {
  const status = async (operation: () => Promise<unknown>) => {
    try { await operation(); return 200; } catch (error) { return (error as { status?: number }).status ?? 500; }
  };
  const grantStatus = await status(() => archive.grant(scope.workspace, closeAt.meeting, "fixture-admin"));
  const payload = await vault.read(scope, "files/ledger.json");
  const intent = !!await vault.read(scope, "audit/delete-intent.json");
  if (grantStatus !== 410 || !intent || payload) throw new Error("Restored tombstone did not suppress evidence");
  console.log(JSON.stringify({ grantStatus, intent, ledgerPayload: !!payload }));
} else {
  throw new Error("Unsupported fixture operation");
}
