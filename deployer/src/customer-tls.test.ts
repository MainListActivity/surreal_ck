import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostScript } from "./host-ssh";
import { selfHostCaddyfile, shellVars } from "./render";

const appDomain = "app.example.test";
const signalDomain = "signal.example.test";
const release = { version: 2 as const, appDomain, signalDomain };
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function run(bin: string, ...args: string[]) {
  const result = Bun.spawnSync([bin, ...args], { stderr: "ignore" });
  expect(result.exitCode).toBe(0);
  return text(result.stdout);
}

async function certificate(root: string, name: string, days: number, domains = [appDomain, signalDomain]) {
  const dir = join(root, name);
  await mkdir(dir, { mode: 0o700 });
  run("openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", join(dir, "privkey.pem"), "-out", join(dir, "fullchain.pem"),
    "-subj", "/CN=generated-test", "-addext", "subjectAltName=" + domains.map(d => "DNS:" + d).join(","),
    "-days", String(days));
  await chmod(join(dir, "privkey.pem"), 0o600);
  return dir;
}

test("customer TLS replaces one validated pair atomically, warns locally, and supports explicit rollback", async () => {
  const root = await mkdtemp(join(tmpdir(), "sck-cert-policy-"));
  try {
    const tls = join(root, "tls");
    await mkdir(tls, { mode: 0o700 });
    await certificate(tls, "incoming", 2);
    const script = await hostScript("customer-tls.sh");
    const invoke = (commands: string) => {
      const result = Bun.spawnSync(["bash", "-euo", "pipefail", "-s"], { stdin: new TextEncoder().encode([
        shellVars({ tls_provided_dir: tls, state: root, app_domain: appDomain, signal_domain: signalDomain }),
        script, commands,
      ].join("\n")) });
      return { code: result.exitCode, out: text(result.stdout), err: text(result.stderr) };
    };
    expect(invoke(`initialize_customer_tls; customer_tls_status`)).toEqual({
      code: 0, out: "SCK_CUSTOMER_TLS expiring_within_30_days\n", err: "",
    });
    const original = await readlink(join(tls, "current"));
    await certificate(tls, "incoming", 90, ["wrong.example.test"]);
    const invalid = invoke(`restart_customer_tls_proxy() { echo SHOULD_NOT_RESTART; }; rotate_customer_tls`);
    expect(invalid.code).toBe(1);
    expect(invalid.out + invalid.err).not.toContain("SHOULD_NOT_RESTART");
    expect(await readlink(join(tls, "current"))).toBe(original);
    await rm(join(tls, "incoming"), { recursive: true });
    await certificate(tls, "incoming", 90);
    const failed = invoke(`restart_customer_tls_proxy() { [[ "$1" == "${original}" ]]; }; rotate_customer_tls`);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("replacement_failed_old_restored");
    expect(await readlink(join(tls, "current"))).toBe(original);
    await certificate(tls, "incoming", 90);
    expect(invoke(`restart_customer_tls_proxy() { return 0; }; rotate_customer_tls`).code).toBe(0);
    expect(await readlink(join(tls, "current"))).not.toBe(original);
    expect(invoke(`restart_customer_tls_proxy() { return 0; }; rollback_customer_tls`).code).toBe(0);
    expect(await readlink(join(tls, "current"))).toBe(original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const caddy = process.env.SCK_TEST_CADDY_BINARY;
test.skipIf(!caddy)("pinned Caddy accepts automatic configuration and completes customer/internal TLS handshakes on both domains", async () => {
  const root = await mkdtemp(join(tmpdir(), "sck-caddy-handshake-"));
  try {
    const environment = { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data") };
    const data = await certificate(root, "customer", 90);
    const issuer = join(root, "test-ca.pem");
    const issuerKey = join(root, "test-ca.key");
    run("openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-keyout", issuerKey, "-out", issuer, "-subj", "/CN=local-fixture-authority", "-days", "90");
    await chmod(issuerKey, 0o600);
    const csr = join(root, "request.csr");
    const extensions = join(root, "leaf.cnf");
    await writeFile(extensions, `subjectAltName=DNS:${appDomain},DNS:${signalDomain}\nextendedKeyUsage=serverAuth\n`);
    run("openssl", "req", "-new", "-key", join(data, "privkey.pem"), "-out", csr, "-subj", "/CN=local-fixture");
    run("openssl", "x509", "-req", "-in", csr, "-CA", issuer, "-CAkey", issuerKey,
      "-CAserial", join(root, "serial"), "-CAcreateserial", "-days", "45", "-extfile", extensions,
      "-out", join(data, "fullchain.pem"));
    for (const mode of ["public", "provided", "internal"] as const) {
      const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const port = listener.port;
      listener.stop();
      const content = selfHostCaddyfile(release, mode);
      const rendered = content.replace("  admin off", "  admin off\n  skip_install_trust\n  auto_https disable_redirects")
        .replaceAll(/^(app|signal)\.example\.test \{$/gm, (_match, sub) =>
          `https://${sub}.example.test:${port} {\n  bind 127.0.0.1`)
        .replaceAll("/etc/sck/customer-tls/current", data);
      const config = join(root, "Caddyfile");
      await writeFile(config, rendered);
      if (mode === "public") {
        // Do not start automatic public issuance: no production DNS, provider, or ACME traffic.
        expect(content).not.toMatch(/tls (?:internal|\/)/);
        const adapted = run(caddy!, "adapt", "--config", config, "--adapter", "caddyfile");
        expect(adapted).toContain(appDomain);
        expect(adapted).toContain(signalDomain);
        continue;
      }
      const service = Bun.spawn([caddy!, "run", "--config", config, "--adapter", "caddyfile"], {
        stdin: "ignore", stdout: "ignore", stderr: "ignore", env: environment,
      });
      try {
        const ca = mode === "internal"
          ? join(root, "data", "caddy", "pki", "authorities", "local", "root.crt")
          : issuer;
        for (const domain of [appDomain, signalDomain]) {
          let received = false;
          for (let i = 0; i < 60; i++) {
            const result = Bun.spawnSync(["timeout", "2", "openssl", "s_client", "-connect", `127.0.0.1:${port}`,
              "-servername", domain, "-verify_hostname", domain, "-verify_return_error", "-CAfile", ca],
            { stdin: "ignore", stderr: "ignore" });
            if (result.success && /Verify return code: 0 \(ok\)/.test(text(result.stdout))) { received = true; break; }
            if (service.exitCode !== null) break;
            await Bun.sleep(50);
          }
          expect(received).toBeTrue();
        }
      } finally {
        service.kill();
        await service.exited;
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(!caddy)("fixed Caddy serves the new pair, automatic restore, and explicit rollback after TLS-only restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "sck-caddy-rotation-"));
  try {
    const tls = join(root, "tls");
    await mkdir(tls, { mode: 0o700 });
    await certificate(tls, "incoming", 90);
    await certificate(tls, "second", 91);
    await certificate(tls, "broken-restart", 92);
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop();
    const config = join(root, "Caddyfile");
    await writeFile(config, selfHostCaddyfile(release, "provided")
      .replace("  admin off", "  admin off\n  skip_install_trust\n  auto_https disable_redirects")
      .replaceAll(/^(app|signal)\.example\.test \{$/gm, (_match, sub) =>
        `https://${sub}.example.test:${port} {\n  bind 127.0.0.1`)
      .replaceAll("/etc/sck/customer-tls", tls));
    const child = Bun.spawn(["bash", "-euo", "pipefail", "-s"], {
      stdin: new TextEncoder().encode([
        shellVars({ tls_mode: "provided", tls_provided_dir: tls, state: root, app_domain: appDomain,
          signal_domain: signalDomain, caddy: caddy!, config, port: String(port) }),
        await hostScript("customer-tls.sh"), `
pid=
stop_caddy() { if [[ -n "$pid" ]]; then kill "$pid"; wait "$pid" || true; pid=; fi; }
trap stop_caddy EXIT
start_caddy() {
  stop_caddy
  "$caddy" run --config "$config" --adapter caddyfile </dev/null >/dev/null 2>&1 &
  pid=$!
}
restart_customer_tls_proxy() { start_caddy && verify_customer_tls_proxy "$1" "$port"; }
initialize_customer_tls
original=$(customer_tls_pointer current)
restart_customer_tls_proxy "$original"
mv -T "$tls_provided_dir/second" "$tls_provided_dir/incoming"
rotate_customer_tls
replacement=$(customer_tls_pointer current)
[[ "$replacement" != "$original" ]]
verify_customer_tls_proxy "$replacement" "$port"
mv -T "$tls_provided_dir/broken-restart" "$tls_provided_dir/incoming"
restart_customer_tls_proxy() {
  [[ "$1" == "$replacement" ]] && start_caddy && verify_customer_tls_proxy "$1" "$port"
}
if rotate_customer_tls; then exit 1; fi
[[ "$(customer_tls_pointer current)" == "$replacement" ]]
verify_customer_tls_proxy "$replacement" "$port"
restart_customer_tls_proxy() { start_caddy && verify_customer_tls_proxy "$1" "$port"; }
rollback_customer_tls
[[ "$(customer_tls_pointer current)" == "$original" ]]
verify_customer_tls_proxy "$original" "$port"
`].join("\n")), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data") },
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, out, err }).toEqual({ code: 0,
      out: "SCK_CUSTOMER_TLS active_pair_verified\nSCK_CUSTOMER_TLS active_pair_verified\n",
      err: "SCK_CUSTOMER_TLS replacement_failed_old_restored\n",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
