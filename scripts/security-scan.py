#!/usr/bin/env python3
"""每日安全扫描：OSV 依赖门禁、增量 git/Actions 日志与 artifact 的 gitleaks 扫描。

安全约束：git/Actions 日志扫描使用 --redact=100；artifact 扫描为核对锁定 RevoGrid
包源码误报短暂使用 --redact=0 报告，解析后无论正常、异常或超时均在 finally 中
立即删除原始报告，日志与输出只含 file/commit/rule_id 和计数，不输出命中值、
secret、URL 或 ops_alert 凭证。
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import hashlib
import hmac
import io
import zipfile
import zlib
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.github.com"
STATE_BRANCH = "security-scan-state"
STATE_PATH = "security-scan-state.json"
BASELINE_PATH = ".github/security-scan-baseline.json"
USER_AGENT = "repo-security-scan/1.0"
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
ID_LABEL_RE = re.compile(r"(?i)\b(?:[a-z0-9]+_)*(?:client|database|namespace|account|tenant|user|resource|version|workflow|run|kv)(?:_[a-z0-9]+)*_id\b")
DIGEST_RE = re.compile(r"(?i)\bkey\s+(?:sha-256|sha-1|md5)\s+digest\s*:")
EXPECTED_NO_LOG_CONCLUSIONS = {"startup_failure", "action_required", "skipped", "stale"}


class ScanError(RuntimeError):
    pass


class DownloadGone(ScanError):
    pass


def utcnow() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def iso_now() -> str:
    return utcnow().isoformat(timespec="seconds").replace("+00:00", "Z")


def run_quiet(argv: list[str], cwd: Path | None = None, timeout: int = 300) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(argv, cwd=cwd, capture_output=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as error:
        raise ScanError(f"command-timeout-{timeout}") from error


def git_output(root: Path, *args: str) -> str:
    proc = run_quiet(["git", *args], cwd=root)
    if proc.returncode != 0:
        raise ScanError(f"git-exit-{proc.returncode}")
    return proc.stdout.decode().strip()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def request(token: str, url: str, method: str = "GET", body: dict | None = None,
            timeout: int = 45) -> tuple[int, dict[str, str], bytes]:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": USER_AGENT,
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with OPENER.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as error:
        try:
            payload = error.read()
        except Exception:
            payload = b""
        return error.code, dict(error.headers), payload
    except (OSError, urllib.error.URLError, TimeoutError) as error:
        raise ScanError(f"github-api-{type(error).__name__}") from error


def api_json(token: str, url: str) -> dict:
    status, _headers, payload = request(token, url)
    if status != 200:
        raise ScanError(f"github-api-http-{status}")
    try:
        return json.loads(payload.decode())
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ScanError("github-api-invalid-json") from error


def download_zip(token: str, api_url: str, dest: Path) -> None:
    status, headers, payload = request(token, api_url, timeout=60)
    if status in (404, 410):
        raise DownloadGone(f"download-gone-{status}")
    if status == 200:
        dest.write_bytes(payload)
        return
    if status not in (302, 303, 307, 308):
        raise ScanError(f"download-http-{status}")
    location = headers.get("Location") or headers.get("location")
    if not location:
        raise ScanError("download-missing-redirect")
    # 第二跳不带 Authorization，避免把 GitHub token 转发到 artifact 存储域。
    req = urllib.request.Request(location, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=300) as resp, dest.open("wb") as out:
            shutil.copyfileobj(resp, out, 1024 * 1024)
    except (OSError, urllib.error.URLError, TimeoutError) as error:
        raise ScanError(f"artifact-download-{type(error).__name__}") from error


def load_baseline(root: Path) -> dict:
    path = root / BASELINE_PATH
    if not path.exists():
        return {"version": 1, "git": {}, "runs": {}, "artifacts": {}}
    return json.loads(path.read_text(encoding="utf-8"))


def state_api_url(repo: str) -> str:
    return f"{API}/repos/{repo}/contents/{STATE_PATH}"


def load_state(token: str, repo: str, root: Path, state_file: Path | None) -> tuple[dict, str | None]:
    baseline = load_baseline(root)
    baseline.setdefault("version", 1)
    baseline.setdefault("git", {})
    baseline.setdefault("runs", {})
    baseline.setdefault("artifacts", {})
    if state_file is not None:
        if state_file.exists():
            return json.loads(state_file.read_text(encoding="utf-8")), None
        return baseline, None
    status, _headers, payload = request(token, state_api_url(repo) + "?" + urllib.parse.urlencode({"ref": STATE_BRANCH}))
    if status == 404:
        return baseline, None
    if status != 200:
        raise ScanError(f"state-read-http-{status}")
    try:
        body = json.loads(payload.decode())
        content = base64.b64decode(body["content"]).decode()
        return json.loads(content), body.get("sha")
    except (KeyError, ValueError, json.JSONDecodeError) as error:
        raise ScanError("state-read-invalid") from error


def save_state(token: str, repo: str, root: Path, state: dict, state_file: Path | None) -> None:
    state = dict(state)
    state["updated_at"] = iso_now()
    encoded = base64.b64encode((json.dumps(state, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode()).decode()
    if state_file is not None:
        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text(base64.b64decode(encoded).decode(), encoding="utf-8")
        return
    # state 分支从默认分支建，不从当前 workflow ref 建：否则在临时分支演练假 token 时，
    # 未合并的演练提交会进入 state 分支祖先，删除临时分支也无法切除。
    repo_info = api_json(token, f"{API}/repos/{repo}")
    default_branch = str(repo_info.get("default_branch") or "main")
    default_ref = api_json(token, f"{API}/repos/{repo}/git/refs/heads/{urllib.parse.quote(default_branch, safe='')}")
    default_sha = str((default_ref.get("object") or {}).get("sha") or "")
    if not re.fullmatch(r"[0-9a-f]{40}", default_sha):
        raise ScanError("state-default-ref-invalid")
    status, _h, _p = request(token, f"{API}/repos/{repo}/git/refs/heads/{STATE_BRANCH}")
    if status == 404:
        status, _h, payload = request(token, f"{API}/repos/{repo}/git/refs", method="POST", body={
            "ref": f"refs/heads/{STATE_BRANCH}", "sha": default_sha,
        })
        if status not in (201, 422):
            raise ScanError(f"state-branch-http-{status}")
    elif status != 200:
        raise ScanError(f"state-branch-read-http-{status}")
    status, _h, payload = request(token, state_api_url(repo) + "?" + urllib.parse.urlencode({"ref": STATE_BRANCH}))
    existing_sha = None
    if status == 200:
        try:
            existing_sha = json.loads(payload.decode()).get("sha")
        except json.JSONDecodeError:
            pass
    body = {"message": "Update security scan state", "content": encoded, "branch": STATE_BRANCH}
    if existing_sha:
        body["sha"] = existing_sha
    status, _h, _p = request(token, state_api_url(repo), method="PUT", body=body)
    if status not in (200, 201):
        raise ScanError(f"state-write-http-{status}")


def run_gitleaks(gitleaks: str, argv: list[str], report: Path, timeout: int = 1800, redact: int = 100) -> list[dict]:
    cmd = [gitleaks, *argv, f"--redact={redact}", "--no-banner", "--no-color", "--log-level", "error",
           "--report-format", "json", "--report-path", str(report)]
    try:
        proc = run_quiet(cmd, timeout=timeout)
        if proc.returncode not in (0, 1):
            raise ScanError(f"gitleaks-exit-{proc.returncode}")
        if not report.exists() or not report.read_text(encoding="utf-8").strip():
            raise ScanError("gitleaks-report-missing")
        rows = json.loads(report.read_text(encoding="utf-8"))
        if not isinstance(rows, list) or (proc.returncode == 1 and not rows):
            raise ScanError("gitleaks-report-invalid")
        return rows
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ScanError("gitleaks-report-invalid") from error
    finally:
        try:
            report.unlink(missing_ok=True)
        except OSError:
            pass


REVOGRID_ARTIFACT_RE = re.compile(r"(?:^|[!/])((?:revogr-[a-z0-9_-]+|revo-grid)\.entry)-[A-Za-z0-9_-]+\.js$")
REVOGRID_VERSION_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z.+_-]*$")
REVOGRID_SRI_RE = re.compile(r"^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)$")
REVOGRID_MAX_TARBALL_BYTES = 20 * 1024 * 1024
_REVOGRID_DIST_ESM_CACHE: dict[tuple[str, str, str], dict[str, bytes] | None] = {}


def clear_revogrid_cache() -> None:
    _REVOGRID_DIST_ESM_CACHE.clear()


def read_locked_revogrid(repo_root: Path) -> tuple[str, str] | None:
    """从 pnpm-lock.yaml 的 packages 段读出唯一的 @revolist/revogrid 版本与 integrity。"""
    try:
        lock_text = (repo_root / "pnpm-lock.yaml").read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    in_packages = False
    matches: list[tuple[str, str]] = []
    lines = lock_text.splitlines()
    index = 0
    while index < len(lines):
        line = lines[index]
        if not in_packages:
            if re.match(r"^packages:\s*$", line):
                in_packages = True
            index += 1
            continue
        if line and not line[0].isspace() and not line.startswith("#"):
            break
        header = re.match(r"^  ['\"]?@revolist/revogrid@([^'\":\s]+)['\"]?:\s*$", line)
        if header:
            version = header.group(1)
            block_lines: list[str] = []
            index += 1
            while index < len(lines):
                nxt = lines[index]
                if nxt and not nxt.startswith("    ") and not nxt.startswith("#"):
                    break
                block_lines.append(nxt)
                index += 1
            if not REVOGRID_VERSION_RE.fullmatch(version):
                return None
            block = "\n".join(block_lines)
            integrity_match = re.search(r"(?:integrity:\s*['\"]?)(sha(?:512|384|256)-[A-Za-z0-9+/=]+)", block)
            if not integrity_match:
                return None
            matches.append((version, integrity_match.group(1)))
            continue
        index += 1
    if len(matches) != 1:
        return None
    return matches[0]


def verify_sri_integrity(data: bytes, integrity: str) -> bool:
    matched = REVOGRID_SRI_RE.fullmatch(integrity.strip())
    if not matched:
        return False
    algo, b64_digest = matched.group(1), matched.group(2)
    try:
        expected = base64.b64decode(b64_digest, validate=True)
        actual = hashlib.new(algo, data).digest()
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(actual, expected)


def _fetch_revogrid_tarball(version: str, timeout: int = 60, max_bytes: int = REVOGRID_MAX_TARBALL_BYTES) -> bytes:
    """只下载锁文件指定版本的 npm tarball 到内存，不运行依赖安装或任何包内脚本。"""
    if not REVOGRID_VERSION_RE.fullmatch(version):
        raise ScanError("revogrid-version-invalid")
    encoded_version = urllib.parse.quote(version, safe=".-+_")
    url = f"https://registry.npmjs.org/@revolist/revogrid/-/revogrid-{encoded_version}.tgz"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                raise ScanError(f"revogrid-http-{resp.status}")
            chunks: list[bytes] = []
            total = 0
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ScanError("revogrid-tarball-too-large")
                chunks.append(chunk)
            return b"".join(chunks)
    except ScanError:
        raise
    except (OSError, urllib.error.URLError, TimeoutError) as error:
        raise ScanError(f"revogrid-download-{type(error).__name__}") from error


def _extract_dist_esm_entries(tgz_bytes: bytes) -> dict[str, bytes] | None:
    """在内存中仅提取 package/dist/esm/<basename>.js 成员字节，不落盘解包。"""
    entries: dict[str, bytes] = {}
    try:
        with tarfile.open(fileobj=io.BytesIO(tgz_bytes), mode="r:gz") as archive:
            for member in archive.getmembers():
                if not member.isfile():
                    continue
                normalized = posixpath.normpath(member.name)
                if not normalized.startswith("package/dist/esm/") or not normalized.endswith(".js"):
                    continue
                basename = normalized[len("package/dist/esm/"):]
                if not basename or "/" in basename or basename in (".", ".."):
                    continue
                stream = archive.extractfile(member)
                if stream is None:
                    continue
                entries[basename] = stream.read()
    except (tarfile.TarError, OSError, EOFError, ValueError):
        return None
    return entries


def _load_revogrid_dist_esm(repo_root: Path) -> dict[str, bytes] | None:
    locked = read_locked_revogrid(repo_root)
    if locked is None:
        return None
    version, integrity = locked
    cache_key = (str(repo_root.resolve()), version, integrity)
    if cache_key in _REVOGRID_DIST_ESM_CACHE:
        return _REVOGRID_DIST_ESM_CACHE[cache_key]
    try:
        tgz_bytes = _fetch_revogrid_tarball(version)
    except ScanError:
        _REVOGRID_DIST_ESM_CACHE[cache_key] = None
        return None
    if not verify_sri_integrity(tgz_bytes, integrity):
        _REVOGRID_DIST_ESM_CACHE[cache_key] = None
        return None
    entries = _extract_dist_esm_entries(tgz_bytes)
    _REVOGRID_DIST_ESM_CACHE[cache_key] = entries
    return entries


def _revogrid_source_for_artifact(file_name: str, repo_root: Path) -> list[bytes] | None:
    matched = REVOGRID_ARTIFACT_RE.search(file_name)
    if not matched:
        return None
    target_name = f"{matched.group(1)}.js"
    entries = _load_revogrid_dist_esm(repo_root)
    if not entries:
        return None
    source = entries.get(target_name)
    if source is None:
        return None
    return [source]


def _revogrid_generated_finding(row: dict, repo_root: Path | None) -> bool:
    """Only allow a generic-api-key when the exact value is in the locked package source.

    Artifact scans use an unredacted report only in memory. The raw report is deleted by
    run_gitleaks immediately, and public_finding never serializes Secret or Match.
    """
    if repo_root is None or str(row.get("RuleID") or "") != "generic-api-key":
        return False
    sources = _revogrid_source_for_artifact(str(row.get("File") or ""), repo_root)
    secret = str(row.get("Secret") or "")
    if not sources or not secret or secret.startswith("<REDACTED"):
        return False
    needle = secret.encode("utf-8")
    return any(needle in source for source in sources)


def suppress_finding(row: dict, package_root: Path | None = None) -> bool:
    """只抑制人工确认的公开值/本地 fixture/摘要/标识符形态。

    `--redact=100` 下 report 不含 secret 原值，因此这里只允许基于 rule、文件类型和
    变量名等公共上下文抑制；任何需要查看疑似值才能判断的情况都宁可告警。
    """
    match = str(row.get("Match") or "")
    file_name = str(row.get("File") or "")
    if _revogrid_generated_finding(row, package_root):
        return True
    secret = str(row.get("Secret") or "")
    if secret and secret != "REDACTED" and not secret.startswith("<REDACTED"):
        redacted_match = match.replace(secret, "REDACTED")
    else:
        redacted_match = match
    if "PUBLIC_PADDLE_CLIENT_TOKEN" in redacted_match:
        return True
    if DIGEST_RE.search(redacted_match):
        return True
    if ID_LABEL_RE.search(redacted_match):
        return True
    # Sourcegraph 宽规则会误中图片附件的 40-hex 内容哈希文件名；仅限图片路径。
    if row.get("RuleID") == "sourcegraph-access-token" and re.search(r"\.(?:png|jpg|jpeg|webp|gif)(?:\b|$)", file_name, re.I):
        return True
    return False


def public_finding(row: dict, fallback_commit: str) -> dict:
    commit = str(row.get("Commit") or fallback_commit or "unknown")
    file_name = str(row.get("File") or "unknown")
    file_name = re.sub(r"^.*?(?=input\.zip!)", "", file_name)
    return {**({"line": row["StartLine"]} if type(row.get("StartLine")) is int else {}), "file": file_name[:500], "commit": commit[:80], "rule_id": str(row.get("RuleID") or "unknown")[:120]}


def scan_git(root: Path, gitleaks: str, state: dict, work: Path, deadline: float) -> tuple[list[dict], dict]:
    head = git_output(root, "rev-parse", "HEAD")
    git_state = dict(state.get("git") or {})
    previous = str(git_state.get("head_sha") or "")
    if not previous:
        # 无 baseline 时只把当前 HEAD 作为新基线；一次性历史基线由人工审计或初始化任务完成。
        return [], {"head_sha": head, "commits": 0}
    if previous == head:
        return [], {"head_sha": head, "commits": 0}
    proc = run_quiet(["git", "merge-base", "--is-ancestor", previous, head], cwd=root)
    if proc.returncode != 0:
        raise ScanError("git-range-not-ancestor")
    count_text = git_output(root, "rev-list", "--count", f"{previous}..{head}")
    count = int(count_text or "0")
    if count == 0:
        return [], {"head_sha": head, "commits": 0}
    rows = run_gitleaks(gitleaks, ["git", f"--log-opts={previous}..{head}", str(root)], work / "git-report.json", timeout=max(1, min(1800, int(deadline - time.monotonic()))))
    findings = [public_finding(row, head) for row in rows if not suppress_finding(row)]
    return findings, {"head_sha": head, "commits": count}


def fixture_trace(row: dict, archive: Path) -> bool:
    if row.get("RuleID") != "generic-api-key":
        return False
    path = re.search(r'(?:^|/)input\.zip!/?(claims-portal-[^!/]+/trace\.zip)!/?(\d+-trace\.(trace|network))$', str(row.get("File", "")))
    line = row.get("StartLine")
    value = str(row.get("Secret", ""))
    if not path or type(line) is not int or line != row.get("EndLine") or not 1 <= line <= 20000:
        return False
    upload = path[3] == "trace"
    if not re.fullmatch(r"[0-9a-f]{64}" if upload else r"[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}", value):
        return False
    try:
        with zipfile.ZipFile(archive) as outer:
            if outer.namelist().count(path[1]) != 1 or outer.getinfo(path[1]).file_size > 32 << 20:
                return False
            data = outer.read(path[1])
        with zipfile.ZipFile(io.BytesIO(data)) as inner:
            if inner.namelist().count(path[2]) != 1 or inner.getinfo(path[2]).file_size > 32 << 20:
                return False
            lines = inner.read(path[2]).splitlines()
        raw = lines[line-1].decode()
        if raw.count(value) != 1:
            return False
        event = json.loads(raw)
        if upload:
            if event["type"] != "log" or not re.fullmatch(r"\s*-?\s*(?i:Idempotency-Key):\s*" + value, event["message"]):
                return False
            for previous in reversed(lines[max(0, line-30):line-1]):
                log = json.loads(previous)
                if log.get("callId") == event["callId"] and log.get("type") == "log" and "POST " in log["message"]:
                    return re.fullmatch(r"\s*→ POST http://127\.0\.0\.1:18763/api/claims-portal/[^/\s]+/[^/\s]+/attachments", log["message"]) is not None
            return False
        request = event["snapshot"]["request"]
        return (event["type"] == "resource-snapshot" and request["url"].startswith("http://127.0.0.1:18763/")
                and re.search(r"claim_access_token:(?:" + value + r"\b|⟨" + value + "⟩)", raw) is not None)
    except (ValueError, OSError, KeyError, IndexError, TypeError, zipfile.BadZipFile, RuntimeError):
        return False


def scan_zip(gitleaks: str, zip_path: Path, fallback_commit: str, work: Path, deadline: float,
             package_root: Path | None = None, *, portal_fixture: bool = False) -> list[dict]:
    scan_dir = work / "scan-input"
    scan_dir.mkdir()
    stable = scan_dir / "input.zip"
    shutil.move(str(zip_path), stable)
    rows = run_gitleaks(gitleaks, ["dir", "--max-archive-depth", "3", str(scan_dir)], work / "dir-report.json", timeout=max(1, min(1800, int(deadline - time.monotonic()))), redact=0 if package_root else 100)
    return [public_finding(row, fallback_commit) for row in rows if not suppress_finding(row, package_root)
            and not (portal_fixture and fixture_trace(row, stable))]


def list_new_runs(token: str, repo: str, cursor_id: int) -> list[dict]:
    out = []
    complete = False
    for page in range(1, 11):
        query = urllib.parse.urlencode({"per_page": 100, "page": page})
        payload = api_json(token, f"{API}/repos/{repo}/actions/runs?{query}")
        runs = payload.get("workflow_runs") or []
        stop = False
        for run in runs:
            if int(run.get("id") or 0) > cursor_id:
                out.append(run)
            else:
                stop = True
        if stop or len(runs) < 100:
            complete = True
            break
    if not complete:
        raise ScanError("run-cursor-not-reached")
    return sorted(out, key=lambda item: int(item.get("id") or 0))


def list_new_artifacts(token: str, repo: str, cursor_id: int) -> list[dict]:
    out = []
    complete = False
    for page in range(1, 21):
        query = urllib.parse.urlencode({"per_page": 100, "page": page})
        payload = api_json(token, f"{API}/repos/{repo}/actions/artifacts?{query}")
        artifacts = payload.get("artifacts") or []
        stop = False
        for artifact in artifacts:
            artifact_id = int(artifact.get("id") or 0)
            if artifact_id > cursor_id:
                # expired 元数据也保留给 process_artifacts 记录为永久缺口；不能在这里静默丢弃。
                out.append(artifact)
            else:
                # cursor 对应的 artifact 之后可能过期；过期只表示不下载，不代表分页边界失效。
                stop = True
        if stop or len(artifacts) < 100:
            complete = True
            break
    if not complete:
        raise ScanError("artifact-cursor-not-reached")
    # 先扫最快过期的，避免短 retention artifact 在扫描前消失。
    return sorted(out, key=lambda item: (str(item.get("expires_at") or "9999"), int(item.get("id") or 0)))


def retry_entries(section: dict) -> list[int]:
    values = []
    for raw in section.get("retry_ids") or []:
        try:
            values.append(int(raw))
        except (TypeError, ValueError):
            pass
    return sorted(set(values))


def archive_status(token: str, repo: str, run: dict, receipts: dict) -> str:
    rid, attempt = int(run["id"]), int(run.get("run_attempt", 1))
    if f"{rid}:{attempt}" in receipts:
        return "previous"
    jobs = api_json(token, f"{API}/repos/{repo}/actions/runs/{rid}/attempts/{attempt}/jobs?per_page=1")
    count = jobs.get("total_count")
    if type(count) is not int or count < 0:
        raise ScanError("job-count-invalid")
    if count == 0 and jobs.get("jobs") == [] and (
            run.get("conclusion") in EXPECTED_NO_LOG_CONCLUSIONS or
            (str(run.get("name", "")).startswith(".github/workflows/")
             and run.get("created_at") and run["created_at"] == run.get("updated_at"))):
        return "empty"
    return "unconfirmed"


def unpack_receipts(section: dict) -> dict:
    if not section.get("receipts"):
        return {}
    return json.loads(zlib.decompress(base64.b64decode(section["receipts"], validate=True)))


def pack_receipts(receipts: dict) -> str:
    raw = json.dumps(receipts, separators=(",", ":")).encode()
    return base64.b64encode(zlib.compress(raw, 9)).decode()


def process_runs(token: str, repo: str, gitleaks: str, state: dict, root_tmp: Path, deadline: float,
                 _package_root: Path | None = None) -> tuple[list[dict], list[str], dict]:
    section = dict(state.get("runs") or {})
    cursor = int(section.get("cursor_id") or 0)
    permanent = {int(x) for x in section.get("permanent_gap_ids") or [] if str(x).isdigit()}
    receipts = unpack_receipts(section)
    stats = dict(scanned=0, empty=0, previous=0, unconfirmed=0)
    missing = []
    retries = set(retry_entries(section)) | permanent
    findings: list[dict] = []
    errors: list[str] = []
    try:
        runs = list_new_runs(token, repo, cursor)
    except ScanError as error:
        return [], [f"run-list:{error}"], section
    by_id = {int(run.get("id") or 0): run for run in runs}
    for rid in sorted(retries):
        if rid in by_id:
            continue
        # retry id 可能已经被更高 id 的 cursor 越过；按 run id 重新取实时元数据。
        # 不能用合成 completed 元数据，否则进行中的 run 会被部分日志误判为已扫。
        try:
            by_id[rid] = api_json(token, f"{API}/repos/{repo}/actions/runs/{rid}")
        except ScanError as error:
            errors.append(f"run-metadata:{error}")
    # 先把这个窗口全部放入 retry，成功后才移除：受控超时/中断不会越过 cursor 丢扫。
    retries.update(by_id)
    scanned_max = cursor
    for rid, run in sorted(by_id.items()):
        if time.monotonic() > deadline:
            errors.append("run-scan-deadline")
            break
        if str(run.get("status") or "") not in {"completed", "success"}:
            # 进行中的 run 可能只能提供部分日志；必须等 completed 后扫完整日志。
            retries.add(rid)
            continue
        item_tmp = root_tmp / f"run-{rid}"
        item_tmp.mkdir()
        zip_path = item_tmp / "runlogs.zip"
        try:
            attempt = int(run.get("run_attempt", 1))
            download_zip(token, f"{API}/repos/{repo}/actions/runs/{rid}/attempts/{attempt}/logs", zip_path)
            found = scan_zip(gitleaks, zip_path, str(run.get("head_sha") or "unknown"), item_tmp, deadline)
            stats["scanned"] += 1
            receipts[f"{rid}:{attempt}"] = os.environ.get("GITHUB_RUN_ID") or iso_now()
            permanent.discard(rid)
            findings.extend(dict(row, run=rid) for row in found)
            retries.discard(rid)
            scanned_max = max(scanned_max, rid)
        except DownloadGone:
            try:
                result = archive_status(token, repo, run, receipts)
            except ScanError as error:
                errors.append(f"run-metadata:{error}")
                continue
            stats[result] += 1
            if result == "unconfirmed":
                missing.append(f"{rid}:{attempt}")
            permanent.discard(rid)
            retries.discard(rid)
            scanned_max = max(scanned_max, rid)
        except ScanError as error:
            retries.add(rid)
            errors.append(f"run-log:{error}")
    section.update(cursor_id=scanned_max, retry_ids=sorted(retries), permanent_gap_ids=sorted(permanent),
                   receipts=pack_receipts(receipts), last_counts=stats, _notify=missing,
                   scanned_count=int(section.get("scanned_count") or 0) + stats["scanned"])
    return findings, errors, section


def process_artifacts(token: str, repo: str, gitleaks: str, state: dict, root_tmp: Path, deadline: float,
                      package_root: Path | None = None) -> tuple[list[dict], list[str], dict]:
    section = dict(state.get("artifacts") or {})
    cursor = int(section.get("cursor_id") or 0)
    permanent = {int(x) for x in section.get("permanent_gap_ids") or [] if str(x).isdigit()}
    retries = set(retry_entries(section))
    findings: list[dict] = []
    errors: list[str] = []
    try:
        artifacts = list_new_artifacts(token, repo, cursor)
    except ScanError as error:
        return [], [f"artifact-list:{error}"], section
    by_id = {int(artifact.get("id") or 0): artifact for artifact in artifacts}
    for aid in sorted(retries):
        by_id.setdefault(aid, {"id": aid, "workflow_run": {}, "expires_at": ""})
    # 同 runs：未处理窗口先按 retry 记账，避免按 expires_at 优先扫描时低 id 被高 id cursor 越过。
    retries.update(by_id)
    scanned_max = cursor
    for aid, artifact in sorted(by_id.items(), key=lambda pair: (str(pair[1].get("expires_at") or "9999"), pair[0])):
        if time.monotonic() > deadline:
            errors.append("artifact-scan-deadline")
            break
        if aid in permanent:
            retries.discard(aid)
            continue
        if artifact.get("expired"):
            retries.discard(aid)
            scanned_max = max(scanned_max, aid)
            permanent.add(aid)
            errors.append("artifact-expired")
            continue
        item_tmp = root_tmp / f"artifact-{aid}"
        item_tmp.mkdir()
        zip_path = item_tmp / "artifact.zip"
        run_info = artifact.get("workflow_run") or {}
        commit = str(run_info.get("head_sha") or "unknown")
        try:
            download_zip(token, f"{API}/repos/{repo}/actions/artifacts/{aid}/zip", zip_path)
            found = scan_zip(gitleaks, zip_path, commit, item_tmp, deadline, package_root,
                             portal_fixture=artifact.get("name") == "claims-portal-browser")
            findings.extend(dict(row, run=run_info.get("id"), artifact=aid) for row in found)
            retries.discard(aid)
            scanned_max = max(scanned_max, aid)
        except DownloadGone:
            retries.discard(aid)
            scanned_max = max(scanned_max, aid)
            permanent.add(aid)
            errors.append("artifact-expired")
        except ScanError as error:
            retries.add(aid)
            errors.append(f"artifact:{error}")
    section.update({"cursor_id": scanned_max, "retry_ids": sorted(retries), "permanent_gap_ids": sorted(permanent), "scanned_count": int(section.get("scanned_count") or 0) + len(by_id) - len(retries)})
    return findings, errors, section


def run_dependency_gate(command: str, cwd: Path) -> str | None:
    if not command:
        return None
    try:
        proc = subprocess.run(command, cwd=cwd, shell=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=900)
    except subprocess.TimeoutExpired:
        return "dependency-gate-timeout"
    if proc.returncode == 0:
        return None
    # 依赖门禁脚本只输出漏洞 id/包名/CVSS；保留该 stdout 让告警可执行。
    # stderr 不转发，避免把下载/运行时噪声或环境细节带进公开 Actions 日志。
    stdout = proc.stdout.decode("utf-8", "replace").strip()
    if stdout:
        print(stdout[-4000:])
    return f"dependency-gate-exit-{proc.returncode}"


def rpc_request(url: str, headers: dict[str, str], method: str, params: object) -> object:
    body = json.dumps({"id": 1, "method": method, "params": params}, ensure_ascii=False).encode()
    req = urllib.request.Request(url.rstrip("/") + "/rpc", data=body, method="POST", headers={
        "Content-Type": "application/json", "Accept": "application/json", **headers,
    })
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            payload = json.loads(resp.read().decode())
    except urllib.error.HTTPError as error:
        raise ScanError(f"ops-alert-http-{error.code}") from error
    except (OSError, urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
        raise ScanError(f"ops-alert-{type(error).__name__}") from error
    if payload.get("error"):
        raise ScanError("ops-alert-rpc-denied")
    return payload.get("result")


def checked_pending(items: dict) -> dict:
    if not isinstance(items, dict):
        raise ScanError("review-state-invalid")
    for key, value in items.items():
        if not (re.fullmatch(r"[a-f0-9]{32}", key) and isinstance(value, list) and len(value) == 2
                and all(isinstance(x, str) for x in value)
                and re.fullmatch(r"[\w.-]{1,75}", value[0], re.ASCII)
                and re.fullmatch(r"(?:[0-9a-f]{40}|run-[0-9]{1,20}|unknown)", value[1])):
            raise ScanError("review-state-invalid")
    return dict(items)


def reconcile_reviews(root: Path, state: dict, findings: list[dict]) -> list[dict]:
    pending = checked_pending(state.get("open_reviews", {}))
    path = root / ".github/security-scan-reviews.json"
    reviews = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if not isinstance(reviews, dict) or any(not re.fullmatch(r"[0-9a-f]{32}", key)
            or value not in ("fixed", "false-positive", "revoked") for key, value in reviews.items()):
        raise ScanError("review-decisions-invalid")
    for row in findings:
        info = [row["rule_id"], row["commit"], row["file"], row.get("line"), row.get("run"), row.get("artifact")]
        review = hashlib.sha256(json.dumps(info).encode()).hexdigest()[:32]
        location = "run-" + str(row["run"]) if row.get("run") else row["commit"]
        pending[review] = [row["rule_id"], location]
    for key in reviews:
        pending.pop(key, None)
    checked_pending(pending)
    if pending or "open_reviews" in state:
        state["open_reviews"] = pending
    return [{"rule_id": rule, "commit": location, "review": key} for key, (rule, location) in pending.items()]


def review_title(repo: str, row: dict, errors: list[str]) -> str:
    kind = "发现及执行错误" if errors and row else "执行错误" if errors else "待复核"
    location = str(row.get("commit", ""))
    if not re.fullmatch(r"(?:[0-9a-f]{40}|run-[0-9]{1,20}|unknown)", location):
        location = ""
    rule = str(row.get("rule_id", ""))
    if not re.fullmatch(r"[a-zA-Z0-9_.-]{1,75}", rule):
        rule = ""
    return f"security-scan {kind} {repo} {rule} {location} {row.get('review', '')}"[:200]


def send_ops_alert(repo: str, findings: list[dict], errors: list[str]) -> None:
    url = os.environ.get("OPS_ALERT_COMPANY_URL", "").strip()
    key = os.environ.get("OPS_ALERT_COMPANY_KEY", "").strip()
    if not url or not key:
        raise ScanError("ops-alert-config-missing")
    ns = os.environ.get("OPS_ALERT_COMPANY_NS", "company").strip() or "company"
    db = os.environ.get("OPS_ALERT_COMPANY_DB", "main").strip() or "main"
    access = os.environ.get("OPS_ALERT_COMPANY_ACCESS", "ops_alert_writer").strip() or "ops_alert_writer"
    signin = rpc_request(url, {}, "signin", [{"NS": ns, "DB": db, "AC": access, "key": key}])
    token = signin if isinstance(signin, str) else (signin or {}).get("access") or (signin or {}).get("token")
    if not token:
        raise ScanError("ops-alert-signin-invalid")
    today = utcnow().date().isoformat()
    repo_slug = repo.rsplit("/", 1)[-1]
    alert = {
        "source": "surreal-ck-host",
        "key": f"security-scan:{repo_slug}:{today}"[:200],
        "severity": "critical",
        "title": f"security-scan 失败：{repo_slug}"[:200],
        "detail": {
            "count": len(findings),
            "failures": len(errors),
            "attempts": 1,
            "exitCode": 1,
        },
        "occurred_at": iso_now(),
    }
    for row in findings or [{}]:
        alert["title"] = review_title(repo_slug, row, errors)
        alert["key"] = f"security-scan:{repo_slug}:{today}:{row.get('review', 'execution')}"[:200]
        if row.get("coverage"):
            ref = row["coverage"]
            alert.update(key=f"security-scan:{repo_slug}:log:{ref}",
                         title=f"security-scan {repo_slug} 待核对日志 run:attempt {ref} 无扫描回执",
                         severity="warning", detail={"count":1,"failures":0,"attempts":1,"exitCode":0})
        result = rpc_request(url, {"Authorization": f"Bearer {token}", "surreal-ns": ns, "surreal-db": db},
                             "query", ["fn::ops_alert_report($source, $key, $severity, $title, $detail, <datetime>$occurred_at)",
                                        {name: alert[name] for name in ("source", "key", "severity", "title", "detail", "occurred_at")}])
        if not isinstance(result, list) or not result or result[0].get("status") != "OK":
            raise ScanError("ops-alert-write-failed")



def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""))
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--gitleaks", default=os.environ.get("GITLEAKS_BIN", "gitleaks"))
    parser.add_argument("--dependency-command", default="")
    parser.add_argument("--state-file", type=Path)
    parser.add_argument("--ref-name", default=os.environ.get("GITHUB_REF_NAME", "main"))
    parser.add_argument("--no-save", action="store_true")
    return parser.parse_args()


def main_inner() -> int:
    args = parse_args()
    root = args.root.resolve()
    token = os.environ.get("GITHUB_TOKEN", "")
    if not args.repo:
        print("security-scan: missing repo", file=sys.stderr)
        return 2
    if not token and args.state_file is None:
        print("security-scan: missing GITHUB_TOKEN", file=sys.stderr)
        return 2
    if not os.environ.get("OPS_ALERT_COMPANY_URL", "").strip() or not os.environ.get("OPS_ALERT_COMPANY_KEY", "").strip():
        # 只在有 finding 时才要求告警配置会静默失配：配置缺失本身就是 fail-closed 扫描失败。
        print("security-scan: missing OPS_ALERT_COMPANY_URL/OPS_ALERT_COMPANY_KEY", file=sys.stderr)
        return 2
    errors: list[str] = []
    findings: list[dict] = []
    try:
        state, _sha = load_state(token, args.repo, root, args.state_file)
    except ScanError as error:
        print(f"security-scan: state read failed {error}")
        # 状态不可读时不能用空 cursor 重扫/覆写；直接 fail-closed 并告警。
        try:
            send_ops_alert(args.repo, [], [f"state-read:{error}"])
            print("security-scan ops_alert sent")
        except ScanError as alert_error:
            print(f"security-scan ops_alert failed {alert_error}", file=sys.stderr)
        return 1
    dep_error = run_dependency_gate(args.dependency_command, root)
    if dep_error:
        errors.append(dep_error)
    max_seconds = int(os.environ.get("SECURITY_SCAN_MAX_SECONDS", "2400") or "2400")
    deadline = time.monotonic() + max_seconds
    with tempfile.TemporaryDirectory(prefix="security-scan-") as tmp_name:
        tmp = Path(tmp_name)
        try:
            git_findings, git_state = scan_git(root, args.gitleaks, state, tmp, deadline)
            findings.extend(git_findings)
            # workflow_dispatch 可在临时分支做告警演练；git cursor 只跟随默认分支，
            # 否则删除演练分支后 main 与 cursor 不再是祖先链，后续扫描会 fail-closed。
            if args.ref_name == "main":
                state["git"] = {**dict(state.get("git") or {}), **git_state}
        except ScanError as error:
            errors.append(f"git:{error}")
        for kind, processor in (("runs", process_runs), ("artifacts", process_artifacts)):
            try:
                found, item_errors, section = processor(token, args.repo, args.gitleaks, state, tmp, deadline, root if kind == "artifacts" else None)
                findings.extend(found)
                errors.extend(item_errors)
                state[kind] = section
            except Exception as error:
                errors.append(f"{kind}:{type(error).__name__}")
    runs = state.get("runs", {})
    missing = runs.pop("_notify", [])
    counts = runs.get("last_counts", {})
    print("security-scan logs scanned={} no_jobs={} expired={} previous={} review={}".format(
        counts.get("scanned", 0), counts.get("empty", 0),
        counts.get("previous", 0) + len(missing), counts.get("previous", 0), len(missing)))
    if missing:
        print("::warning title=Log review::Operator review requested")
        send_ops_alert(args.repo, [{"coverage": item} for item in missing], [])
    findings = reconcile_reviews(root, state, findings)
    if findings:
        print(f"::error title=Security findings::Open reviews: {len(findings)}")
    if errors:
        print(f"::error title=Scan execution errors::Errors: {len(errors)}")
    print(f"security-scan summary findings={len(findings)} errors={len(errors)}")
    for error in errors:
        safe = re.sub(r"[^A-Za-z0-9:_.-]+", "-", str(error))[:160]
        print(f"security-scan error {safe}")
    alert_sent = False
    if findings or errors:
        try:
            send_ops_alert(args.repo, findings, errors)
        except ScanError as error:
            print(f"security-scan ops_alert failed {error}", file=sys.stderr)
            return 1
        print("security-scan ops_alert sent")
        alert_sent = True
    state_write_error = None
    if not args.no_save:
        try:
            save_state(token, args.repo, root, state, args.state_file)
        except ScanError as error:
            state_write_error = error
            print(f"security-scan state write failed {error}", file=sys.stderr)
    if state_write_error is not None:
        if not alert_sent:
            try:
                send_ops_alert(args.repo, findings, [*errors, f"state-write:{state_write_error}"])
            except ScanError as error:
                print(f"security-scan ops_alert failed {error}", file=sys.stderr)
            else:
                print("security-scan ops_alert sent")
        return 1
    return 1 if findings or errors else 0


def main() -> int:
    try:
        return main_inner()
    except Exception as error:
        # 任何未预期异常都不能静默：输出只含异常类名，告警 detail 也只做计数。
        print(f"security-scan fatal {type(error).__name__}", file=sys.stderr)
        repo = os.environ.get("GITHUB_REPOSITORY", "unknown/unknown")
        try:
            send_ops_alert(repo, [], [f"fatal:{type(error).__name__}"])
            print("security-scan ops_alert sent")
        except Exception as alert_error:
            print(f"security-scan ops_alert failed {type(alert_error).__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
