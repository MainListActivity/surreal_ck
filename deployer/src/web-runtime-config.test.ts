import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WEB_RUNTIME_CONFIG_PLACEHOLDER } from "@surreal-ck/shared/web-runtime-config";
import { sha256, type SelfHostRelease } from "./bundle";
import { hostScript } from "./host-ssh";
import { shellVars } from "./render";
import { privateWebRuntimeVariables } from "./web-runtime-config";

const paths = ["index.html", "claims-start.html", "auth/embed.html"] as const;
const link = '<a data-sck-provider-link="status" href="https://status.maplayer.top/">Provider status</a>';
const fixture = (side: "a" | "b") => ({
  version: 2 as const, appDomain: `app-${side}.sck.test`,
  oidc: { issuer: `https://idp-${side}.sck.test/t/fixture`, clientId: `client-${side}</script>`,
    audience: `aud-${side}`, caPem: "non-public fixture CA content" },
});

type InstallRelease = Pick<SelfHostRelease, "version" | "appDomain" | "oidc">;

async function fixtureStage(root: string, release: InstallRelease, action: string, archive: string) {
  const digest = sha256(await readFile(archive));
  const bin = join(root, "host-bin");
  await mkdir(bin, { recursive: true });
  for (const tool of ["python3", "sha256sum"]) {
    const path = Bun.which(tool);
    if (!path) throw new Error(`missing host tool ${tool}`);
    try { await symlink(path, join(bin, tool)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const run = Bun.spawn(["/bin/bash", "-euo", "pipefail", "-s"], {
    env: { PATH: bin },
    stdin: Buffer.from([shellVars({
      ...privateWebRuntimeVariables(release), tls_mode: "public", artifact_dir: root, stage: join(root, "stage"),
      original_digest: digest, action,
    }), await hostScript("stack-common.sh"), `
if command -v node >/dev/null || command -v bun >/dev/null; then exit 99; fi
check_file "$artifact_dir/web.tar.gz" "$original_digest"
unpack_web "$stage"
prepare_web_documents "$stage" "$action"
check_file "$artifact_dir/web.tar.gz" "$original_digest"`,
    ].join("\n")), stdout: "pipe", stderr: "pipe",
  });
  return { code: await run.exited, err: await new Response(run.stderr).text() };
}

async function writeArchive(root: string, entries: Partial<Record<(typeof paths)[number], string>>) {
  await mkdir(join(root, "source", "auth"), { recursive: true });
  await mkdir(join(root, "stage"));
  for (const [name, html] of Object.entries(entries)) await writeFile(join(root, "source", name), html);
  const archive = join(root, "web.tar.gz");
  expect(Bun.spawnSync(["tar", "-czf", archive, "-C", join(root, "source"), ".",]).exitCode).toBe(0);
  return archive;
}

test("two domains use one immutable archive; only the three derived documents are materialized", async () => {
  const root = await mkdtemp(join(tmpdir(), "sck-private-web-"));
  try {
    const archive = await writeArchive(root, {
      "index.html": WEB_RUNTIME_CONFIG_PLACEHOLDER + link,
      "claims-start.html": WEB_RUNTIME_CONFIG_PLACEHOLDER + link,
      "auth/embed.html": WEB_RUNTIME_CONFIG_PLACEHOLDER,
    });
    const original = sha256(await readFile(archive));
    await writeFile(join(root, "source", "immutable.js"), "export default 123");
    // Seal the same neutral payload once. Fixture signing/authorization is covered in the browser acceptance.
    expect(Bun.spawnSync(["tar", "-czf", archive, "-C", join(root, "source"), "."]).exitCode).toBe(0);
    const sealed = sha256(await readFile(archive));
    expect(sealed).not.toBe(original);
    for (const side of ["a", "b"] as const) {
      const release = fixture(side);
      const result = await fixtureStage(root, release, "render", archive);
      expect(result.code, result.err).toBe(0);
      for (const entry of paths) {
        const text = await readFile(join(root, "stage", entry), "utf8");
        expect(text).not.toContain("status.maplayer.top");
        expect(text).not.toContain("non-public fixture CA");
        expect(text).toContain(`"surrealUrl":"wss://app-${side}.sck.test/rpc"`);
        expect(text).toContain(`"issuer":"https://idp-${side}.sck.test/t/fixture"`);
        expect(text).toContain(`"redirectUri":"https://app-${side}.sck.test/auth/callback"`);
        expect(text).toContain("\\u003c/script\\u003e");
        expect(text.match(/<\/script>/gu)).toHaveLength(1);
      }
      expect(await readFile(join(root, "stage", "immutable.js"), "utf8")).toBe("export default 123");
      expect(sha256(await readFile(archive))).toBe(sealed);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.each(["missing", "duplicate", "already-filled", "v1-template"] as const)("fails closed without partial HTML changes: %s", async fault => {
  const root = await mkdtemp(join(tmpdir(), "sck-private-bad-web-"));
  try {
    const front = WEB_RUNTIME_CONFIG_PLACEHOLDER + link;
    const archive = await writeArchive(root, {
      "index.html": front, "claims-start.html": front,
      ...(fault === "missing" ? {} : {
        "auth/embed.html": fault === "duplicate" ? WEB_RUNTIME_CONFIG_PLACEHOLDER.repeat(2)
          : fault === "already-filled" ? WEB_RUNTIME_CONFIG_PLACEHOLDER.replace("null", "{}") : WEB_RUNTIME_CONFIG_PLACEHOLDER,
      }),
    });
    const release = { ...fixture("a"), version: fault === "v1-template" ? 1 as const : 2 as const };
    const result = await fixtureStage(root, release, "render", archive);
    expect(result.code).not.toBe(0);
    expect(await readFile(join(root, "stage", "index.html"), "utf8")).toBe(front);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a valid legacy release stays byte-for-byte intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "sck-private-v1-web-"));
  try {
    const archive = await writeArchive(root, { "index.html": "signed legacy website" });
    const digest = sha256(await readFile(archive));
    const result = await fixtureStage(root, { ...fixture("a"), version: 1 }, "render", archive);
    expect(result.code, result.err).toBe(0);
    expect(await readFile(join(root, "stage", "index.html"), "utf8")).toBe("signed legacy website");
    expect(sha256(await readFile(archive))).toBe(digest);
  } finally { await rm(root, { recursive: true, force: true }); }
});
