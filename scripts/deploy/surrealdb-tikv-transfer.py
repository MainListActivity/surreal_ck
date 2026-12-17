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
    return {
        "definition": upgrade.sql(endpoint, auth, quota + ";", ns, db),
        "rules": result["policy"]["rules"],
        "usage": result["usage"],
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


def export_bundle(endpoint, auth, path, *, allow_backup_viewer=False, workers=MAX_DATABASE_WORKERS,
                  ready_file=None, armed_file=None, armed_timeout=300):
    phase_t0 = time.monotonic()
    phase_marks = {}

    def phase_log(phase):
        phase_marks[phase] = time.monotonic() - phase_t0
        print(f"export-bundle-phase {phase} {phase_marks[phase]:.2f}s", file=sys.stderr)

    path.mkdir(mode=0o700)
    private_workspace(path)
    before = [] if allow_backup_viewer else None
    catalog = snapshot(endpoint, auth, viewer_observations=before, workers=workers)
    phase_log("before-snapshot")

    if ready_file is not None and armed_file is not None:
        # 屏障前/屏障内握手：快照采集（本函数至此的全部工作）不消耗写暂停预算。
        # 就绪标记告知编排器可以武装屏障；之后本进程等编排器的 armed 标记再导出——
        # 导出绝不在屏障覆盖之外开始。快照到武装之间的 DDL 漂移由导出后目录复核
        # 判失败（安全方向；凌晨窗口稀有事件）。
        phase_log("ready")
        Path(ready_file).write_text("ready\n")
        deadline = time.monotonic() + armed_timeout
        while not Path(armed_file).exists():
            if time.monotonic() >= deadline:
                raise RuntimeError("等待编排器屏障武装超时——备份不执行")
            time.sleep(0.5)

    def export_entry(entry):
        i, (ns, db, _) = entry
        raw = path / f"{i}.surql"
        restore = path / f"{i}.import.surql"
        upgrade.export_database(endpoint, auth, ns, db, raw)
        access = upgrade.transform_export(raw, restore)
        return {
            "sha256": upgrade.digest(restore),
            "access_key_replacements": access["replacements"],
        }

    phase_log("export-start")
    with ThreadPoolExecutor(max_workers=workers) as pool:
        artifacts = list(pool.map(export_entry, enumerate(databases(catalog["namespaces"]))))
    phase_log("export-done")
    # 来源已围栏。保留导出前的完整计数供恢复核对，导出后只重查目录和可信用量。
    after = [] if allow_backup_viewer else None
    final = snapshot(endpoint, auth, include_counts=False, viewer_observations=after, workers=workers)
    phase_log("after-snapshot")
    if final != without_counts(catalog) or before != after:
        raise RuntimeError("导出期间数据目录或配额状态发生变化")
    with upgrade.private_file(path / MANIFEST) as f:
        f.write(json.dumps({"version": 1, "catalog": catalog, "artifacts": artifacts}).encode())
    # 屏障内时长 = export-start 到 after-snapshot（握手形态下 before-snapshot 在屏障外）。
    # 无握手形态（measure/恢复演练）整段都在等效屏障内，调用方按 fence_seconds 口径解读。
    in_barrier = None
    if "export-start" in phase_marks and "after-snapshot" in phase_marks:
        in_barrier = round(phase_marks["after-snapshot"] - phase_marks["export-start"], 2)
    return {"namespaces": len(catalog["namespaces"]), "databases": len(artifacts),
            "phase_seconds": {k: round(v, 2) for k, v in phase_marks.items()},
            "in_barrier_seconds": in_barrier}


def read_bundle(path):
    private_workspace(path)
    manifest = path / MANIFEST
    private_artifact(manifest)
    data = json.loads(manifest.read_text())
    if data.get("version") != 1:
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
    for i, artifact in enumerate(artifacts):
        restore = path / f"{i}.import.surql"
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
        for i, (ns, db, meta) in enumerate(entries):
            upgrade.identifier(db)
            upgrade.sql(endpoint, auth, meta["definition"], ns)
            upgrade.http_transfer(endpoint, auth, ns, db, path / f"{i}.import.surql", importing=True)
            if meta["quota"] is not None:
                upgrade.sql(endpoint, auth, meta["quota"]["definition"], ns, db)
                upgrade.sql(endpoint, auth, f"REBUILD QUOTA IF NEEDED ON DATABASE {upgrade.identifier(db)};", ns, db)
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
