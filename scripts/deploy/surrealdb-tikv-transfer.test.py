from collections import Counter
from copy import deepcopy
import hashlib
import importlib.util
import json
import re
from pathlib import Path
import tempfile
from threading import Event
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "transfer", Path(__file__).with_name("surrealdb-tikv-transfer.py")
)
transfer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transfer)


class TransferTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.bundle = Path(directory.name)
        self.dump = self.bundle / "0.import.surql"
        self.dump.write_bytes(b"synthetic test data")
        self.manifest = {
            "version": 1,
            "catalog": {
                "namespaces": {"ns": {"definition": "DEFINE NAMESPACE ns", "databases": {"db": {}}}},
                "defaults": {},
                "config": {},
            },
            "artifacts": [{"sha256": transfer.upgrade.digest(self.dump), "access_key_replacements": 1}],
        }
        manifest = self.bundle / transfer.MANIFEST
        manifest.write_text(json.dumps(self.manifest))
        for path in (self.dump, manifest):
            path.chmod(0o600)

    def test_viewer_validation_is_exact_and_never_exposes_user_details(self):
        name = "sck_claims_viewer"
        viewer = {"name": name, "roles": ["VIEWER"]}
        info = {"fields": ["accesses", "buckets", "databases", "users"],
                "accesses": [], "buckets": [], "databases": {}, "users": [viewer], "names": [name]}
        with patch.object(transfer.upgrade, "sql_batch") as query:
            for present in (False, True):
                query.return_value = [None, None, info if present else dict(info, names=[], users=[])]
                self.assertEqual(transfer.viewer_inventory("local", ()), ({"databases": {}}, present))
                self.assertEqual(query.call_args.args[-1], "main")
            for mutation in ({"users": []}, {"names": []}, {"names": [name, "another"]},
                             {"users": [viewer, viewer]}, {"users": [dict(viewer, name="another")]},
                             {"accesses": ["fixture"]}, {"buckets": ["fixture"]},
                             {"fields": info["fields"] + ["unknown"]}, {"users": None},
                             {"users": [dict(viewer, hash="synthetic-marker")]},
                             *({"users": [dict(viewer, roles=roles)]} for roles in (
                                 ["OWNER"], ["EDITOR"], ["VIEWER", "EDITOR"], [], "VIEWER", None))):
                query.return_value = [None, None, dict(info, **mutation)]
                with self.assertRaisesRegex(RuntimeError, "^命名空间定义与只读登记不符$"):
                    transfer.viewer_inventory("local", ())

    def test_default_and_other_namespaces_remain_closed(self):
        for ns, observations in (("main", None), ("other", [])):
            with (patch.object(transfer, "root_catalog", return_value=({ns: "ddl"}, {}, {})),
                  patch.object(transfer.upgrade, "sql", return_value={"users": {"sck_claims_viewer": "ddl"}}),
                  patch.object(transfer, "viewer_inventory") as check, self.assertRaises(RuntimeError)):
                transfer.snapshot("local", (), viewer_observations=observations)
            check.assert_not_called()

    def test_exemption_observed_once_at_enumeration_and_not_in_manifest(self):
        catalog = {"databases": {"db": "ddl"}}
        out = self.bundle / "export-viewer"
        def fake_transform(raw, restore):
            restore.write_bytes(b"-- TABLE DATA: t\n")
            return {"replacements": 0}
        with (patch.object(transfer, "root_catalog", return_value=({"main": "ddl"}, {}, {})),
              patch.object(transfer, "viewer_inventory", return_value=(catalog, True)) as check,
              patch.object(transfer.upgrade, "sql", return_value={"tables": {}}),
              patch.object(transfer, "quota_state", return_value=None),
              patch.object(transfer.upgrade, "export_database"),
              patch.object(transfer.upgrade, "transform_export", side_effect=fake_transform),
              patch.object(transfer.upgrade, "digest", return_value="fixture")):
            transfer.export_bundle("local", (), out, allow_backup_viewer=True)
            # 方案 C 无全局复核：viewer 只在枚举时观察一次
            self.assertEqual(check.call_count, 1)
            self.assertNotIn("viewer", (out / transfer.MANIFEST).read_text())

    def test_rotation_requires_operator_acknowledgment_before_any_target_call(self):
        with patch.object(transfer, "root_catalog") as target:
            with self.assertRaisesRegex(RuntimeError, "轮换"):
                transfer.restore_bundle("target", ("root", "dummy"), self.bundle, False)
            target.assert_not_called()

    def test_checksum_mismatch_never_contacts_target(self):
        self.dump.write_bytes(b"changed")
        with patch.object(transfer, "root_catalog") as target:
            with self.assertRaisesRegex(RuntimeError, "文件校验失败"):
                transfer.restore_bundle("target", ("root", "dummy"), self.bundle, True)
            target.assert_not_called()

    def test_nonempty_target_never_replays_statements(self):
        with patch.object(transfer, "root_catalog", return_value=({"existing": {}}, {}, {})):
            with patch.object(transfer.upgrade, "sql") as sql:
                with self.assertRaisesRegex(RuntimeError, "目标必须为空"):
                    transfer.restore_bundle("target", ("root", "dummy"), self.bundle, True)
                sql.assert_not_called()

    def restorable_database(self):
        database = self.manifest["catalog"]["namespaces"]["ns"]["databases"]["db"]
        database.update({
            "definition": "DEFINE DATABASE db",
            "catalog": {"tables": {}},
            "tables": {},
            "counts": {},
            "quota": None,
        })
        (self.bundle / transfer.MANIFEST).write_text(json.dumps(self.manifest))

    def test_failed_import_removes_partial_target_before_reraising(self):
        self.restorable_database()
        self.manifest["catalog"]["config"] = {"QUERY_TIMEOUT": "30s"}
        (self.bundle / transfer.MANIFEST).write_text(json.dumps(self.manifest))
        catalogs = [({}, {}, {"QUERY_TIMEOUT": "30s"}), ({"ns": "ddl"}, {}, {}), ({}, {}, {})]
        with (patch.object(transfer, "root_catalog", side_effect=catalogs),
              patch.object(transfer.upgrade, "sql") as sql,
              patch.object(transfer.upgrade, "http_transfer", side_effect=RuntimeError("import broke"))):
            with self.assertRaisesRegex(RuntimeError, "import broke"):
                transfer.restore_bundle("target", ("root", "dummy"), self.bundle, True)
        statements = [call.args[2] for call in sql.call_args_list]
        self.assertIn("REMOVE CONFIG IF EXISTS DEFAULT;", statements)
        self.assertIn("REMOVE NAMESPACE `ns`;", statements)
        remove_call = next(call for call in sql.call_args_list if call.args[2] == "REMOVE NAMESPACE `ns`;")
        self.assertEqual(remove_call.kwargs["timeout"], transfer.upgrade.TRANSFER_TIMEOUT)
        drops = [i for i, statement in enumerate(statements) if statement == "ALTER SYSTEM DROP QUERY_TIMEOUT;"]
        restores = [i for i, statement in enumerate(statements) if statement == 'ALTER SYSTEM QUERY_TIMEOUT "30s";']
        self.assertEqual(len(drops), 2)
        self.assertEqual(len(restores), 1)
        self.assertLess(drops[0], drops[1])
        self.assertLess(drops[1], statements.index("REMOVE CONFIG IF EXISTS DEFAULT;"))
        self.assertLess(statements.index("REMOVE CONFIG IF EXISTS DEFAULT;"), restores[0])

    def test_restore_retries_failed_import_after_drop_and_recreate(self):
        self.restorable_database()
        failures = [RuntimeError("lock resolution failed"), None]

        def flaky_import(endpoint, auth, ns, db, path, importing=False):
            outcome = failures.pop(0)
            if outcome is not None:
                raise outcome

        with (patch.object(transfer, "root_catalog", return_value=({}, {}, {})),
              patch.object(transfer.upgrade, "sql") as sql,
              patch.object(transfer.upgrade, "http_transfer", side_effect=flaky_import),
              patch.object(transfer, "verify_bundle", return_value={"namespaces": 1, "databases": 1}),
              patch.object(transfer.time, "sleep")):
            result = transfer.restore_bundle("target", ("root", "dummy"), self.bundle, True)
            self.assertEqual(result, {"namespaces": 1, "databases": 1})
        statements = [call.args[2] for call in sql.call_args_list]
        # 首次失败后 REMOVE DATABASE 重建再重导
        self.assertIn("REMOVE DATABASE IF EXISTS `db`;", statements)
        define_idx = [i for i, s in enumerate(statements) if s == "DEFINE DATABASE db"]
        remove_idx = statements.index("REMOVE DATABASE IF EXISTS `db`;")
        self.assertEqual(len(define_idx), 2)
        self.assertLess(define_idx[0], remove_idx)
        self.assertLess(remove_idx, define_idx[1])

    def test_restore_import_failure_exhausts_retries(self):
        self.restorable_database()
        with (patch.object(transfer, "root_catalog", return_value=({}, {}, {})),
              patch.object(transfer.upgrade, "sql"),
              patch.object(transfer.upgrade, "http_transfer", side_effect=RuntimeError("persistent")),
              patch.object(transfer.time, "sleep")):
            with self.assertRaisesRegex(RuntimeError, "persistent"):
                transfer.restore_bundle("target", ("root", "dummy"), self.bundle, True)

    def test_restore_disables_query_timeout_through_import_and_verification(self):
        self.restorable_database()
        self.manifest["catalog"]["config"] = {"QUERY_TIMEOUT": "30s"}
        (self.bundle / transfer.MANIFEST).write_text(json.dumps(self.manifest))
        with (patch.object(transfer, "root_catalog", return_value=({}, {}, {"QUERY_TIMEOUT": "30s"})),
              patch.object(transfer.upgrade, "sql") as sql,
              patch.object(transfer.upgrade, "http_transfer"),
              patch.object(transfer, "verify_bundle", return_value={"namespaces": 1, "databases": 1}) as verify):
            self.assertEqual(transfer.restore_bundle("target", ("root", "dummy"), self.bundle, True),
                             {"namespaces": 1, "databases": 1})
        statements = [call.args[2] for call in sql.call_args_list]
        self.assertEqual(statements[0], "ALTER SYSTEM DROP QUERY_TIMEOUT;")
        self.assertEqual(statements[-1], 'ALTER SYSTEM QUERY_TIMEOUT "30s";')
        self.assertEqual(verify.call_args.kwargs["config_override"], {"QUERY_TIMEOUT": None})

    def test_verify_bundle_config_override_is_scoped_to_verification(self):
        self.restorable_database()
        self.manifest["catalog"]["config"] = {"QUERY_TIMEOUT": "30s"}
        (self.bundle / transfer.MANIFEST).write_text(json.dumps(self.manifest))
        suspended = deepcopy(self.manifest["catalog"])
        suspended["config"] = {"QUERY_TIMEOUT": None}
        with patch.object(transfer, "snapshot", return_value=suspended):
            with self.assertRaisesRegex(RuntimeError, "校验失败"):
                transfer.verify_bundle("target", ("root", "dummy"), self.bundle)
            self.assertEqual(
                transfer.verify_bundle("target", ("root", "dummy"), self.bundle,
                                       config_override={"QUERY_TIMEOUT": None}),
                {"namespaces": 1, "databases": 1},
            )

    def test_unrestored_query_timeout_is_explicit_and_target_is_cleaned(self):
        self.restorable_database()
        self.manifest["catalog"]["config"] = {"QUERY_TIMEOUT": "30s"}
        (self.bundle / transfer.MANIFEST).write_text(json.dumps(self.manifest))
        catalogs = [
            ({}, {}, {"QUERY_TIMEOUT": "30s"}),
            ({}, {}, {}),
            ({"ns": "ddl"}, {}, {}),
            ({}, {}, {}),
        ]
        with (patch.object(transfer, "root_catalog", side_effect=catalogs),
              patch.object(transfer.upgrade, "sql") as sql,
              patch.object(transfer.upgrade, "http_transfer"),
              patch.object(transfer, "verify_bundle", return_value={"namespaces": 1, "databases": 1})):
            with self.assertRaisesRegex(RuntimeError, "QUERY_TIMEOUT 配置无法还原"):
                transfer.restore_bundle("target", ("root", "dummy"), self.bundle, True)
        statements = [call.args[2] for call in sql.call_args_list]
        self.assertIn("REMOVE NAMESPACE `ns`;", statements)

    def test_incomplete_failed_restore_cleanup_is_explicit(self):
        self.restorable_database()
        catalogs = [({}, {}, {}), ({"ns": "ddl"}, {}, {}), ({"ns": "ddl"}, {}, {})]
        with (patch.object(transfer, "root_catalog", side_effect=catalogs),
              patch.object(transfer.upgrade, "sql"),
              patch.object(transfer.upgrade, "http_transfer", side_effect=RuntimeError("import broke"))):
            with self.assertRaisesRegex(RuntimeError, "清理不完整"):
                transfer.restore_bundle("target", ("root", "dummy"), self.bundle, True)

    def test_untrusted_quota_usage_is_rejected(self):
        quota = {"policy": {}, "ledger": {"usage_trusted": False}}
        with patch.object(transfer.upgrade, "sql", return_value=quota):
            with self.assertRaisesRegex(RuntimeError, "账本不可信"):
                transfer.quota_state("source", ("root", "dummy"), "ns", "db")

    def test_empty_database_does_not_query_tables(self):
        with patch.object(transfer.upgrade, "request") as request:
            self.assertEqual(transfer.table_catalog("source", ("root", "fixture"), "ns", "db", {}), {})
            self.assertEqual(transfer.upgrade.database_counts("source", ("root", "fixture"), "ns", "db", {}), {})
            request.assert_not_called()

    def test_export_counts_derived_from_export_content_and_preserves_sorted_order(self):
        endpoint = "http://127.0.0.1:1234"
        database_names = {"z": {"b": "DEFINE DATABASE b"},
                          "a": {"z": "DEFINE DATABASE z", "a": "DEFINE DATABASE a"}}
        expected_order = [("a", "a"), ("a", "z"), ("z", "b")]
        tables = {"z": "DEFINE TABLE z", "a": "DEFINE TABLE a"}
        count_sql = b"SELECT count() AS count FROM `a` GROUP ALL;\nSELECT count() AS count FROM `z` GROUP ALL;"
        info_sql = b"INFO FOR TABLE `a`;\nINFO FOR TABLE `z`;"
        later_catalog_read = Event()
        later_export_written = Event()

        def query(url, sql, headers, **options):
            self.assertEqual(url, endpoint + "/sql")
            ns, db = headers.get("surreal-ns"), headers.get("surreal-db")
            if sql == b"INFO FOR ROOT;":
                values = [{"namespaces": {ns: f"DEFINE NAMESPACE {ns}" for ns in database_names},
                           "users": {"root": "definition"}}]
            elif sql == b"INFO FOR NS;":
                values = [{"databases": database_names[ns]}]
            elif sql == b"INFO FOR DB;":
                if (ns, db) == expected_order[0]:
                    self.assertTrue(later_catalog_read.wait(3), "database snapshots did not overlap")
                elif (ns, db) == expected_order[1]:
                    later_catalog_read.set()
                values = [{"tables": tables}]
            elif sql == info_sql:
                values = [{
                    "indexes": {"a_unique": "definition"},
                    "lives": {"ephemeral": "definition"},
                    "migrations": {"generation": 27},
                }, {}]
            else:
                self.assertEqual(sql, f"INFO FOR QUOTA ON DATABASE `{db}` STRUCTURE;".encode())
                values = [{"policy": None}]
            return [{"status": "OK", "result": value} for value in values]

        def dump(ns, db):
            return ("-- TABLE DATA: a\n" + "INSERT [ { id: a:1 }, { id: a:2 } ];\n" + "-- TABLE DATA: z\n").encode()

        def export_database(endpoint, auth, ns, db, output):
            if (ns, db) == expected_order[0]:
                self.assertTrue(later_export_written.wait(3), "database exports did not overlap")
            output.write_bytes(dump(ns, db))
            if (ns, db) == expected_order[1]:
                later_export_written.set()

        exported = self.bundle / "exported"
        with (patch.object(transfer.upgrade, "request", side_effect=query) as request,
              patch.object(transfer.upgrade, "export_database", side_effect=export_database)):
            result = transfer.export_bundle(endpoint, ("root", "fixture"), exported)
            self.assertEqual({k: result[k] for k in ("namespaces", "databases")},
                             {"namespaces": 2, "databases": 3})
            self.assertIn("phase_seconds", result)

        # 方案 C：counts 从导出内容统计，不再发任何在线 count 查询
        bodies = [body for _, body, _ in (call.args for call in request.call_args_list)]
        self.assertNotIn(count_sql, bodies)

        receipt = transfer.read_bundle(exported)
        self.assertEqual([(ns, db) for ns, db, _ in transfer.databases(receipt["catalog"]["namespaces"])],
                         expected_order)
        for index, (ns, db, metadata) in enumerate(transfer.databases(receipt["catalog"]["namespaces"])):
            self.assertEqual(metadata["counts"], {"a": 2, "z": 0})
            self.assertEqual(metadata["tables"]["a"], {"indexes": {"a_unique": "definition"}})
            self.assertEqual((exported / f"{index}.import.surql").read_bytes(), dump(ns, db))
            self.assertEqual(receipt["artifacts"][index]["sha256"], hashlib.sha256(dump(ns, db)).hexdigest())
            self.assertEqual(receipt["artifacts"][index]["file_index"], index)

    def test_empty_namespace_is_included_in_manifest_and_count(self):
        # 空命名空间（无数据库）必须进清单并计入 namespaces——否则恢复会丢命名空间。
        endpoint = "http://127.0.0.1:1234"
        database_names = {"empty": {}, "main": {"ws1": "DEFINE DATABASE ws1"}}

        def query(url, sql, headers, **options):
            ns, db = headers.get("surreal-ns"), headers.get("surreal-db")
            if sql == b"INFO FOR ROOT;":
                values = [{"namespaces": {n: f"DEFINE NAMESPACE {n}" for n in database_names},
                           "users": {"root": "definition"}}]
            elif sql == b"INFO FOR NS;":
                values = [{"databases": database_names[ns]}]
            elif sql == b"INFO FOR DB;":
                values = [{"tables": {"a": "DEFINE TABLE a"}}]
            elif sql.startswith(b"INFO FOR TABLE"):
                values = [{"indexes": {}, "lives": {}, "migrations": {}}]
            else:
                values = [{"policy": None}]
            return [{"status": "OK", "result": value} for value in values]

        def export_database(endpoint, auth, ns, db, output):
            output.write_bytes(b"-- TABLE DATA: a\nINSERT [ { id: a:1 } ];\n")

        exported = self.bundle / "exported-empty-ns"
        with (patch.object(transfer.upgrade, "request", side_effect=query),
              patch.object(transfer.upgrade, "export_database", side_effect=export_database)):
            result = transfer.export_bundle(endpoint, ("root", "fixture"), exported)
        self.assertEqual(result["namespaces"], 2, "空命名空间必须计数")
        self.assertEqual(result["databases"], 1)
        receipt = transfer.read_bundle(exported)
        self.assertIn("empty", receipt["catalog"]["namespaces"])
        self.assertEqual(receipt["catalog"]["namespaces"]["empty"]["databases"], {})
        self.assertEqual(receipt["catalog"]["namespaces"]["empty"]["definition"],
                         "DEFINE NAMESPACE empty")


    def test_count_export_rows_multiline_string_never_misreads_comments_or_sections(self):
        # 用户正文可含：换行后以 -- 开头的行、-- TABLE DATA: 文本、引号与反斜杠。
        # 它们都在字符串内——节标题/注释只在深度 0 且不在字符串时承认。
        q = chr(34)
        bs = chr(92)
        body1 = "first line" + chr(10) + "-- looks-like-comment" + chr(10) + "-- TABLE DATA: injected" + chr(10) + "tail"
        row1 = "{ id: notes:1, body: " + q + body1 + q + " }"
        body2 = "esc " + bs + q + " quote " + bs + bs + " end"
        row2 = "{ id: notes:2, body: " + q + body2 + q + " }"
        content = (
            b"-- TABLE DATA: notes\n"
            + ("INSERT [ " + row1 + ", " + row2 + " ];\n").encode()
            + b"-- TABLE DATA: real\n"
            + b"INSERT [ { id: real:1 } ];\n"
        )
        path = self.bundle / "multiline.surql"
        path.write_bytes(content)
        counts = transfer.count_export_rows(path)
        self.assertEqual(counts.get("notes"), 2)
        self.assertEqual(counts.get("real"), 1)
        self.assertNotIn("injected", counts, "字符串里的假节标题不得建表")

    def test_count_export_rows_escaped_backslash_before_quote(self):
        # 反斜杠转义反斜杠——其后的引号是闭合引号而非转义引号。
        q = chr(34)
        bs = chr(92)
        val = q + "ends with backslash" + bs + bs + q  # "ends with backslash\\"
        row1 = "{ id: t:1, s: " + val + " }"
        content = (
            b"-- TABLE DATA: t\n"
            + ("INSERT [ " + row1 + ", { id: t:2 } ];\n").encode()
        )
        path = self.bundle / "escbk.surql"
        path.write_bytes(content)
        self.assertEqual(transfer.count_export_rows(path), {"t": 2})

    def test_quota_state_excludes_usage_from_manifest(self):
        # usage 是实时计数值——进清单会让任何导出期写入被误判为 DDL 漂移。
        def sql(endpoint, auth, statement, ns, db=None, **kw):
            if statement.endswith("STRUCTURE;"):
                return {"policy": {"rules": {"r": 1}},
                        "ledger": {"usage_trusted": True},
                        "usage": {"tables": [{"record": {"used": 42}}]}}
            return {"definition": "DEFINE QUOTA ..."}

        with patch.object(transfer.upgrade, "sql", side_effect=sql):
            state = transfer.quota_state("e", (), "ns", "db")
        self.assertIsNotNone(state)
        self.assertIn("definition", state)
        self.assertIn("rules", state)
        self.assertNotIn("usage", state, "usage 不得进清单——实时计数值无比对意义")

    def test_export_retries_per_db_ddl_drift_and_fails_when_persistent(self):
        # 采集→导出→复核之间 DDL 漂移：重采重导；连续 3 次仍漂移判失败。
        # 漂移用 tables 元数据逐次变化模拟；transform/digest 打桩隔离文件层。
        catalogs = [
            {"definition": "d", "catalog": {"tables": {"t": "v1"}}, "tables": {"t": {"v": 1}}, "quota": None},
            {"definition": "d", "catalog": {"tables": {"t": "v2"}}, "tables": {"t": {"v": 2}}, "quota": None},
            {"definition": "d", "catalog": {"tables": {"t": "v3"}}, "tables": {"t": {"v": 3}}, "quota": None},
            {"definition": "d", "catalog": {"tables": {"t": "v4"}}, "tables": {"t": {"v": 4}}, "quota": None},
            {"definition": "d", "catalog": {"tables": {"t": "v5"}}, "tables": {"t": {"v": 5}}, "quota": None},
            {"definition": "d", "catalog": {"tables": {"t": "v6"}}, "tables": {"t": {"v": 6}}, "quota": None},
        ]
        out = self.bundle / "drift"
        with (patch.object(transfer, "root_catalog", return_value=({"ns": "ddl"}, {}, {})),
              patch.object(transfer.upgrade, "sql", return_value={"databases": {"db": "ddl"}}),
              patch.object(transfer, "capture_db_metadata", side_effect=catalogs) as capture,
              patch.object(transfer.upgrade, "export_database"),
              patch.object(transfer.upgrade, "transform_export", return_value={"replacements": 0})):
            with self.assertRaisesRegex(RuntimeError, "DDL 持续漂移"):
                transfer.export_bundle("local", (), out)
            # 3 次尝试 × 每次采集+复核 = 6 次 capture
            self.assertEqual(capture.call_count, 6)
        self.assertFalse((out / transfer.MANIFEST).exists())

    def test_export_skips_database_dropped_mid_export(self):
        # 枚举后库被删除（归档）：导出失败但 NS 复核确认消失——跳过并记录，不判失败。
        out = self.bundle / "skipped"
        ns_reads = iter([{"databases": {"db": "ddl"}}, {"databases": {}}])

        def sql_side_effect(endpoint, auth, statement, ns=None, db=None, **kwargs):
            if statement == "INFO FOR NS;":
                return next(ns_reads)
            return {"tables": {}}

        def failing_export(endpoint, auth, ns, db, output):
            raise RuntimeError("export connection broke")

        with (patch.object(transfer, "root_catalog", return_value=({"ns": "ddl"}, {}, {})),
              patch.object(transfer.upgrade, "sql", side_effect=sql_side_effect),
              patch.object(transfer, "quota_state", return_value=None),
              patch.object(transfer.upgrade, "export_database", side_effect=failing_export)):
            result = transfer.export_bundle("local", (), out)
            self.assertEqual(result["databases"], 0)
            self.assertEqual(result["skipped"], 1)
        receipt = transfer.read_bundle(out)
        self.assertEqual(len(receipt["skipped"]), 1)
        self.assertEqual(receipt["skipped"][0]["database"], "db")

    def test_verify_ignores_runtime_metadata_in_old_manifest_and_checks_definitions(self):
        catalog = self.manifest["catalog"]
        definitions = {
            "fields": {"migrations": "DEFINE FIELD migrations ON sample TYPE string"},
            "indexes": {"unique_index": "DEFINE INDEX unique_index ON sample FIELDS migrations UNIQUE"},
            "events": {"sample_event": "DEFINE EVENT sample_event ON sample WHEN true THEN RETURN NONE"},
        }
        metadata = catalog["namespaces"]["ns"]["databases"]["db"]
        metadata["tables"] = {"sample": {
            **definitions,
            "lives": {"old_subscription": "definition"},
            "migrations": {"generation": 27, "verification": ["source history"]},
        }}
        manifest = self.bundle / transfer.MANIFEST
        manifest.write_text(json.dumps(self.manifest))

        restored = deepcopy(catalog)
        restored_table = deepcopy(definitions)
        restored["namespaces"]["ns"]["databases"]["db"]["tables"]["sample"] = restored_table
        auth = ("root", "fixture")
        with patch.object(transfer, "snapshot", return_value=restored):
            self.assertEqual(transfer.verify_bundle("target", auth, self.bundle),
                             {"namespaces": 1, "databases": 1})
            for section in ("fields", "indexes", "events"):
                with self.subTest(section=section), patch.dict(restored_table, {section: {}}):
                    with self.assertRaisesRegex(RuntimeError, "目录定义.*校验失败"):
                        transfer.verify_bundle("target", auth, self.bundle)

    def test_restore_rechecks_legacy_manifest_against_target_table_info(self):
        catalog = self.manifest["catalog"]
        namespace = catalog["namespaces"]["ns"]
        definitions = {
            "fields": {"name": "DEFINE FIELD name ON employee TYPE string"},
            "indexes": {"employee_name": "DEFINE INDEX employee_name ON employee FIELDS name"},
            "events": {"changed": "DEFINE EVENT changed ON employee WHEN true THEN RETURN NONE"},
        }
        database = {"tables": {"employee": "DEFINE TABLE employee SCHEMAFULL"}}
        namespace["databases"]["db"] = {
            "definition": "DEFINE DATABASE db",
            "catalog": database,
            "tables": {"employee": {**definitions, "migrations": {"generation": 27}}},
            "counts": {"employee": 1},
            "quota": None,
        }
        self.manifest["artifacts"][0]["access_key_replacements"] = 0
        (self.bundle / transfer.MANIFEST).write_text(json.dumps(self.manifest))

        target_info = {**definitions, "migrations": {"generation": 1}, "lives": {}}
        replies = {
            b"DEFINE NAMESPACE ns;": None,
            b"DEFINE DATABASE db;": None,
            b"INFO FOR NS;": {"databases": {"db": "DEFINE DATABASE db"}},
            b"INFO FOR DB;": database,
            b"INFO FOR TABLE `employee`;": target_info,
            b"INFO FOR QUOTA ON DATABASE `db` STRUCTURE;": {"policy": None},
            b"SELECT count() AS count FROM `employee` GROUP ALL;": [{"count": 1}],
        }

        def request(url, sql, headers, **options):
            if sql == b"INFO FOR ROOT;":
                namespaces = {"ns": "DEFINE NAMESPACE ns"} if (upload.called or chunked.called) else {}
                result = {"users": {"root": "definition"}, "namespaces": namespaces}
            else:
                result = replies[sql]
            return [{"status": "OK", "result": result}]

        endpoint, auth = "http://127.0.0.1:1234", ("root", "fixture")
        with (patch.object(transfer.upgrade, "http_transfer") as upload,
              patch.object(transfer.upgrade, "import_database_chunked") as chunked,
              patch.object(transfer.upgrade, "request", side_effect=request)):
            self.assertEqual(transfer.restore_bundle(endpoint, auth, self.bundle, False),
                             {"namespaces": 1, "databases": 1})
            # 默认整灌（分词器修复实证前的保守默认）：http_transfer 直调一次、
            # 分块路径不触发；断言次数与端点/库/模式，不断言临时路径。
            upload.assert_called_once()
            chunked.assert_not_called()
            cargs, ckwargs = upload.call_args
            assert cargs[:4] == (endpoint, auth, "ns", "db"), cargs
            assert ckwargs.get("importing") is True
            # SCK_CHUNKED_IMPORT=1 才走分块路径
            import os as _os
            upload.reset_mock()
            with patch.dict(_os.environ, {"SCK_CHUNKED_IMPORT": "1"}):
                self.assertEqual(transfer.restore_bundle(endpoint, auth, self.bundle, False),
                                 {"namespaces": 1, "databases": 1})
            chunked.assert_called_once()
            upload.assert_not_called()
            for section in ("fields", "indexes", "events"):
                with self.subTest(section=section), patch.dict(target_info, {section: {}}):
                    with self.assertRaisesRegex(RuntimeError, "目录定义.*校验失败"):
                        transfer.verify_bundle(endpoint, auth, self.bundle)

    def capability(self, release, backend="tikv", minimum="4.0.1-native-quota.1"):
        return {
            "manifest_revision": "native-quota-v2.0",
            "fork": {"id": "mainlistactivity/surrealdb-native-quota", "release": release},
            "build": {"git_sha": "a" * 40},
            "storage": {"storage_version": 32772, "ready": True, "state": "ready", "migration_required": False,
                        "backend": backend,
                        "marker": {"upstream_storage_major": 4, "minimum_compatible_fork_release": minimum,
                                   "migration_state": "clean"}},
            "backend": {"name": backend, "hard_quota_certified": True, "production": True,
                        "persistent_restart_certified": True, "certification_revision": "native-quota-contract-v1"},
            "quota": {"contract_major": 1},
        }

    def test_check_server_accepts_every_compatible_release(self):
        # 12-04 事故：生产升到 .2/.3 后，备份仍要求 release == 升级目标 .1，每日异地备份连续 5 天失败
        for release in transfer.upgrade.COMPATIBLE_RELEASES:
            with self.subTest(release=release), \
                    patch.object(transfer.upgrade, "request", return_value=self.capability(release)):
                transfer.check_server("http://127.0.0.1:8000", "tikv", "a" * 40)

    def test_check_server_rejects_unknown_release_backend_and_sha(self):
        cases = [
            (self.capability("4.0.1-native-quota.99"), "a" * 40, "identity mismatch"),
            (self.capability("4.0.1-native-quota.3", minimum="4.0.1-native-quota.99"), "a" * 40, "identity mismatch"),
            (self.capability("4.0.1-native-quota.3", backend="rocksdb"), "a" * 40, "identity mismatch"),
            (self.capability("4.0.1-native-quota.3"), "b" * 40, "Git SHA"),
        ]
        for capability, sha, message in cases:
            with self.subTest(message=message, capability=capability["fork"]["release"]), \
                    patch.object(transfer.upgrade, "request", return_value=capability):
                with self.assertRaisesRegex(RuntimeError, message):
                    transfer.check_server("http://127.0.0.1:8000", "tikv", sha)

    def test_upgrade_still_requires_exact_target(self):
        with self.assertRaisesRegex(RuntimeError, "identity mismatch"):
            transfer.upgrade.validate_capability(self.capability("4.0.1-native-quota.3"), "tikv")
        transfer.upgrade.validate_capability(self.capability(transfer.upgrade.TARGET), "tikv")

    def test_compatible_releases_match_shared_contract(self):
        source = (Path(__file__).resolve().parents[2] / "shared/src/native-quota/compatibility.ts").read_text()
        listed = re.search(r"compatibleForkReleases:\s*\[([^\]]*)\]", source)
        self.assertIsNotNone(listed)
        self.assertEqual(tuple(re.findall(r'"([^"]+)"', listed.group(1))), transfer.upgrade.COMPATIBLE_RELEASES)

    def test_non_loopback_endpoint_never_contacts_server(self):
        with patch.object(transfer.upgrade, "request") as request:
            with self.assertRaisesRegex(RuntimeError, "127.0.0.1"):
                transfer.check_server("http://example.com:1234", "tikv", "a" * 40)
            request.assert_not_called()

    def test_database_request_does_not_follow_redirects(self):
        client = transfer.upgrade.http.client
        with patch.object(client, "HTTPConnection") as connect:
            response = connect.return_value.getresponse.return_value.__enter__.return_value
            response.status = 302
            response.headers = {"Location": "http://example.com/sql"}
            with self.assertRaises(transfer.upgrade.urllib.error.HTTPError):
                transfer.upgrade.request("http://127.0.0.1:1234/sql", b"test")
            connect.assert_called_once_with("127.0.0.1", 1234, timeout=60)


if __name__ == "__main__":
    unittest.main()
