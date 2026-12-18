#!/usr/bin/env python3
"""将已停写的 RocksDB 数据逻辑导入专用 TiKV；不操作服务、流量或 RocksDB 目录。"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import time


spec = importlib.util.spec_from_file_location("upgrade", Path(__file__).with_name("surrealdb-upgrade.py"))
upgrade = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upgrade)

MANIFEST = "transfer.json"
ENDPOINT = re.compile(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/?")
# 8 是实测拐点：快照采集与导出都吃这个并发度，c4→c8 全量耗时近减半，
# c16 无进一步收益（服务端饱和）。调高前确认过快照 collect 也走同一并发参数。
MAX_DATABASE_WORKERS = 8
# 备份默认并发：宁可慢也不抢在线读流量（生产空闲约 3200 读/秒）；measure/迁移仍可用 MAX_DATABASE_WORKERS。
BACKUP_WORKERS = 4


def check_server(endpoint, backend, git_sha):
    url = ENDPOINT.fullmatch(endpoint)
    if not url or int(url[1]) > 65535:
        raise RuntimeError("必须提供显式端口的 127.0.0.1 HTTP 地址")
    capability = upgrade.request(endpoint + "/capabilities")
    # 稳态实例可能已升到兼容列表内的后续发布；升级流程本身仍按 TARGET 严格核对
    upgrade.validate_capability(capability, backend, upgrade.COMPATIBLE_RELEASES)
    if capability.get("build", {}).get("git_sha") != git_sha:
        raise RuntimeError("运行实例与核准的 Git SHA 不符")


def root_catalog(endpoint, auth):
    root = upgrade.sql(endpoint, auth, "INFO FOR ROOT;")
    supported = {"users", "namespaces", "defaults", "config", "nodes", "system"}
    if set(root["users"]) != {auth[0]} or any(value for key, value in root.items() if key not in supported):
        raise RuntimeError("存在需单独迁移的 root 级定义")
    defaults = root.get("defaults") or {}
    if defaults:
        if set(defaults) - {"namespace", "database"}:
            raise RuntimeError("存在不支持的默认命名空间配置")
        upgrade.identifier(defaults["namespace"])
        if "database" in defaults:
            upgrade.identifier(defaults["database"])
    return root["namespaces"], defaults, root.get("config", {})


def table_definition(info):
    # lives 和 migrations 是实例运行态元信息，逻辑导出仅携带表定义。
    return {key: value for key, value in info.items() if key not in ("lives", "migrations")}


def table_catalog(endpoint, auth, ns, db, tables):
    names = sorted(tables)
    statements = [f"INFO FOR TABLE {upgrade.identifier(name)};" for name in names]
    results = upgrade.sql_batch(endpoint, auth, statements, ns, db)
    return {
        name: table_definition(result)
        for name, result in zip(names, results, strict=True)
    }


def quota_state(endpoint, auth, ns, db):
    quota = f"INFO FOR QUOTA ON DATABASE {upgrade.identifier(db)}"
    result = upgrade.sql(endpoint, auth, quota + " STRUCTURE;", ns, db)
    if result.get("policy") is None:
        return None
    if result["ledger"]["usage_trusted"] is not True:
        raise RuntimeError("已有配额的用量账本不可信")
    # usage 不进清单：它是实时计数值而非定义。方案 C 无屏障——采集时刻的 usage
    # 与导出快照的行数没有可比性（写入在导出期间继续），恢复时 REBUILD 按数据
    # 重建，正确性锚点是逐表 counts 核对而非 usage 比对。
    return {
        "definition": upgrade.sql(endpoint, auth, quota + ";", ns, db),
        "rules": result["policy"]["rules"],
    }


# 只有备份入口可以显式登记这一个身份。迁移、恢复和验收仍按原策略拒绝 NS 用户。
BACKUP_VIEWER = "sck_claims_viewer"


def viewer_inventory(endpoint, auth):
    # 在引擎内投影；不能让 NS 用户的密码哈希、SCRAM 或 ACCESS 定义进入响应。
    # fork 在未选择 DB 时需要先 LET，不能直接在 RETURN 内联 INFO。
    _, _, info = upgrade.sql_batch(endpoint, auth, [
        "LET $src = (INFO FOR NS STRUCTURE)",
        "LET $raw = (INFO FOR NS)",
        """RETURN {
            databases: $raw.databases, fields: object::keys($raw),
            users: $src.users[*].{name,roles}, names: object::keys($raw.users),
            accesses: object::keys($raw.accesses), buckets: object::keys($raw.buckets)
        }""",
    ], "main")
    if (not isinstance(info, dict) or info.get("fields") != ["accesses", "buckets", "databases", "users"]
            or info.get("accesses") != [] or info.get("buckets") != []
            or not isinstance(info.get("databases"), dict)
            or (info.get("names"), info.get("users")) not in (
                ([], []), ([BACKUP_VIEWER], [{"name": BACKUP_VIEWER, "roles": ["VIEWER"]}]))):
        raise RuntimeError("命名空间定义与只读登记不符")
    return {"databases": info["databases"]}, bool(info["names"])


def snapshot(endpoint, auth, *, include_counts=True, viewer_observations=None, workers=MAX_DATABASE_WORKERS):
    namespaces, defaults, config = root_catalog(endpoint, auth)
    if not namespaces:
        raise RuntimeError("来源没有可迁移的命名空间")
    output = {}
    entries = []
    for ns, definition in sorted(namespaces.items()):
        upgrade.identifier(ns)
        if viewer_observations is not None and ns == "main":
            metadata, present = viewer_inventory(endpoint, auth)
            viewer_observations.append(present)
        else:
            metadata = upgrade.sql(endpoint, auth, "INFO FOR NS;", ns)
        if any(value for key, value in metadata.items() if key != "databases"):
            raise RuntimeError("存在需单独迁移的命名空间级定义")
        output[ns] = {"definition": definition, "databases": {}}
        for db, ddl in sorted(metadata["databases"].items()):
            upgrade.identifier(db)
            entries.append((ns, db, ddl))
    if not entries:
        raise RuntimeError("来源没有可迁移的数据库")

    def collect(entry):
        ns, db, ddl = entry
        catalog = upgrade.sql(endpoint, auth, "INFO FOR DB;", ns, db)
        tables = catalog["tables"]
        metadata = {
            "definition": ddl,
            "catalog": catalog,
            "tables": table_catalog(endpoint, auth, ns, db, tables),
            "quota": quota_state(endpoint, auth, ns, db),
        }
        if include_counts:
            metadata["counts"] = upgrade.database_counts(endpoint, auth, ns, db, tables)
        return ns, db, metadata

    with ThreadPoolExecutor(max_workers=workers) as pool:
        for ns, db, metadata in pool.map(collect, entries):
            output[ns]["databases"][db] = metadata
    return {"namespaces": output, "defaults": defaults, "config": config}


# 字符串字面量（完整、支持反斜杠转义）| 括号 | 裸引号（跨行字符串的起点）。
# 完整字符串优先匹配；裸引号兜底——它意味着字符串在本行内没有闭合。
_TOKEN_RE = re.compile(
    rb'''"(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\'|[\[\]{}\'"]''')
_CLOSE_RE = {
    b"'": re.compile(rb"\\.|\'"),
    b'"': re.compile(rb'\\.|"'),
}


def count_export_rows(path):
    """从导出文件内容统计每表行数——与数据天然一致，不依赖任何在线查询。

    导出按 `-- TABLE DATA: <table>` 分节，每节一个或多个 `INSERT [ {...}, ... ];`。
    行数 = 数组顶层对象个数：扫描时跟踪字符串与括号深度，深度 1（数组层）上的
    `{` 开一新行。SurrealQL 字符串用单双引号，反斜杠转义，可跨行——
    节标题与注释行只在「深度 0 且不在字符串内」时才承认，用户正文里换行后
    以 -- 开头、或含 `-- TABLE DATA: ` 的文本不会被误判。
    """
    counts = {}
    table = None
    depth = 0
    in_string = None
    in_row = False
    with open(path, "rb") as source:
        for line in source:
            pos = 0
            # 行首继承状态：字符串可能跨行——先找它在本行的闭合点。
            if in_string is not None:
                close = None
                for hit in _CLOSE_RE[in_string].finditer(line):
                    if hit.group() == in_string:
                        close = hit.end()
                        break
                if close is None:
                    continue  # 整行都在字符串内
                in_string = None
                pos = close
            elif depth == 0:
                stripped = line.strip()
                if stripped.startswith(b"-- TABLE DATA: "):
                    table = stripped[len(b"-- TABLE DATA: "):].strip().decode("utf-8")
                    counts.setdefault(table, 0)
                    depth = 0
                    in_row = False
                    continue
                if stripped.startswith(b"--"):
                    continue
                if table is None:
                    continue
                if stripped.startswith(b"INSERT"):
                    bracket = line.find(b"[", pos)
                    if bracket < 0:
                        continue
                    depth = 1
                    pos = bracket + 1
                else:
                    continue  # 非数据行（DEFINE/OPTION/空行）
            if table is None:
                continue
            for token in _TOKEN_RE.finditer(line, pos):
                text = token.group()
                head = text[:1]
                if head in (b"'", b'"'):
                    if len(text) == 1:
                        # 裸引号：字符串开启且本行未闭合——其余内容全是字符串。
                        in_string = text
                        break
                    continue  # 完整字符串：与计数无关
                if head in (b"[", b"{"):
                    if head == b"{" and depth == 1 and not in_row:
                        counts[table] += 1
                        in_row = True
                    depth += 1
                else:  # ] 或 }
                    depth -= 1
                    if head == b"}" and depth == 1:
                        in_row = False
    return counts


def without_counts(catalog):
    return {
        **catalog,
        "namespaces": {
            ns: {
                **namespace,
                "databases": {
                    db: {key: value for key, value in metadata.items() if key != "counts"}
                    for db, metadata in namespace["databases"].items()
                },
            }
            for ns, namespace in catalog["namespaces"].items()
        },
    }


def databases(catalog):
    return ((ns, db, meta) for ns, cfg in catalog.items() for db, meta in cfg["databases"].items())


def private_workspace(path):
    if path.is_symlink() or not path.is_dir():
        raise RuntimeError("数据包必须位于非符号链接目录")
    if path.stat().st_uid != os.geteuid() or path.stat().st_mode & 0o077:
        raise RuntimeError("数据包目录必须由当前操作用户独占")


def capture_db_metadata(endpoint, auth, ns, db, ddl):
    catalog = upgrade.sql(endpoint, auth, "INFO FOR DB;", ns, db)
    tables = catalog["tables"]
    return {
        "definition": ddl,
        "catalog": catalog,
        "tables": table_catalog(endpoint, auth, ns, db, tables),
        "quota": quota_state(endpoint, auth, ns, db),
    }


def export_db_stable(endpoint, auth, ns, db, ddl, raw, restore, attempts=3):
    """方案 C 逐库自洽导出：元数据采集与导出之间不设全局屏障，靠「采集→导出→复核」
    重试收敛。复核只比较定义类元数据（目录/表结构/配额 definition+rules）——
    配额 usage 等实时计数值不参与（quota_state 本就只采定义）。复核发现 DDL 漂移
    （迁移/建表/删表在跑）即整库重采重导；连续 attempts
    次仍漂移则判失败——导出本身是单事务一致快照，但清单必须准确描述它，持久漂移
    意味着无法确知清单对应哪份内容。库在导出中途被删除（归档）抛 FileNotFoundError
    语义由调用方按 NS 复核区分。"""
    for attempt in range(attempts):
        # 重试前清理上一轮的半成品：private_file 排他创建，不清理会直接 FileExistsError。
        for stale in (raw, restore,
                      raw.with_name(raw.name + ".stderr.log"),
                      restore.with_name(restore.name + ".import.stderr.log")):
            stale.unlink(missing_ok=True)
        meta = capture_db_metadata(endpoint, auth, ns, db, ddl)
        upgrade.export_database(endpoint, auth, ns, db, raw)
        access = upgrade.transform_export(raw, restore)
        check = capture_db_metadata(endpoint, auth, ns, db, ddl)
        if check == meta:
            return meta, access
    raise RuntimeError(f"库 {ns}/{db} 导出期间 DDL 持续漂移（迁移在跑？），无法得到自洽清单")


def export_bundle(endpoint, auth, path, *, allow_backup_viewer=False, workers=4):
    """方案 C：无全局屏障。每个库各自是单事务一致快照；行数从导出内容统计；
    配额用量不比对（恢复时 REBUILD 从数据重建，构造性一致）。库间时间差由
    应用层 reconciliation/refresh/saga 补偿收敛（跨库引用分析 2026-12-16）。"""
    phase_t0 = time.monotonic()
    phase_marks = {}

    def phase_log(phase):
        phase_marks[phase] = time.monotonic() - phase_t0
        print(f"export-bundle-phase {phase} {phase_marks[phase]:.2f}s", file=sys.stderr)

    path.mkdir(mode=0o700)
    private_workspace(path)
    # 集群级枚举：命名空间/库清单与实例配置。枚举后新建的库不进本次备份（正确语义，
    # 下次备份覆盖）；枚举后被删的库按归档跳过并记录。
    namespaces, defaults, config = root_catalog(endpoint, auth)
    if not namespaces:
        raise RuntimeError("来源没有可迁移的命名空间")
    viewer_observations = []
    entries = []
    ns_definitions = {}
    for ns, definition in sorted(namespaces.items()):
        upgrade.identifier(ns)
        if allow_backup_viewer and ns == "main":
            metadata, present = viewer_inventory(endpoint, auth)
            viewer_observations.append(present)
        else:
            metadata = upgrade.sql(endpoint, auth, "INFO FOR NS;", ns)
        if any(value for key, value in metadata.items() if key != "databases"):
            raise RuntimeError("存在需单独迁移的命名空间级定义")
        ns_definitions[ns] = definition
        for db, ddl in sorted(metadata["databases"].items()):
            upgrade.identifier(db)
            entries.append((ns, db, ddl))
    if not entries:
        raise RuntimeError("来源没有可迁移的数据库")
    phase_log("enumerate")

    def export_entry(entry):
        i, (ns, db, ddl) = entry
        raw = path / f"{i}.surql"
        restore = path / f"{i}.import.surql"
        try:
            meta, access = export_db_stable(endpoint, auth, ns, db, ddl, raw, restore)
        except Exception as error:
            # 库可能在枚举后被删除（归档）：复核 NS 清单确认消失则跳过记录，否则失败。
            current = upgrade.sql(endpoint, auth, "INFO FOR NS;", ns)["databases"]
            if db not in current:
                return {"skipped": True, "ns": ns, "db": db, "reason": str(error)}
            raise
        counts = count_export_rows(restore)
        meta["counts"] = counts
        return {"skipped": False, "ns": ns, "db": db, "meta": meta,
                "artifact": {
                    "file_index": i,
                    "sha256": upgrade.digest(restore),
                    "access_key_replacements": access["replacements"],
                }}

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(export_entry, enumerate(entries)))
    phase_log("export-done")

    # 空命名空间（无数据库）也必须进清单——否则恢复会丢掉它们。
    output = {ns: {"definition": definition, "databases": {}}
              for ns, definition in ns_definitions.items()}
    artifacts = []
    skipped = []
    for result in results:
        ns, db = result["ns"], result["db"]
        if result["skipped"]:
            skipped.append({"namespace": ns, "database": db, "reason": result["reason"]})
            continue
        output[ns]["databases"][db] = result["meta"]
    # artifacts 紧凑排列，与 catalog 的库枚举同序（pool.map 保序，跳过的库两边都剔除）；
    # 文件名按 artifact["file_index"]（原枚举序号）取。
    artifacts = [result["artifact"] for result in results if not result["skipped"]]
    catalog = {"namespaces": output, "defaults": defaults, "config": config}
    with upgrade.private_file(path / MANIFEST) as f:
        f.write(json.dumps({"version": 2, "catalog": catalog,
                            "artifacts": artifacts, "skipped": skipped}).encode())
    return {"namespaces": len(output), "databases": len(artifacts),
            "skipped": len(skipped),
            "phase_seconds": {k: round(v, 2) for k, v in phase_marks.items()}}


def read_bundle(path):
    private_workspace(path)
    manifest = path / MANIFEST
    private_artifact(manifest)
    data = json.loads(manifest.read_text())
    if data.get("version") not in (1, 2):
        raise RuntimeError("不支持的数据包版本")
    return data


def private_artifact(path):
    if not path.is_file() or path.is_symlink():
        raise RuntimeError("数据包只接受普通文件")
    info = path.stat()
    if info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise RuntimeError("数据包文件必须由当前操作用户独占")


def restore_query_timeout(endpoint, auth, value):
    if not isinstance(value, str) or not value:
        raise RuntimeError("恢复目标的 QUERY_TIMEOUT 配置无法还原")
    # 值先经 JSON 字符串转义，再由引擎按 duration 解释；不能拼接成 SurrealQL 代码片段。
    upgrade.sql(endpoint, auth, f"ALTER SYSTEM QUERY_TIMEOUT {json.dumps(value)};")


def cleanup_failed_restore(endpoint, auth):
    """把已通过空目标检查的隔离恢复目标清回空目录。"""
    try:
        upgrade.sql(endpoint, auth, "REMOVE CONFIG IF EXISTS DEFAULT;")
        namespaces, _, _ = root_catalog(endpoint, auth)
        for namespace in sorted(namespaces):
            upgrade.sql(endpoint, auth, f"REMOVE NAMESPACE {upgrade.identifier(namespace)};",
                        timeout=upgrade.TRANSFER_TIMEOUT)
        namespaces, defaults, _ = root_catalog(endpoint, auth)
        if namespaces or defaults:
            raise RuntimeError("命名空间或默认目录仍存在")
    except Exception as error:
        raise RuntimeError("恢复失败后的隔离目标清理不完整；丢弃该目标") from error


def restore_bundle(endpoint, auth, path, allow_key_rotation):
    data = read_bundle(path)
    catalog, artifacts = data["catalog"], data["artifacts"]
    entries = list(databases(catalog["namespaces"]))
    if not entries or len(entries) != len(artifacts):
        raise RuntimeError("数据包不完整")
    if not allow_key_rotation and any(x["access_key_replacements"] for x in artifacts):
        raise RuntimeError("数据包需要明确授权轮换现有 access 签发密钥")
    for artifact in artifacts:
        file_index = artifact.get("file_index")
        if file_index is None:
            # 旧版（version 1）清单：文件按位置序号
            file_index = artifacts.index(artifact)
        restore = path / f"{file_index}.import.surql"
        private_artifact(restore)
        if upgrade.digest(restore) != artifact["sha256"]:
            raise RuntimeError("数据包文件校验失败")
    namespaces, defaults, config = root_catalog(endpoint, auth)
    if namespaces or defaults:
        raise RuntimeError("恢复目标必须为空")
    if config != catalog["config"]:
        raise RuntimeError("恢复目标的实例配置与来源不符")
    query_timeout = config.get("QUERY_TIMEOUT")
    try:
        # HTTP /import 的多语句流共享创建时的 query deadline；大归档可能超过
        # 该预算。大表全量计数验收同样可能超过单条语句的生产预算。隔离目标在
        # 导入和验收窗口内解除该预算，完成验收后先还原再返回。
        if query_timeout is not None:
            upgrade.sql(endpoint, auth, "ALTER SYSTEM DROP QUERY_TIMEOUT;")
        for ns, cfg in catalog["namespaces"].items():
            upgrade.identifier(ns)
            upgrade.sql(endpoint, auth, cfg["definition"])
        for artifact, (ns, db, meta) in zip(artifacts, entries, strict=True):
            file_index = artifact.get("file_index")
            if file_index is None:
                file_index = entries.index((ns, db, meta))
            upgrade.identifier(db)
            # 单库导入单元重试：TiKV 锁解析/事务冲突是分布式存储的常态瞬时错误，
            # 灾难恢复不应因此整体失败。库由本流程独占新建——失败后 REMOVE 重建
            # 是幂等前提（重导同 ID 行不会冲突翻倍）。
            for attempt in range(3):
                try:
                    upgrade.sql(endpoint, auth, meta["definition"], ns)
                    # 分块开关（默认整灌）：SCK_CHUNKED_IMPORT=1 才走分块路径。
                    # 分词器逐字节保留重写+模糊锁定前，分块曾因删字节腐蚀数据——
                    # 修复实证前生产恢复保守整灌；大文件死锁是 rocksdb 特有，
                    # TiKV 整灌无此问题。
                    if os.environ.get("SCK_CHUNKED_IMPORT") == "1":
                        upgrade.import_database_chunked(
                            endpoint, auth, ns, db, path / f"{file_index}.import.surql",
                            state_path=path / f"{file_index}.import.chunked-state.json")
                    else:
                        upgrade.http_transfer(endpoint, auth, ns, db, path / f"{file_index}.import.surql", importing=True)
                    if meta["quota"] is not None:
                        upgrade.sql(endpoint, auth, meta["quota"]["definition"], ns, db)
                        upgrade.sql(endpoint, auth, f"REBUILD QUOTA IF NEEDED ON DATABASE {upgrade.identifier(db)};", ns, db)
                    break
                except Exception:
                    upgrade.sql(endpoint, auth, f"REMOVE DATABASE IF EXISTS {upgrade.identifier(db)};", ns,
                                timeout=upgrade.TRANSFER_TIMEOUT)
                    if attempt == 2:
                        raise
                    # http_transfer 的错误日志是排他创建——重试前必须清掉上一轮残留
                    stale = path / f"{file_index}.import.surql.import.stderr.log"
                    stale.unlink(missing_ok=True)
                    (path / f"{file_index}.import.chunked-state.json").unlink(missing_ok=True)
                    time.sleep(2 * (attempt + 1))
        defaults = catalog["defaults"]
        if defaults:
            definition = f"DEFINE CONFIG DEFAULT NAMESPACE {upgrade.identifier(defaults['namespace'])}"
            if "database" in defaults:
                definition += f" DATABASE {upgrade.identifier(defaults['database'])}"
            upgrade.sql(endpoint, auth, definition + ";")
        verification_config = None
        if query_timeout is not None:
            verification_config = {**config, "QUERY_TIMEOUT": None}
        result = verify_bundle(endpoint, auth, path, config_override=verification_config)
        if query_timeout is not None:
            restore_query_timeout(endpoint, auth, query_timeout)
            _, _, final_config = root_catalog(endpoint, auth)
            if final_config != config:
                raise RuntimeError("恢复目标的 QUERY_TIMEOUT 配置无法还原")
        return result
    except Exception:
        # 清理大量部分导入同样可能超过实例 query deadline；在清理窗口内再次解除，
        # 清理结束后无论成败都尽量还原实例预算。
        if query_timeout is not None:
            upgrade.sql(endpoint, auth, "ALTER SYSTEM DROP QUERY_TIMEOUT;")
        try:
            cleanup_failed_restore(endpoint, auth)
        finally:
            if query_timeout is not None:
                restore_query_timeout(endpoint, auth, query_timeout)
        raise


def verify_bundle(endpoint, auth, path, *, config_override=None):
    expected = read_bundle(path)["catalog"]
    if config_override is not None:
        expected = {**expected, "config": config_override}
    namespaces = expected["namespaces"]
    # 已生成的旧清单可能包含运行态字段，按同一规则比较。
    for _, _, metadata in databases(namespaces):
        metadata["tables"] = {name: table_definition(info) for name, info in metadata["tables"].items()}
    if snapshot(endpoint, auth) != expected:
        raise RuntimeError("命名空间、目录定义、记录数或配额状态校验失败")
    return {"namespaces": len(namespaces), "databases": sum(1 for _ in databases(namespaces))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["export", "restore", "verify"])
    parser.add_argument("--bundle", required=True, type=Path)
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--git-sha", required=True)
    parser.add_argument("--confirm-isolated-and-fenced", action="store_true")
    parser.add_argument("--allow-access-key-rotation", action="store_true")
    args = parser.parse_args()
    if os.geteuid() != 0 or not args.confirm_isolated_and_fenced:
        raise RuntimeError("必须由 root 确认可写流量已隔离、目标集群专用且未接入应用")
    if not re.fullmatch(r"[0-9a-f]{40}", args.git_sha):
        raise RuntimeError("必须提供核准的完整 Git SHA")
    endpoint = args.endpoint.rstrip("/")
    check_server(endpoint, "rocksdb" if args.mode == "export" else "tikv", args.git_sha)
    auth = upgrade.credentials()
    if args.mode == "export":
        result = export_bundle(endpoint, auth, args.bundle)
    elif args.mode == "restore":
        result = restore_bundle(endpoint, auth, args.bundle, args.allow_access_key_rotation)
    else:
        result = verify_bundle(endpoint, auth, args.bundle)
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as exc:
        sys.exit(str(exc))
    except (ValueError, OSError, KeyError, TypeError):
        sys.exit("迁移失败；检查受保护的本机证据和运行实例，不要启用业务写入")
