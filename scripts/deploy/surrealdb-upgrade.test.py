import argparse
from contextlib import ExitStack
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import stat
import shlex
import socket
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
import urllib.error
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("upgrade", Path(__file__).with_name("surrealdb-upgrade.py"))
upgrade = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upgrade)


def capability():
    return {
        "manifest_revision": "native-quota-v2.0",
        "fork": {"id": "mainlistactivity/surrealdb-native-quota", "release": upgrade.TARGET},
        "quota": {"contract_major": 1},
        "storage": {"storage_version": 32772, "ready": True, "state": "ready", "migration_required": False,
                    "backend": "rocksdb", "marker": {"upstream_storage_major": 4, "migration_state": "clean",
                    "minimum_compatible_fork_release": upgrade.TARGET}},
        "backend": {"name": "rocksdb", "hard_quota_certified": True, "production": True,
                    "persistent_restart_certified": True, "certification_revision": "native-quota-contract-v1"},
    }


class SafetyTests(unittest.TestCase):
    def test_public_receipt_success_and_failure_are_closed(self):
        marker = "PRIVATE_FIXTURE_NEVER_PRINT"
        private = {"version": upgrade.TARGET, "running_argv": [marker], "capabilities": {"token": marker}}
        for mode, result in (("check", private), ("upgrade", {"state": "database_ready_origin_stopped",
                             "inspection": private, "backup": marker})):
            public = upgrade.public_report(mode, result)
            self.assertEqual(set(public), {"stage", "status", "version"})
            self.assertNotIn(marker, json.dumps(public))
            for wire, valid in ((public, True), ({**public, "unexpected": marker}, False),
                                ({**public, "status": marker}, False), ({**public, "version": marker}, False)):
                run = subprocess.run(["python3", upgrade.__file__, "public-receipt", mode],
                                     input=json.dumps(wire), text=True, capture_output=True)
                self.assertEqual(run.returncode == 0, valid)
                if valid:
                    self.assertEqual(json.loads(run.stdout), public)
                else:
                    self.assertEqual(run.stdout, "")
                    self.assertEqual(run.stderr.strip(), "stage=maintenance status=failed")


    def test_transform_only_removes_top_level_redacted_access_keys(self):
        for algorithm in ("HS256", "HS384", "HS512"):
            with self.subTest(algorithm=algorithm), tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"):
                original = Path(directory) / "original.surql"
                transformed = Path(directory) / "import.surql"
                record = (f"DEFINE ACCESS employee ON DATABASE TYPE RECORD SIGNIN {{ RETURN user:bot; }} "
                          f"WITH JWT ALGORITHM {algorithm} KEY '[REDACTED]' WITH ISSUER KEY '[REDACTED]' "
                          "DURATION FOR TOKEN 1h, FOR SESSION 1h;\n").encode()
                jwks = b"DEFINE ACCESS admin ON DATABASE TYPE JWT URL 'https://issuer.test/jwks' DURATION FOR SESSION 1h;\n"
                content = b"-- OPTION\n" + record + jwks + b"INSERT INTO data { text: 'real key' };\n"
                original.write_bytes(content)
                details = upgrade.transform_export(original, transformed)
                self.assertEqual(details, {"replacements": 2, "record_accesses": ["employee"]})
                self.assertEqual(original.read_bytes(), content)
                result = transformed.read_bytes()
                self.assertNotIn(b"[REDACTED]", result)
                self.assertIn(b"DURATION FOR TOKEN 1h, FOR SESSION 1h;", result)
                self.assertIn(jwks, result)
                self.assertEqual(transformed.stat().st_mode & 0o777, 0o600)
                with self.assertRaises(FileExistsError):
                    upgrade.transform_export(original, transformed)

    def test_transform_rejects_placeholders_outside_permitted_positions(self):
        values = (b"-- [REDACTED]\n",
                  b"DEFINE ACCESS x ON DATABASE TYPE JWT ALGORITHM HS512 KEY '[REDACTED]';\n",
                  b"DEFINE ACCESS x ON DATABASE TYPE RECORD COMMENT '[REDACTED]';\n",
                  b"DEFINE ACCESS x ON DATABASE TYPE RECORD SIGNIN { RETURN 'WITH ISSUER KEY \\\'[REDACTED]\\\''; };\n",
                  b"DEFINE ACCESS x ON DATABASE TYPE RECORD SIGNIN { LET $x = WITH ISSUER KEY '[REDACTED]'; };\n",
                  b"DEFINE USER u ON ROOT PASSHASH '[REDACTED]' COMMENT '';\n",
                  b"DEFINE TABLE t SCHEMAFULL COMMENT '[REDACTED]';\n",
                  b"INSERT INTO data { v: " + b"x" * (upgrade.TRANSFER_CHUNK - 60) + b"[REDACTED]' };\n",
                  b"x" * (upgrade.TRANSFER_CHUNK - 4) + b"[REDACTED]\n")
        for content in values:
            with self.subTest(prefix=content[:60]), tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"):
                original = Path(directory) / "source"
                original.write_bytes(content)
                with self.assertRaises(RuntimeError):
                    upgrade.transform_export(original, Path(directory) / "result")
                self.assertEqual(original.read_bytes(), content)

    def test_transform_preserves_placeholder_inside_data_string_literals(self):
        values = (b"INSERT INTO data { text: '[REDACTED]' };\n",
                  b'INSERT INTO data { text: "[REDACTED]" };\n',
                  b"UPSERT data SET a = 'prefix [REDACTED] suffix', b = 'other';\n",
                  b"INSERT INTO data { text: 'escaped \\\'quote\\\' and [REDACTED]' };\n",
                  b"INSERT INTO data { text: 'it ends at chunk boundary [REDACTED]' };\n",
                  b"-- ordinary export comment\nINSERT INTO data { v: '[REDACTED]' };\n",
                  b"RELATE a->b->c SET note = '[REDACTED]';\n")
        # 不变式：surreal 导出规范格式每行一条语句，DEFINE 永远出现在行首（access 变换本身已依赖此前提），
        # 因此「数据行行首模式 + DEFINE 行整行严格」覆盖了 surreal 可能产生脱敏占位符的全部结构位置。
        for content in values:
            with self.subTest(prefix=content[:60]), tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"):
                original, result = Path(directory) / "source", Path(directory) / "result"
                original.write_bytes(content)
                self.assertEqual(upgrade.transform_export(original, result), {"replacements": 0, "record_accesses": []})
                self.assertEqual(result.read_bytes(), content)
                self.assertEqual(original.read_bytes(), content)

    def test_transform_preserves_placeholder_in_literal_across_chunk_splits(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"), \
                patch.object(upgrade, "TRANSFER_CHUNK", 64):
            original, result = Path(directory) / "source", Path(directory) / "result"
            prefix = b"INSERT INTO data { text: '" + b"y" * 58
            content = prefix + b"[REDACTED] tail', other: '[REDACTED]' };\n"
            original.write_bytes(content)
            self.assertEqual(upgrade.transform_export(original, result), {"replacements": 0, "record_accesses": []})
            self.assertEqual(result.read_bytes(), content)

    def test_transform_still_rewrites_access_keys_when_data_contains_placeholder(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"):
            original, result = Path(directory) / "source", Path(directory) / "result"
            record = (b"DEFINE ACCESS employee ON DATABASE TYPE RECORD SIGNIN { RETURN user:bot; } "
                      b"WITH JWT ALGORITHM HS512 KEY '[REDACTED]' DURATION FOR TOKEN 1h;\n")
            data = b"INSERT INTO provider_health { last_error: 'fetching an ID token: [REDACTED] token proxy is temporarily unavailable' };\n"
            content = record + data
            original.write_bytes(content)
            self.assertEqual(upgrade.transform_export(original, result)["replacements"], 1)
            output = result.read_bytes()
            self.assertEqual(output.count(b"[REDACTED]"), 1)
            self.assertIn(data, output)

    def test_transform_streams_large_non_access_lines_and_keeps_explicit_keys(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"):
            original, result = Path(directory) / "source", Path(directory) / "result"
            content = (b"x" * (upgrade.TRANSFER_CHUNK * 3 + 2) + b"\n"
                       b"DEFINE ACCESS x ON DATABASE TYPE RECORD WITH JWT ALGORITHM HS512 KEY 'real-secret' "
                       b"WITH ISSUER KEY 'real-secret' DURATION FOR SESSION 1h;\n")
            original.write_bytes(content)
            self.assertEqual(upgrade.transform_export(original, result)["replacements"], 0)
            self.assertEqual(result.read_bytes(), content)

    def test_unredacted_multiline_accesses_pass_unchanged_without_rewriting(self):
        content = (b'DEFINE ACCESS participant ON DATABASE TYPE RECORD WITH JWT URL "https://issuer.test/jwks"\n'
                   b'AUTHENTICATE {\n LET $x = {message: "braces }; and ; in strings"};\n'
                   b' /* nested /* ; } */ comment */\n RETURN $x;\n}\nDURATION FOR SESSION NONE;\n'
                   b'DEFINE ACCESS madocs ON DATABASE TYPE JWT URL "https://issuer.test/jwks"\n'
                   b'AUTHENTICATE {\n RETURN true;\n};\n')
        with tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"), \
                patch.object(upgrade, "transform_access_line", side_effect=AssertionError("unredacted access parsed")):
            original, result = Path(directory) / "original", Path(directory) / "result"
            original.write_bytes(content)
            self.assertEqual(upgrade.transform_export(original, result), {"replacements": 0, "record_accesses": ["participant"]})
            self.assertEqual(result.read_bytes(), content)
            self.assertEqual(original.read_bytes(), content)
            self.assertEqual(sorted(p.name for p in Path(directory).iterdir()), ["original", "result"])

    def test_multiline_redacted_definition_preserves_real_issuer_and_authenticate(self):
        content = (b"DEFINE ACCESS employee ON DATABASE TYPE RECORD\n"
                   b"SIGNIN { RETURN user:bot; }\nWITH JWT ALGORITHM HS512\nKEY '[REDACTED]'\n"
                   b"WITH ISSUER KEY 'synthetic-real-issuer' ALGORITHM HS512\n"
                   b"AUTHENTICATE {\n LET $x = ['quoted \\\' ; }', {v: true}];\n RETURN $auth;\n}\n"
                   b"DURATION FOR TOKEN 1h, FOR SESSION 1h;\n")
        with tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"):
            original, result = Path(directory) / "original", Path(directory) / "result"
            original.write_bytes(content)
            self.assertEqual(upgrade.transform_export(original, result), {"replacements": 1, "record_accesses": ["employee"]})
            self.assertEqual(result.read_bytes(), content.replace(b"WITH JWT ALGORITHM HS512\nKEY '[REDACTED]'", b""))

    def test_large_unredacted_access_is_disk_spooled_and_byte_preserved(self):
        content = b"DEFINE ACCESS x ON DATABASE TYPE RECORD AUTHENTICATE { RETURN '" + b"x" * (upgrade.TRANSFER_CHUNK * 3) + b"'; };\n"
        with tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"):
            original, result = Path(directory) / "original", Path(directory) / "result"
            original.write_bytes(content)
            self.assertEqual(upgrade.transform_export(original, result), {"replacements": 0, "record_accesses": ["x"]})
            self.assertEqual(upgrade.digest(original), upgrade.digest(result))

    def test_unterminated_mismatched_oversized_or_ambiguous_redacted_access_fails_closed(self):
        cases = [
            b"DEFINE ACCESS x ON DATABASE TYPE RECORD AUTHENTICATE { RETURN true;\n",
            b"DEFINE ACCESS x ON DATABASE TYPE RECORD AUTHENTICATE { RETURN [true); };\n",
            b"DEFINE ACCESS x ON DATABASE TYPE RECORD WITH JWT ALGORITHM HS512 KEY '[REDACTED]'; RETURN true;\n",
            b"DEFINE ACCESS x ON DATABASE TYPE RECORD\n-- WITH ISSUER KEY '[REDACTED]'\n;\n",
            b"DEFINE ACCESS x ON DATABASE TYPE RECORD WITH JWT ALGORITHM HS512 KEY '[REDACTED]'\nAUTHENTICATE { RETURN 4 / 2; };\n",
            b"DEFINE ACCESS x ON DATABASE TYPE RECORD WITH JWT ALGORITHM HS512 KEY '[REDACTED]' COMMENT '" + b"x" * upgrade.TRANSFER_CHUNK + b"';\n",
        ]
        for content in cases:
            with self.subTest(prefix=content[:50]), tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"):
                original, result = Path(directory) / "original", Path(directory) / "result"
                original.write_bytes(content)
                with self.assertRaises(RuntimeError):
                    upgrade.transform_export(original, result)
                self.assertEqual(sorted(p.name for p in Path(directory).iterdir()), ["original", "result"])

    def test_boundary_and_placeholder_detection_survive_chunk_splits(self):
        content = (b"DEFINE ACCESS x ON DATABASE TYPE RECORD\nWITH JWT ALGORITHM HS512 KEY '[REDACTED]'\n"
                   b"WITH ISSUER KEY '[REDACTED]' AUTHENTICATE { RETURN 'escaped \\\' ; }'; };\n")
        with tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"), \
                patch.object(upgrade, "TRANSFER_CHUNK", 64):
            original, result = Path(directory) / "original", Path(directory) / "result"
            original.write_bytes(content)
            self.assertEqual(upgrade.transform_export(original, result)["replacements"], 2)
        boundary = upgrade.AccessBoundary()
        statement = b"DEFINE ACCESS x ON DATABASE TYPE RECORD AUTHENTICATE { /* ; } */ RETURN 'escaped \\\' ; }'; };"
        endings = [boundary.feed(bytes([byte])) for byte in statement]
        self.assertEqual([end for end in endings if end is not None], [1])

    def test_transform_preserves_jwks_while_removing_issuer_key_and_algorithm(self):
        original = b'DEFINE ACCESS reader ON DATABASE TYPE JWT URL "https://issuer.test/jwks" WITH ISSUER KEY "[REDACTED]" ALGORITHM HS512 DURATION FOR SESSION 1h;\n'
        transformed, count, record = upgrade.transform_access_line(original)
        self.assertEqual(count, 1)
        self.assertIsNone(record)
        self.assertIn(b'URL "https://issuer.test/jwks"', transformed)
        self.assertNotIn(b"WITH ISSUER", transformed)
        self.assertNotIn(b"ALGORITHM", transformed)

    def test_transform_empty_input_has_no_keys_or_record_accesses(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"):
            original, transformed = Path(directory) / "source", Path(directory) / "result"
            original.write_bytes(b"")
            self.assertEqual(upgrade.transform_export(original, transformed), {"replacements": 0, "record_accesses": []})
            self.assertEqual(transformed.read_bytes(), b"")

    def test_trial_checks_every_expected_record_access(self):
        definition = "DEFINE ACCESS employee ON DATABASE TYPE RECORD WITH JWT ALGORITHM HS512 KEY '[REDACTED]' DURATION FOR SESSION 1h"
        with patch.object(upgrade, "sql", return_value={"accesses": {"employee": definition}}) as sql:
            upgrade.validate_record_accesses("fixture", ("test", "secret"), "main", "main", ["employee"])
            self.assertEqual(sql.call_args.args[2], "INFO FOR DB;")
            sql.return_value = {"accesses": {}}
            upgrade.validate_record_accesses("fixture", ("test", "secret"), "main", "main", [])
            for catalog in ({}, {"accesses": {}}, {"accesses": {"employee": "DEFINE ACCESS employee ON DATABASE TYPE JWT URL 'https://issuer.test';"}}):
                sql.return_value = catalog
                with self.assertRaises(RuntimeError):
                    upgrade.validate_record_accesses("fixture", ("test", "secret"), "main", "main", ["employee"])

    def test_container_entrypoint_requires_an_inspected_absolute_path(self):
        self.assertEqual(upgrade.container_entrypoint({"Path": "/opt/source-db"}), "/opt/source-db")
        for value in ({}, {"Path": None}, {"Path": ""}, {"Path": "surreal"}, {"Path": 42}):
            with self.subTest(value=value), self.assertRaisesRegex(RuntimeError, "absolute"):
                upgrade.container_entrypoint(value)

    def test_http_transfer_streams_with_private_logs_and_rejects_errors(self):
        dump = b"-- OPTION\n" + b"x" * (upgrade.TRANSFER_CHUNK * 3 + 17)
        cases = ((False, 200, dump, False, True), (False, 200, b"", False, False),
                 (False, 200, b'{"error":"private fixture-password"}', False, False),
                 (False, 503, b"private fixture-password", False, False),
                 (False, 302, b"private fixture-password", False, False),
                 (False, 200, dump, True, False),
                 (True, 200, b"", False, True),
                 (True, 200, b'[{"status":"ERR","result":"private fixture-password"}]', False, False),
                 (True, 422, b"private fixture-password", False, False))
        for importing, status, content, truncated, succeeds in cases:
            with self.subTest(importing=importing, status=status, truncated=truncated, succeeds=succeeds), \
                    tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "company--main.surql"
                if importing:
                    path.write_bytes(dump)
                body = io.BytesIO(content)
                sizes = []

                def read(size):
                    self.assertGreater(size, 0)
                    self.assertLessEqual(size, upgrade.TRANSFER_CHUNK)
                    sizes.append(size)
                    return body.read(size)

                def send(method, url, headers, body=None):
                    self.assertEqual(method, "POST" if importing else "GET")
                    self.assertEqual(url, "/import" if importing else "/export")
                    self.assertEqual(headers["surreal-ns"], "company")
                    self.assertEqual(headers["surreal-db"], "main")
                    self.assertTrue(headers["Authorization"].startswith("Basic "))
                    self.assertEqual(headers["Accept"], "application/octet-stream")
                    if importing:
                        self.assertFalse(isinstance(body, bytes))
                        total = 0
                        while chunk := body.read(upgrade.TRANSFER_CHUNK):
                            total += len(chunk)
                        self.assertEqual(total, len(dump))
                        self.assertEqual(int(headers["Content-Length"]), total)

                with patch.object(upgrade.http.client, "HTTPConnection") as connection, \
                        patch.object(upgrade.os, "fchown") as chown, \
                        patch.object(upgrade.subprocess, "run", side_effect=AssertionError("exec forbidden")):
                    client = connection.return_value
                    client.request.side_effect = send
                    response = client.getresponse.return_value
                    response.status = status
                    response.getheader.return_value = str(len(content) + int(truncated))
                    response.read.side_effect = read
                    args = ("http://127.0.0.1:8000", ("fixture", "fixture-password"), "company", "main", path)
                    if succeeds:
                        upgrade.http_transfer(*args, importing=importing)
                    else:
                        with self.assertRaisesRegex(RuntimeError, "^database HTTP (import|export) failed; inspect protected backup log$"):
                            upgrade.http_transfer(*args, importing=importing)
                    connection.assert_called_once_with("127.0.0.1", 8000, timeout=1800, blocksize=upgrade.TRANSFER_CHUNK)
                    client.close.assert_called_once()
                    self.assertTrue(all(call.args[1:] == (0, 0) for call in chown.call_args_list))
                self.assertTrue(sizes)
                log = path.with_name(path.name + (".import.stderr.log" if importing else ".stderr.log"))
                self.assertEqual(log.stat().st_mode & 0o777, 0o600)
                if importing and succeeds:
                    self.assertEqual(log.read_bytes(), b"HTTP 200\n")
                if b"private fixture-password" in content:
                    self.assertIn(b"private fixture-password", log.read_bytes())
                if not importing:
                    self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                    if succeeds:
                        self.assertEqual(path.read_bytes(), dump)

    def test_http_transfer_rejects_remote_endpoints(self):
        for endpoint in ("https://127.0.0.1:8000", "http://example.org", "http://127.0.0.1/path", "http://user@127.0.0.1"):
            with self.subTest(endpoint=endpoint), self.assertRaisesRegex(RuntimeError, "loopback"):
                upgrade.export_database(endpoint, ("fixture", "secret"), "main", "main", Path("/unused"))

    def test_http_transfer_disconnect_is_private_and_logs_are_not_overwritten(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(upgrade.os, "fchown"), \
                patch.object(upgrade.http.client, "HTTPConnection") as connection:
            output = Path(directory) / "fixture.surql"
            response = connection.return_value.getresponse.return_value
            response.status = 200
            response.getheader.return_value = None
            response.read.side_effect = [b"-- OPTION\n", ConnectionError("private diagnostic")]
            args = ("http://127.0.0.1:8000", ("fixture", "secret"), "main", "main", output)
            with self.assertRaisesRegex(RuntimeError, "^database HTTP export failed; inspect protected backup log$"):
                upgrade.export_database(*args)
            log = output.with_name(output.name + ".stderr.log")
            self.assertIn(b"private diagnostic", log.read_bytes())
            self.assertEqual(output.read_bytes(), b"-- OPTION\n")
            previous = log.read_bytes()
            with self.assertRaises(FileExistsError):
                upgrade.export_database(*args)
            self.assertEqual(log.read_bytes(), previous)
            response.close.assert_called_once()

    def test_restore_drill_uses_source_entrypoint_and_always_stops(self):
        for matches in (True, False):
            with self.subTest(matches=matches), patch.object(upgrade, "copy_data"), \
                    patch.object(upgrade, "run") as command, patch.object(upgrade, "wait_health"), \
                    patch.object(upgrade, "assert_database_idle"), patch.object(upgrade, "require_new_container"), \
                    patch.object(upgrade, "memory_flags", return_value=["--memory", "100", "--memory-swap", "100"]), \
                    patch.object(upgrade, "container_state", side_effect=[
                        {"Running": True, "Pid": 123, "OOMKilled": False},
                        {"Running": False, "Pid": 0, "OOMKilled": False}]), \
                    patch.object(upgrade, "inventory", return_value={"fixture": 1} if matches else {}):
                args = (upgrade.SOURCE_IMAGE, "/opt/source-db", Path("/snapshot"), Path("/restore"),
                        ("fixture", "fixture-password"), {"fixture": 1})
                if matches:
                    upgrade.restore_drill(*args)
                else:
                    with self.assertRaisesRegex(RuntimeError, "row counts differ"):
                        upgrade.restore_drill(*args)
                launch = command.call_args_list[0].args
                self.assertEqual(launch[launch.index("--entrypoint") + 1], "/opt/source-db")
                self.assertIn(upgrade.SOURCE_IMAGE, launch)
                self.assertEqual(launch[-1], "rocksdb:/data")
                self.assertEqual(command.call_args_list[-2].args[:4], (upgrade.PODMAN, "stop", "--time", "30"))
                self.assertEqual(command.call_args.args[:2], (upgrade.PODMAN, "rm"))
                self.assertNotIn("--rm", launch)
                self.assertEqual(launch[launch.index("--memory") + 1], launch[launch.index("--memory-swap") + 1])

    def test_private_env_allows_root_group_read_but_no_group_write_or_other_access(self):
        path = unittest.mock.Mock()
        path.is_symlink.return_value = False
        path.read_text.return_value = 'SURREAL_USER=root\nSURREAL_PASS="fixture password"\n'
        for mode in (0o600, 0o640):
            path.stat.return_value = SimpleNamespace(st_uid=0, st_gid=1000, st_mode=stat.S_IFREG | mode)
            self.assertEqual(upgrade.host_env(path)['SURREAL_PASS'], 'fixture password')
        for uid, mode in ((1000, 0o640), (0, 0o660), (0, 0o644), (0, 0o641), (0, 0o650)):
            path.stat.return_value = SimpleNamespace(st_uid=uid, st_mode=stat.S_IFREG | mode)
            with self.assertRaises(RuntimeError):
                upgrade.host_env(path)

    def test_sql_batch_runs_one_scoped_request_and_returns_results_in_order(self):
        endpoint = "http://127.0.0.1:1234"
        responses = [{"status": "OK", "result": {"indexes": {}}}, {"status": "OK", "result": [{"count": 2}]}]
        with patch.object(upgrade, "request", return_value=responses) as request:
            self.assertEqual(upgrade.sql_batch(endpoint, ("test", "fixture"),
                ["INFO FOR TABLE sample;", "SELECT count() FROM sample GROUP ALL;"],
                "test_ns", "test_db"), [{"indexes": {}}, [{"count": 2}]])
        request.assert_called_once()
        url, body, headers = request.call_args.args
        self.assertEqual(url, endpoint + "/sql")
        self.assertEqual(body, b"INFO FOR TABLE sample;\nSELECT count() FROM sample GROUP ALL;")
        self.assertEqual(headers["surreal-ns"], "test_ns")
        self.assertEqual(headers["surreal-db"], "test_db")
        self.assertEqual(request.call_args.kwargs["timeout"], upgrade.TRANSFER_TIMEOUT)
        with patch.object(upgrade, "request", return_value=[{"status": "OK", "result": None}]) as single:
            upgrade.sql(endpoint, ("test", "fixture"), "REMOVE NAMESPACE test_ns;", timeout=upgrade.TRANSFER_TIMEOUT)
        self.assertEqual(single.call_args.kwargs["timeout"], upgrade.TRANSFER_TIMEOUT)

    def test_sql_batch_rejects_any_failed_or_missing_result_without_echoing_response(self):
        success = {"status": "OK", "result": 1}
        for responses in (
            [success, {"status": "ERR", "result": "sensitive fixture payload"}],
            [success],
            [success, {"status": "OK"}],
        ):
            with self.subTest(responses=responses), patch.object(upgrade, "request", return_value=responses):
                with self.assertRaisesRegex(RuntimeError, "^database inventory query failed$"):
                    upgrade.sql_batch("http://127.0.0.1:1234", ("test", "fixture"), ["RETURN 1;", "RETURN 2;"])

    def test_empty_sql_batch_does_not_send_a_request(self):
        with patch.object(upgrade, "request") as request:
            self.assertEqual(upgrade.sql_batch("http://127.0.0.1:1234", ("test", "fixture"), []), [])
            request.assert_not_called()

    def test_inventory_batches_table_counts_and_quotes_numeric_leading_identifiers(self):
        name = '953lb2sli64ha56neo25'
        auth = ("test", "test")
        tables = {"z_empty": "DEFINE TABLE z_empty", "a_view": "DEFINE TABLE a_view AS SELECT * FROM fixture",
                  name: "DEFINE TABLE fixture"}
        with (patch.object(upgrade, "sql", side_effect=[{"namespaces": {name: ""}},
                    {"databases": {name: ""}}, {"tables": tables}]) as sql,
              patch.object(upgrade, "sql_batch", return_value=[[{"count": 2}], []]) as batch):
            self.assertEqual(upgrade.inventory("http://fixture", auth), {(name, name): {name: 2, "z_empty": 0}})
        self.assertEqual(sql.call_count, 3)
        batch.assert_called_once_with("http://fixture", auth, [
            f"SELECT count() AS count FROM `{name}` GROUP ALL;",
            "SELECT count() AS count FROM `z_empty` GROUP ALL;",
        ], name, name)
        for invalid in ('', 'db`', 'a.b', 'a\nb', 'db; DELETE data;'):
            with self.assertRaises(RuntimeError):
                upgrade.identifier(invalid)

    def test_capabilities_require_clean_certified_storage(self):
        upgrade.validate_capability(capability())
        for value in ({}, {"storage": {}}, {**capability(), "backend": {"name": "surrealkv"}}):
            with self.assertRaises(RuntimeError):
                upgrade.validate_capability(value)

    def test_parse_version_extracts_native_quota_five_with_build_sha(self):
        output = "4.0.1-native-quota.5+sha.34b789f56a49 for linux on aarch64"
        self.assertEqual(upgrade.parse_version(output), "4.0.1-native-quota.5")

    def test_native_quota_five_is_steady_state_compatible_but_not_upgrade_target(self):
        candidate = capability()
        candidate["fork"]["release"] = "4.0.1-native-quota.5"
        candidate["storage"]["marker"]["minimum_compatible_fork_release"] = "4.0.1-native-quota.5"
        upgrade.validate_capability(candidate, "rocksdb", upgrade.COMPATIBLE_RELEASES)
        with self.assertRaises(RuntimeError):
            upgrade.validate_capability(candidate)

    def test_native_quota_six_reading_a_store_five_marked_is_steady_state_compatible(self):
        candidate = capability()
        candidate["fork"]["release"] = "4.0.1-native-quota.6"
        candidate["storage"]["marker"]["minimum_compatible_fork_release"] = "4.0.1-native-quota.5"
        upgrade.validate_capability(candidate, "rocksdb", upgrade.COMPATIBLE_RELEASES)
        with self.assertRaises(RuntimeError):
            upgrade.validate_capability(candidate)

    def test_no_credentials_in_report(self):
        self.assertEqual(upgrade.redact(["surreal", "--pass", "fixture-secret", "--user=fixture"]),
                         ["surreal", "--pass", "[REDACTED]", "--user=[REDACTED]"])

    def test_dispatch_without_confirmation_never_inspects_host(self):
        with patch.object(upgrade, "inspect") as inspect:
            with self.assertRaises(RuntimeError):
                upgrade.upgrade(argparse.Namespace(confirmation="", approval_ref="approval"))
            inspect.assert_not_called()

    def test_empty_inventory_and_tagged_image_are_refused(self):
        with patch.object(upgrade, "sql", return_value={"namespaces": {}}):
            with self.assertRaisesRegex(RuntimeError, "empty"):
                upgrade.inventory("http://fixture", ("test", "test"))
        with self.assertRaisesRegex(RuntimeError, "digest-pinned"):
            upgrade.validate_image("ghcr.io/mainlistactivity/surrealdb-native-quota:latest")

    def test_import_sets_compatibility_three_before_chunked_upload(self):
        # 分块导入是唯一恢复路径：import_database 必须走 import_database_chunked
        # （一次性整灌在百 MB 级触发服务端死锁），COMPATIBILITY 3 仍须先于上传。
        with patch.object(upgrade, "sql") as sql, patch.object(upgrade, "import_database_chunked") as chunked:
            args = ("http://127.0.0.1:19000", ("test", "secret"), "main", "_system", Path("/backup/main--_system.surql"))

            def upload(*values, **kwargs):
                self.assertEqual(sql.call_count, 3)
                self.assertEqual(sql.call_args.args[2:], ("ALTER DATABASE COMPATIBILITY 3;", "main", "_system"))

            chunked.side_effect = upload
            upgrade.import_database(*args)
            chunked.assert_called_once_with(*args)

    def test_chunked_import_prefixes_exactly_one_option_import_per_chunk(self):
        # /import 流要求且仅要求首条是 OPTION IMPORT——导出流里的全部剥掉、
        # 每块由 flush 前缀恰好一条；断点续传跳过已完成语句。
        import tempfile
        nl = bytes([10])
        body = (b"OPTION IMPORT;" + nl + b"DEFINE TABLE a SCHEMAFULL;" + nl +
                (b"INSERT INTO a [{id: a:1}];" + nl) * 3)
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / "in.surql"
            src.write_bytes(body)
            sent = []

            def fake_transfer(endpoint, auth, ns, db, part, importing=False):
                sent.append(Path(part).read_bytes())

            with patch.object(upgrade, "http_transfer", side_effect=fake_transfer):
                result = upgrade.import_database_chunked(
                    "http://127.0.0.1:19000", ("t", "s"), "main", "db", src, chunk_bytes=60)
            self.assertTrue(result["chunks"] >= 2)
            for payload in sent:
                self.assertEqual(payload.count(b"OPTION IMPORT"), 1)
                self.assertTrue(payload.startswith(b"OPTION IMPORT;" + bytes([10])))
            # 断点状态：已完成语句数 = 流内非 OPTION IMPORT 语句总数
            self.assertEqual(result["statements"], 4)

    def test_check_has_no_host_writes(self):
        with patch.object(upgrade, "inspect", return_value=({"version": upgrade.SOURCE}, [], None, "local")), \
                patch("sys.argv", ["upgrade", "check", "--approval-ref", "test"]), \
                patch("builtins.print") as output, patch("builtins.open", side_effect=AssertionError("write")), \
                patch.object(upgrade, "switch", side_effect=AssertionError("switch")):
            upgrade.main()
            self.assertEqual(json.loads(output.call_args.args[0]), {"stage": "check", "status": "inspected", "version": upgrade.SOURCE})


class ContainerSafetyTests(unittest.TestCase):
    def test_memory_budget_is_current_available_fraction_capped_in_bytes(self):
        for available_kib, maximum, expected in [
            (8 * 1024 ** 2, "6144", 8 * 1024 ** 3 * 70 // 100),
            (16 * 1024 ** 2, "6144", 6 * 1024 ** 3),
            (8 * 1024 ** 2, "3072", 3 * 1024 ** 3),
            (2 * 1024 ** 2, "6144", 2 * 1024 ** 3 * 70 // 100),
        ]:
            with self.subTest(available=available_kib, maximum=maximum), \
                    patch.object(Path, "read_text", return_value=f"MemTotal: 999999999 kB\nMemAvailable: {available_kib} kB\n"):
                self.assertEqual(upgrade.memory_flags(maximum),
                                 ["--memory", str(expected), "--memory-swap", str(expected)])
        with patch.object(Path, "read_text", side_effect=["MemAvailable: 4194304 kB\n", "MemAvailable: 8388608 kB\n"]):
            self.assertNotEqual(upgrade.memory_flags(6144), upgrade.memory_flags(6144))

    def test_low_missing_or_malformed_available_memory_refuses_start(self):
        for text in ("MemAvailable: 2097151 kB\n", "MemTotal: 999999999 kB\n", "MemAvailable: unknown kB\n",
                     "MemAvailable: -1 kB\n", "MemAvailable: 999999999 B\n", ""):
            with self.subTest(text=text), patch.object(Path, "read_text", return_value=text):
                with self.assertRaises(upgrade.MaintenanceSafetyError):
                    upgrade.memory_flags(6144)
        for maximum in (0, -1, "", "invalid", None):
            with self.subTest(maximum=maximum):
                with self.assertRaises(upgrade.MaintenanceSafetyError):
                    upgrade.memory_flags(maximum)

    def test_state_missing_inspect_errors_and_unknown_fields_fail_closed(self):
        for code in (1, 125):
            with self.subTest(code=code), patch.object(upgrade.subprocess, "run", return_value=SimpleNamespace(returncode=code)):
                if code == 1:
                    self.assertIsNone(upgrade.container_state("fixture"))
                else:
                    with self.assertRaisesRegex(upgrade.MaintenanceSafetyError, "existence"):
                        upgrade.container_state("fixture")
        for state in ({}, None, {"Running": False, "Pid": 0}, {"Running": "false", "Pid": 0, "OOMKilled": False},
                      {"Running": False, "Pid": -1, "OOMKilled": False}, {"Running": False, "Pid": 0, "OOMKilled": "false"}):
            with self.subTest(state=state), \
                    patch.object(upgrade.subprocess, "run", return_value=SimpleNamespace(returncode=0)), \
                    patch.object(upgrade, "run", return_value=json.dumps([{"State": state}])):
                with self.assertRaisesRegex(upgrade.MaintenanceSafetyError, "exit state"):
                    upgrade.container_state("fixture")
        state = {"Running": False, "Pid": 0, "OOMKilled": True}
        with patch.object(upgrade.subprocess, "run", return_value=SimpleNamespace(returncode=0)), \
                patch.object(upgrade, "run", return_value=json.dumps([{"State": state}])):
            self.assertEqual(upgrade.container_state("fixture"), state)

    def test_retirement_confirms_exit_and_records_oom_before_removal(self):
        for initial_oom, final_oom in ((False, False), (False, True), (True, True)):
            with self.subTest(initial_oom=initial_oom, final_oom=final_oom), \
                    patch.object(upgrade, "container_state", side_effect=[
                        {"Running": True, "Pid": 123, "OOMKilled": initial_oom},
                        {"Running": False, "Pid": 0, "OOMKilled": final_oom}]) as state, \
                    patch.object(upgrade, "run") as run:
                self.assertEqual(upgrade.retire_container("fixture"), initial_oom or final_oom)
                self.assertEqual(state.call_count, 2)
                self.assertEqual([call.args for call in run.call_args_list], [
                    (upgrade.PODMAN, "stop", "--time", "30", "fixture"), (upgrade.PODMAN, "rm", "fixture")])
        with patch.object(upgrade, "container_state", return_value={"Running": False, "Pid": 0, "OOMKilled": True}), \
                patch.object(upgrade, "run") as run:
            self.assertTrue(upgrade.retire_container("fixture"))
            run.assert_called_once_with(upgrade.PODMAN, "rm", "fixture")
        with patch.object(upgrade, "container_state", return_value=None), patch.object(upgrade, "run") as run:
            self.assertFalse(upgrade.retire_container("fixture"))
            run.assert_not_called()

    def test_unconfirmed_exit_or_failed_stop_never_removes_container(self):
        for final in (None, {"Running": True, "Pid": 123}, {"Running": False, "Pid": 123}):
            with self.subTest(final=final), patch.object(upgrade, "container_state", side_effect=[
                    {"Running": True, "Pid": 123, "OOMKilled": False}, final]), patch.object(upgrade, "run") as run:
                with self.assertRaises(upgrade.MaintenanceSafetyError):
                    upgrade.retire_container("fixture")
                run.assert_called_once_with(upgrade.PODMAN, "stop", "--time", "30", "fixture")
        with patch.object(upgrade, "container_state", return_value={"Running": True, "Pid": 123, "OOMKilled": False}), \
                patch.object(upgrade, "run", side_effect=RuntimeError("stop failed")) as run:
            with self.assertRaisesRegex(RuntimeError, "stop failed"):
                upgrade.retire_container("fixture")
            self.assertEqual(run.call_count, 1)

    def test_idle_guard_checks_source_temporaries_and_host_processes(self):
        with patch.object(upgrade, "container_state", return_value=None) as state, \
                patch.object(upgrade, "running_surreal_pids", return_value=[]):
            upgrade.assert_database_idle()
            self.assertEqual([call.args[0] for call in state.call_args_list], [upgrade.CONTAINER, *upgrade.temporary_names()])
        for state in ({"Running": True, "Pid": 1}, {"Running": False, "Pid": 1}):
            with self.subTest(state=state), patch.object(upgrade, "container_state", return_value=state):
                with self.assertRaisesRegex(upgrade.MaintenanceSafetyError, "overlap"):
                    upgrade.assert_database_idle()
        with patch.object(upgrade, "container_state", return_value=None), \
                patch.object(upgrade, "running_surreal_pids", return_value=["123"]):
            with self.assertRaisesRegex(upgrade.MaintenanceSafetyError, "another SurrealDB"):
                upgrade.assert_database_idle()

    def test_host_process_guard_includes_unmanaged_and_deleted_binaries(self):
        with patch.object(Path, "iterdir", return_value=[Path("/proc/100"), Path("/proc/101"), Path("/proc/102"), Path("/proc/version")]), \
                patch.object(Path, "readlink", side_effect=[Path("/surreal"), Path("/surreal-upgrade (deleted)"), Path("/usr/bin/python3")]):
            self.assertEqual(upgrade.running_surreal_pids(), ["100", "101"])
        with patch.object(Path, "iterdir", return_value=[Path("/proc/100")]), \
                patch.object(Path, "readlink", side_effect=FileNotFoundError):
            self.assertEqual(upgrade.running_surreal_pids(), [])

    def test_origin_wait_retries_503_and_legacy_down_until_database_recovers(self):
        def body(data):
            reply = io.BytesIO(json.dumps(data).encode())
            reply.status = 200
            return reply

        healthy = {"status": "ok", "surrealdb": "up"}
        responses = [body(healthy), urllib.error.HTTPError("http://fixture/health", 503, "", {}, None),
                     body({"status": "degraded", "surrealdb": "down"}), body(healthy)]
        with patch.object(upgrade.urllib.request, "urlopen", side_effect=responses) as calls, \
                patch.object(upgrade.time, "sleep"):
            upgrade.wait_health("http://fixture", origin=True)
            self.assertEqual(calls.call_count, 1)
            upgrade.wait_health("http://fixture", origin=True)
            self.assertEqual(calls.call_count, 4)

    def test_health_reports_oom_immediately_without_polling_endpoint(self):
        with patch.object(upgrade, "container_state", return_value={"Running": False, "Pid": 0, "OOMKilled": True}), \
                patch.object(upgrade.urllib.request, "urlopen") as urlopen:
            with self.assertRaisesRegex(upgrade.MaintenanceSafetyError, "OOMKilled"):
                upgrade.wait_health("http://127.0.0.1:8000", container="fixture")
            urlopen.assert_not_called()

    def test_preflight_failure_always_retires_and_preserves_oom_reason(self):
        for oom in (False, True):
            with self.subTest(oom=oom), patch.object(upgrade, "assert_database_idle"), \
                    patch.object(upgrade, "require_new_container"), patch.object(upgrade, "memory_flags", return_value=[]), \
                    patch.object(upgrade, "run", side_effect=RuntimeError("CLI failed")), \
                    patch.object(upgrade, "retire_container", return_value=oom) as retire:
                with self.assertRaisesRegex(RuntimeError, "OOMKilled" if oom else "CLI failed"):
                    upgrade.run_target_cli("image", "fixture", ["version"])
                retire.assert_called_once_with("fixture")


class SandboxTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="sck-db-upgrade-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.data = self.root / "data"
        self.data.mkdir()
        (self.data / "old-records").write_text("unchanged")
        self.candidate = self.root / "candidate"
        self.candidate.write_bytes(b"test binary")
        self.contract = self.root / "compatibility.ts"
        self.contract.write_text(f'forkRelease: "{upgrade.TARGET}"')
        self.backups = self.root / "backups"
        self.backups.mkdir()
        self.unit = self.root / "surrealdb.service"
        self.unit.write_text("[Service]\nExecStart=/usr/bin/podman run fixture\n")
        self.fence = self.root / "fence"
        self.unfence = self.root / "unfence"
        self.fence.touch()
        self.unfence.touch()
        self.args = argparse.Namespace(confirmation=upgrade.CONFIRMATION, approval_ref="sandbox-only",
                                       binary=str(self.candidate), sha256=upgrade.digest(self.candidate), image="", receipt=None,
                                       storage_engine="rocksdb", defer_origin_start=False)
        self.report = {"version": upgrade.SOURCE, "binary": "/surreal", "systemd_exec_start_path": upgrade.PODMAN,
                       "container_image": upgrade.SOURCE_IMAGE, "architecture": "aarch64", "storage_engine": "rocksdb",
                       "free_bytes": 10 ** 12, "data_bytes": 10, "capabilities": capability(), "service_user": "test"}
        self.argv = ["/old/surreal", "start", "rocksdb://" + str(self.data)]
        self.counts = {("main", "_system"): {"workspace": 1}, ("main", "ws_one"): {},
                       ("main", "platform_content"): {"article": 2}}
        self.calls = []
        self.containers = {}
        self.source_running = True
        stack = ExitStack()
        self.addCleanup(stack.close)
        for key, value in {"LOCK": self.root / "lock", "DROPIN": self.root / "systemd" / "override.conf",
                           "RELEASES": self.root / "bin" / "releases", "ORIGIN_CONTRACT": self.contract,
                           "BACKUPS": self.backups, "UNIT": self.unit, "DATA": self.data}.items():
            stack.enter_context(patch.object(upgrade, key, value))
        self.inspect = stack.enter_context(patch.object(upgrade, "inspect", side_effect=[
            (self.report, self.argv, self.data, "http://local"),
            ({**self.report, "version": upgrade.TARGET, "binary_sha256": self.args.sha256}, self.argv, self.data, "http://local")]))
        stack.enter_context(patch.object(upgrade, "credentials", return_value=("fixture", "fixture-password")))
        stack.enter_context(patch.object(upgrade, "trusted_file"))
        self.config = {"SURREAL_UPGRADE_FENCE": str(self.fence), "SURREAL_UPGRADE_UNFENCE": str(self.unfence),
                       "SURREAL_UPGRADE_MEMORY_MAX_MIB": "4096", "SURREAL_UPGRADE_SERVICE_MEMORY": "8192m"}
        stack.enter_context(patch.object(upgrade, "host_env", return_value=self.config))
        self.inventory = stack.enter_context(patch.object(upgrade, "inventory", return_value=self.counts))
        self.real_restore_drill = upgrade.restore_drill
        self.restore_drill = stack.enter_context(patch.object(upgrade, "restore_drill"))
        self.memory = stack.enter_context(patch.object(upgrade, "memory_flags",
            return_value=["--memory", "4294967296", "--memory-swap", "4294967296"]))
        stack.enter_context(patch.object(upgrade, "container_state", side_effect=self.fake_state))
        stack.enter_context(patch.object(upgrade, "running_surreal_pids", return_value=[]))
        self.validate_accesses = stack.enter_context(patch.object(upgrade, "validate_record_accesses"))
        stack.enter_context(patch.object(upgrade.os, "fchown"))
        stack.enter_context(patch.object(upgrade, "export_database", side_effect=self.export_database))
        stack.enter_context(patch.object(upgrade, "import_database", side_effect=self.import_database))
        self.request = stack.enter_context(patch.object(upgrade, "request", return_value=capability()))
        stack.enter_context(patch.object(upgrade, "wait_health"))
        stack.enter_context(patch.object(upgrade, "run", side_effect=self.fake_run))

    def fake_run(self, *args, env=None):
        self.calls.append(args)
        if args == ("systemctl", "stop", upgrade.SERVICE):
            self.source_running = False
        if args == ("systemctl", "start", upgrade.SERVICE):
            self.assertFalse(any(state["Running"] or state["Pid"] for state in self.containers.values()))
            self.source_running = True
        if args[:2] == (upgrade.PODMAN, "run"):
            self.assertFalse(self.source_running)
            self.assertFalse(any(state["Running"] or state["Pid"] for state in self.containers.values()))
            name = args[args.index("--name") + 1]
            self.containers[name] = {"Running": "--detach" in args, "Pid": 123 if "--detach" in args else 0, "OOMKilled": False}
            self.assertNotIn("--rm", args)
            self.assertEqual(args[args.index("--memory") + 1], args[args.index("--memory-swap") + 1])
        if args[:2] == (upgrade.PODMAN, "stop"):
            self.containers[args[-1]].update(Running=False, Pid=0)
        if args[:2] == (upgrade.PODMAN, "rm"):
            state = self.containers.pop(args[-1])
            self.assertFalse(state["Running"])
            self.assertEqual(state["Pid"], 0)
        if args[0] == "cp":
            shutil.copytree(args[-2], args[-1])
        if "inspect" in args:
            return json.dumps([{"Path": "/surreal-upgrade"}])
        return upgrade.TARGET + "+sha.fixture" if "version" in args else ""

    def fake_state(self, name):
        state = ({"Running": True, "Pid": 12, "OOMKilled": False} if self.source_running else None) \
            if name == upgrade.CONTAINER else self.containers.get(name)
        self.calls.append(("state", name, state.copy() if state else None))
        return state

    def export_database(self, endpoint, auth, namespace, database, output):
        self.calls.append(("export_database", namespace, database))
        output.write_text("fixture export")

    def import_database(self, endpoint, auth, namespace, database, source):
        self.assertEqual(source.read_text(), "fixture export")
        self.calls.append(("import_database", namespace, database))

    def test_success_exports_all_databases_then_imports_into_new_directory(self):
        result = upgrade.upgrade(self.args)
        self.assertEqual(result["state"], "healthy")
        self.assertEqual(len(list(Path(result["backup"]).glob("*.surql"))), 6)
        self.assertEqual(self.validate_accesses.call_count, 3)
        summary = json.loads((Path(result["backup"]) / "access-transforms.json").read_text())
        self.assertEqual(len(summary), 3)
        self.assertTrue(all(row["replacements"] == 0 for row in summary))
        imports = [i for i, args in enumerate(self.calls) if args[0] == "import_database"]
        self.assertEqual(len(imports), 3)
        self.assertLess(self.calls.index(("systemctl", "stop", upgrade.SERVICE)), imports[0])
        dropin = upgrade.DROPIN.read_text()
        self.assertIn("# 由 render-surrealdb-dropin.py 生成。", dropin)
        self.assertIn("ExecStartPre=/usr/bin/podman rm -f --ignore surrealdb", dropin)
        self.assertIn("StandardOutput=null\nStandardError=journal\nSyslogIdentifier=surrealdb\n", dropin)
        self.assertIn("--cgroups=no-conmon --attach=stdout --log-driver=journald --log-opt=tag=surrealdb", dropin)
        self.assertIn("--memory 8192m --memory-swap 8192m", dropin)
        self.assertIn("--env SURREAL_QUOTA_WRITE_FENCE_DRAIN=false", dropin)
        self.assertIn(upgrade.SOURCE_IMAGE, dropin)
        self.assertIn("data-native-4.0-", dropin)
        self.assertNotIn(f"{self.data}:/data", dropin)
        self.assertIn(f"-v {upgrade.RELEASES / upgrade.TARGET / 'surreal'}:/surreal-upgrade:ro", dropin)
        self.assertTrue(dropin.endswith("--allow-net o.maplayer.top --deny-net --allow-funcs --deny-funcs http,file --allow-arbitrary-query record,system --deny-guests rocksdb:/data\n"))
        self.assertEqual(stat.S_IMODE(upgrade.DROPIN.stat().st_mode), 0o600)
        self.assertLess(self.calls.index(("systemctl", "daemon-reload")),
                        self.calls.index(("systemctl", "start", upgrade.SERVICE)))
        self.assertEqual((Path(result["backup"]) / "surrealdb.service.original").read_text(), self.unit.read_text())
        self.assertEqual(self.calls[-1], (str(self.unfence),))
        self.assertEqual((self.data / "old-records").read_text(), "unchanged")
        self.assertEqual(self.restore_drill.call_args.args[:2], (upgrade.SOURCE_IMAGE, self.report["binary"]))

    def test_promoted_image_renders_digest_without_binary_mount(self):
        image = "ghcr.io/mainlistactivity/surrealdb-native-quota@sha256:" + "a" * 64
        receipt = self.root / "receipt.json"
        receipt.write_text(json.dumps({"stage": "production", "candidate": {"reference": image, "release": upgrade.TARGET}}))
        self.args.image = image
        self.args.receipt = str(receipt)
        del self.config["SURREAL_UPGRADE_SERVICE_MEMORY"]
        self.inspect.side_effect = [
            (self.report, self.argv, self.data, "http://local"),
            ({**self.report, "version": upgrade.TARGET, "container_image": image}, self.argv, self.data, "http://local"),
        ]
        self.assertEqual(upgrade.upgrade(self.args)["state"], "healthy")
        dropin = upgrade.DROPIN.read_text()
        self.assertIn(image, dropin)
        self.assertIn("--memory 6144m --memory-swap 6144m", dropin)
        self.assertNotIn("--entrypoint", dropin)

    def test_real_restore_drill_and_all_preflights_are_serial_and_limited(self):
        self.restore_drill.side_effect = self.real_restore_drill
        upgrade.upgrade(self.args)
        launches = [(i, args) for i, args in enumerate(self.calls) if args[:2] == (upgrade.PODMAN, "run")]
        self.assertEqual(len(launches), 4)
        self.assertLess(self.calls.index(("systemctl", "stop", upgrade.SERVICE)), launches[0][0])
        for (index, args), (next_index, _) in zip(launches, launches[1:]):
            name = args[args.index("--name") + 1]
            removal = self.calls.index((upgrade.PODMAN, "rm", name))
            self.assertLess(index, removal)
            self.assertLess(removal, next_index)
            self.assertIn(("state", name, {"Running": False, "Pid": 0, "OOMKilled": False}), self.calls[index:removal])
        self.assertFalse(self.containers)
        self.assertEqual([call.args for call in self.memory.call_args_list], [("4096",)] * 4)

    def test_source_stop_without_actual_exit_never_launches_another_process(self):
        run = self.fake_run
        def ignore_stop(*args, **kwargs):
            if args == ("systemctl", "stop", upgrade.SERVICE):
                self.calls.append(args)
                return ""
            return run(*args, **kwargs)
        with patch.object(upgrade, "run", side_effect=ignore_stop):
            with self.assertRaisesRegex(RuntimeError, "has not exited"):
                upgrade.upgrade(self.args)
        self.assertFalse(any(call[:2] == (upgrade.PODMAN, "run") for call in self.calls))
        self.assertNotIn(("systemctl", "start", upgrade.SERVICE), self.calls)
        self.assertNotIn((str(self.unfence),), self.calls)

    def test_restore_drill_oom_never_launches_trial_and_recovers_only_after_exit(self):
        self.restore_drill.side_effect = self.real_restore_drill
        def fail_health(endpoint, origin=False, container=None):
            if container == upgrade.temporary_names()[2]:
                self.containers[container].update(Running=False, Pid=0, OOMKilled=True)
                raise RuntimeError("health failed")
        with patch.object(upgrade, "wait_health", side_effect=fail_health):
            with self.assertRaisesRegex(RuntimeError, "OOMKilled"):
                upgrade.upgrade(self.args)
        launches = [call for call in self.calls if call[:2] == (upgrade.PODMAN, "run")]
        self.assertEqual(len(launches), 3)
        self.assertNotIn(upgrade.temporary_names()[-1], [call[call.index("--name") + 1] for call in launches])
        removal = self.calls.index((upgrade.PODMAN, "rm", upgrade.temporary_names()[2]))
        self.assertLess(removal, self.calls.index(("systemctl", "start", upgrade.SERVICE)))
        self.assertNotIn((str(self.unfence),), self.calls)

    def test_trial_oom_reports_reason_and_retires_before_source_restart(self):
        def fail_import(*args):
            self.containers[upgrade.temporary_names()[-1]].update(Running=False, Pid=0, OOMKilled=True)
            raise RuntimeError("private transfer error")
        with patch.object(upgrade, "import_database", side_effect=fail_import):
            with self.assertRaisesRegex(RuntimeError, "OOMKilled") as error:
                upgrade.upgrade(self.args)
        self.assertNotIn("private transfer error", str(error.exception))
        removal = self.calls.index((upgrade.PODMAN, "rm", upgrade.temporary_names()[-1]))
        self.assertLess(removal, self.calls.index(("systemctl", "start", upgrade.SERVICE)))
        self.assertNotIn((str(self.unfence),), self.calls)

    def test_low_memory_refuses_first_temporary_launch_and_recovers_source(self):
        self.memory.side_effect = upgrade.MaintenanceSafetyError("host MemAvailable below 2 GiB")
        with self.assertRaisesRegex(RuntimeError, "MemAvailable below 2 GiB"):
            upgrade.upgrade(self.args)
        self.assertFalse(any(call[:2] == (upgrade.PODMAN, "run") for call in self.calls))
        self.assertIn(("systemctl", "start", upgrade.SERVICE), self.calls)
        self.assertNotIn((str(self.unfence),), self.calls)

    def test_unconfirmed_trial_stop_never_restarts_source_or_switches(self):
        run = self.fake_run
        def refuse_stop(*args, **kwargs):
            if args[:2] == (upgrade.PODMAN, "stop"):
                raise RuntimeError("stop failed")
            return run(*args, **kwargs)
        with patch.object(upgrade, "run", side_effect=refuse_stop):
            with self.assertRaisesRegex(RuntimeError, "stop failed"):
                upgrade.upgrade(self.args)
        self.assertNotIn(("systemctl", "start", upgrade.SERVICE), self.calls)
        self.assertFalse(upgrade.DROPIN.exists())
        self.assertNotIn((str(self.unfence),), self.calls)

    def test_nondefault_inspected_source_path_reaches_exports_and_restore(self):
        self.report["binary"] = "/opt/source-db"
        result = upgrade.upgrade(self.args)
        self.assertEqual(result["state"], "healthy")
        self.assertEqual(self.restore_drill.call_args.args[1], "/opt/source-db")

    def test_export_failure_keeps_source_database_running_and_fence_closed(self):
        with patch.object(upgrade, "export_database", side_effect=RuntimeError("container database export failed")):
            with self.assertRaisesRegex(RuntimeError, "maintenance fence retained=True"):
                upgrade.upgrade(self.args)
        self.assertNotIn(("systemctl", "stop", upgrade.SERVICE), self.calls)
        self.assertNotIn(("systemctl", "start", upgrade.ORIGIN), self.calls)
        self.assertNotIn((str(self.unfence),), self.calls)
        self.restore_drill.assert_not_called()
        self.assertEqual((self.data / "old-records").read_text(), "unchanged")

    def test_unsafe_redaction_stops_before_source_database_stop_or_trial_import(self):
        with patch.object(upgrade, "transform_export", side_effect=RuntimeError("unsupported redaction")):
            with self.assertRaisesRegex(RuntimeError, "maintenance fence retained=True"):
                upgrade.upgrade(self.args)
        self.assertNotIn(("systemctl", "stop", upgrade.SERVICE), self.calls)
        self.assertFalse(any(call[0] == "import_database" for call in self.calls))

    def test_count_mismatch_restores_original_unit_on_untouched_old_directory(self):
        self.inventory.side_effect = [self.counts, self.counts, {}]
        with self.assertRaisesRegex(RuntimeError, "maintenance fence retained=True"):
            upgrade.upgrade(self.args)
        self.assertFalse(upgrade.DROPIN.exists())
        self.assertIn(("systemctl", "start", upgrade.SERVICE), self.calls)
        self.assertNotIn((str(self.unfence),), self.calls)
        self.assertNotIn(("systemctl", "start", upgrade.ORIGIN), self.calls)
        self.assertEqual((self.data / "old-records").read_text(), "unchanged")

    def test_default_mode_refuses_old_origin_before_fencing(self):
        self.contract.write_text(f'forkRelease: "{upgrade.SOURCE}"')
        with self.assertRaisesRegex(RuntimeError, "stage the compatible origin"):
            upgrade.upgrade(self.args)
        self.assertEqual(self.calls, [])

    def test_deferred_origin_requires_no_current_contract_and_retains_fence(self):
        self.args.defer_origin_start = True
        self.contract.unlink()
        result = upgrade.upgrade(self.args)
        self.assertEqual(result["state"], "database_ready_origin_stopped")
        self.assertEqual(result["write_fence"], "retained")
        self.assertIn((str(self.fence),), self.calls)
        self.assertIn(("systemctl", "stop", upgrade.ORIGIN), self.calls)
        self.assertIn(("systemctl", "start", upgrade.SERVICE), self.calls)
        self.assertNotIn(("systemctl", "start", upgrade.ORIGIN), self.calls)
        self.assertNotIn((str(self.unfence),), self.calls)

    def test_deferred_mode_count_mismatch_still_restores_old_database(self):
        self.args.defer_origin_start = True
        self.contract.unlink()
        upgrade.DROPIN.parent.mkdir()
        original_dropin = b"[Service]\n# Original override\n"
        upgrade.DROPIN.write_bytes(original_dropin)
        self.inventory.side_effect = [self.counts, self.counts, self.counts, {}]
        with self.assertRaisesRegex(RuntimeError, "maintenance fence retained=True"):
            upgrade.upgrade(self.args)
        self.assertEqual(upgrade.DROPIN.read_bytes(), original_dropin)
        self.assertEqual(next(self.backups.glob(f"*/{upgrade.DROPIN.name}.bak")).read_bytes(), original_dropin)
        self.assertEqual(self.calls.count(("systemctl", "daemon-reload")), 2)
        self.assertNotIn(("systemctl", "start", upgrade.ORIGIN), self.calls)
        self.assertNotIn((str(self.unfence),), self.calls)
        self.assertEqual((self.data / "old-records").read_text(), "unchanged")

    def test_invalid_final_service_memory_refuses_before_fencing(self):
        self.config["SURREAL_UPGRADE_SERVICE_MEMORY"] = "6143m"
        with self.assertRaisesRegex(ValueError, "6144m"):
            upgrade.upgrade(self.args)
        self.assertEqual(self.calls, [])
        self.assertFalse(upgrade.DROPIN.exists())

    def test_uncertified_surrealkv_never_imports_or_switches(self):
        self.args.storage_engine = "surrealkv"
        rejected = capability()
        rejected["storage"]["backend"] = "surrealkv"
        rejected["backend"]["name"] = "surrealkv"
        rejected["backend"]["hard_quota_certified"] = False
        self.request.return_value = rejected
        with self.assertRaisesRegex(RuntimeError, "maintenance fence retained=True"):
            upgrade.upgrade(self.args)
        self.assertFalse(any(call[0] == "import_database" for call in self.calls))
        self.assertFalse(upgrade.DROPIN.exists())
        self.assertEqual((self.data / "old-records").read_text(), "unchanged")

    def test_checksum_mismatch_never_inspects_or_fences(self):
        self.args.sha256 = "0" * 64
        with self.assertRaisesRegex(RuntimeError, "checksum"):
            upgrade.upgrade(self.args)
        self.inspect.assert_not_called()
        self.assertEqual(self.calls, [])

    def test_already_target_is_read_only_noop(self):
        self.report["version"] = upgrade.TARGET
        self.assertEqual(upgrade.upgrade(self.args)["state"], "already_target")
        self.assertEqual(self.calls, [])

    def test_other_release_is_refused_before_stopping_writes(self):
        self.report["version"] = "3.3.1-native-quota.1"
        with self.assertRaisesRegex(RuntimeError, "exact 3.3"):
            upgrade.upgrade(self.args)
        self.assertEqual(self.calls, [])


@unittest.skipUnless(os.environ.get("SURREAL_UPGRADE_SOURCE_BINARY") and os.environ.get("SURREAL_UPGRADE_TARGET_BINARY"),
                     "requires local 3.3 and candidate.233 binaries")
class AccessRotationBinaryTests(unittest.TestCase):
    def test_http_export_transform_import_and_employee_signin(self):
        processes = []
        with tempfile.TemporaryDirectory(prefix="sck-access-rotation-") as directory:
            try:
                endpoints = []
                for variable in ("SURREAL_UPGRADE_SOURCE_BINARY", "SURREAL_UPGRADE_TARGET_BINARY"):
                    with socket.socket() as listener:
                        listener.bind(("127.0.0.1", 0))
                        port = listener.getsockname()[1]
                    process = subprocess.Popen([os.environ[variable], "start", "--bind", f"127.0.0.1:{port}",
                                                "--allow-all", "--user", "root", "--pass", "fixture-password", "memory"],
                                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                               env={**os.environ, "SURREAL_LOG": "info"})
                    processes.append(process)
                    endpoint = f"http://127.0.0.1:{port}"
                    upgrade.wait_health(endpoint)
                    endpoints.append(endpoint)
                source, target = endpoints
                auth = ("root", "fixture-password")
                ns = db = "access_rotation_fixture"
                upgrade.sql(source, auth, f"DEFINE NAMESPACE IF NOT EXISTS {ns};")
                upgrade.sql(source, auth, f"DEFINE DATABASE IF NOT EXISTS {db};", ns)
                upgrade.sql(source, auth, "DEFINE TABLE user SCHEMALESS PERMISSIONS FULL;", ns, db)
                upgrade.sql(source, auth, 'CREATE user:bot CONTENT {subject: "fixture-employee", kind: "virtual", virtual_profile: {status: "active"}};', ns, db)
                upgrade.sql(source, auth, 'CREATE employee_credential:bot CONTENT {employee: user:bot, secret: "fixture-secret"};', ns, db)
                schema = (Path(__file__).parents[2] / "shared/sql/workspace-template/001-access.surql").read_text()
                employee = "DEFINE ACCESS OVERWRITE employee" + schema.split("DEFINE ACCESS OVERWRITE employee", 1)[1]
                upgrade.sql(source, auth, employee, ns, db)
                signin = json.dumps({"NS": ns, "DB": db, "AC": "employee", "subject": "fixture-employee", "pass": "fixture-secret"}).encode()
                headers = {"Accept": "application/json", "Content-Type": "application/json"}
                old_token = upgrade.request(source + "/signin", signin, headers)["token"]
                original, transformed = Path(directory) / "original.surql", Path(directory) / "import.surql"
                with patch.object(upgrade.os, "fchown"):
                    upgrade.export_database(source, auth, ns, db, original)
                    access_lines = [line for line in original.read_bytes().splitlines() if line.startswith(b"DEFINE ACCESS ")]
                    self.assertEqual(len(access_lines), 1)
                    self.assertIn(b"SIGNIN", access_lines[0])
                    self.assertIn(b"[REDACTED]", access_lines[0])
                    original_hash = upgrade.digest(original)
                    details = upgrade.transform_export(original, transformed)
                    self.assertEqual(details, {"replacements": 2, "record_accesses": ["employee"]})
                    self.assertEqual(upgrade.digest(original), original_hash)
                    upgrade.import_database(target, auth, ns, db, transformed)
                upgrade.validate_record_accesses(target, auth, ns, db, details["record_accesses"])
                token = upgrade.request(target + "/signin", signin, headers)["token"]
                self.assertTrue(token)
                self.assertNotEqual(token, old_token)
                result = upgrade.request(target + "/sql", b"RETURN $auth.id;", {"Accept": "application/json", "Content-Type": "text/plain", "Authorization": "Bearer " + token})
                self.assertEqual(result[0]["status"], "OK")
                self.assertEqual(result[0]["result"], "user:bot")
                with self.assertRaises(urllib.error.HTTPError) as rejected:
                    upgrade.request(target + "/sql", b"RETURN $auth.id;", {"Accept": "application/json", "Content-Type": "text/plain", "Authorization": "Bearer " + old_token})
                self.assertIn(rejected.exception.code, (401, 403))
                self.assertEqual(upgrade.inventory(source, auth)[(ns, db)], upgrade.inventory(target, auth)[(ns, db)])
                self.assertEqual(transformed.with_name(transformed.name + ".import.stderr.log").read_bytes(), b"HTTP 200\n")
            finally:
                for process in processes:
                    process.terminate()
                for process in processes:
                    process.wait(timeout=20)


class DrainEvidenceTests(unittest.TestCase):
    counts = ("websockets", "pending_live", "http_in_flight", "write_transactions_open",
              "write_transactions_committing", "maintenance_tasks_in_flight")
    idle = dict.fromkeys(counts, 0) | {"draining": True}

    @staticmethod
    def shell_function(path, name):
        source = Path(__file__).with_name(path).read_text()
        start = source.index(name + "() {")
        return source[start:source.index("\n}\n", start) + 2]

    def test_both_stop_commands_require_unambiguous_zero_in_every_counter(self):
        receipts = [("valid", json.dumps(self.idle), True),
                    ("future-field", json.dumps(self.idle | {"additional": 9}), True),
                    ("v5", '{"draining":true,"websockets":0,"pending_live":0}', False),
                    ("undrained", json.dumps(self.idle | {"draining": False}), False),
                    ("duplicate", json.dumps(self.idle)[:-1] + ', "websockets":0}', False),
                    ("no-json", "", False)]
        for key in self.counts:
            receipts.append((key + ":absent", json.dumps({k: v for k, v in self.idle.items() if k != key}), False))
            for bad in (None, False, "0", 0.0, -1, 1):
                receipts.append((key + ":" + repr(bad), json.dumps(self.idle | {key: bad}), False))
        for path in ("surrealdb-bg-update.sh", "surrealdb-blue-green.sh"):
            predicate = self.shell_function(path, "drained_zero") + "\ndrained_zero"
            for label, receipt, expected in receipts:
                with self.subTest(path=path, case=label):
                    result = subprocess.run(["bash", "-c", predicate], input=receipt, text=True, capture_output=True)
                    self.assertEqual(result.returncode == 0, expected)

    def test_restore_cannot_stop_an_instance_without_its_own_full_receipt(self):
        path = "surrealdb-bg-update.sh"
        functions = self.shell_function(path, "drained_zero") + "\n" + self.shell_function(path, "adopt_restore")
        # All host commands are stubs; only the two extracted production shell functions run.
        harness = """
note() { :; }; legacy_guard_off() { :; }; hono_deps_restore() { :; }; host_health_restore() { :; }
wait_ready_port() { :; }; stable_is_legacy() { [[ $LEGACY_READY == yes ]]; }; stable_healthy() { :; }
color_port() { echo "$1"; }; drain_api() { [[ $POST_OK == yes ]]; }
wait_drained() { if [[ $1 == blue ]]; then printf %s "$BLUE"; else printf %s "$GREEN"; fi | drained_zero; }
systemctl() { case "$1" in show) echo "$UNIT_STATE" ;; stop) echo "stop:$2" ;; esac; return 0; }
"""
        old = '{"draining":true,"websockets":0,"pending_live":0}'
        zero = json.dumps(self.idle)
        for label, blue, green, ready, posted, unit_state, stops, ok in [
                ("old-blue", old, zero, "yes", "yes", "active", [], False),
                ("unknown-green", zero, old, "yes", "yes", "active", ["stop:fixture@blue.service"], False),
                ("not-draining", zero, zero, "yes", "no", "active", [], False),
                ("legacy-not-ready", zero, zero, "no", "yes", "active", [], False),
                ("unknown-unit", zero, zero, "yes", "yes", "deactivating", [], False),
                ("both-confirmed", zero, zero, "yes", "yes", "active", ["stop:fixture@blue.service", "stop:fixture@green.service"], True)]:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as state:
                env = dict(os.environ, STATE=state, STABLE_PORT="fixture", ADOPTED_MARKER_NAME="marker",
                           LEGACY_UNIT="fixture-legacy", UNIT_PREFIX="fixture", LEGACY_READY=ready,
                           POST_OK=posted, BLUE=blue, GREEN=green, UNIT_STATE=unit_state)
                for call in ("adopt_restore", "adopt_restore drain"):
                    result = subprocess.run(["bash", "-c", "set -euo pipefail\n" + functions + harness + call],
                                            env=env, text=True, capture_output=True)
                    self.assertEqual(result.stdout.splitlines(), stops)
                    self.assertEqual(result.returncode == 0, ok, result.stderr)


    def stop_old(self, receipts, step=30, switched_back_at=None):
        """Runs the real stop-old against a node whose status is `receipts[(from second, body)]`."""
        path = "surrealdb-bg-update.sh"
        functions = "\n".join(self.shell_function(path, name) for name in
                              ("drained_zero", "drain_report", "wait_drained", "cmd_stop_old_inner"))
        # A fake clock, each wait lasting `step` seconds; every host command only logs.
        # Unset first: that takes SECONDS off the real clock, which could otherwise skip a second.
        answers = "".join(f"(( SECONDS < {start} )) || body={shlex.quote(body or '')}; " for start, body in receipts)
        harness = """
fail() { echo "ABORT: $*"; exit 1; }; note() { echo "$*"; }; need_root() { :; }; bg_trap_bootstrap() { :; }
sleep() { SECONDS=$((SECONDS + STEP)); }; color_port() { echo "$1"; }
active_color() { if [[ -n $BACK_AT ]] && (( SECONDS >= BACK_AT )); then echo blue; else echo green; fi; }
drain_api() { local body; ANSWERS [[ -n $body ]] || return 22; echo "$body"; }
systemctl() { [[ $1 == stop ]] && echo "STOP $2 at $SECONDS"; return 0; }
sole_state() { echo true; }
""".replace("ANSWERS", answers)
        with tempfile.TemporaryDirectory() as state:
            env = dict(os.environ, STATE=state, UNIT_PREFIX="fixture", DRAIN_BUDGET_SEC="120", STEP=str(step),
                       BACK_AT="" if switched_back_at is None else str(switched_back_at))
            result = subprocess.run(["bash", "-c", "set -eEuo pipefail\n" + functions + harness
                                     + "unset SECONDS; SECONDS=0; cmd_stop_old_inner blue"],
                                    env=env, text=True, errors="replace", capture_output=True, timeout=120)
            return result, (Path(state) / "op-in-progress").exists()

    def test_stop_old_keeps_a_node_a_slow_client_is_still_reading_from(self):
        slow = json.dumps(self.idle | {"http_in_flight": 1})
        result, in_progress = self.stop_old([(0, slow)])
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("STOP", result.stdout)
        self.assertIn("等待 120s", result.stdout)
        self.assertIn("http_in_flight=1", result.stdout)
        self.assertIn("保留运行", result.stdout)
        self.assertFalse(in_progress, "a refusal changed nothing, so nothing is left to restore")

    def test_stop_old_waits_for_the_slow_client_and_then_for_eight_idle_seconds(self):
        slow, idle = json.dumps(self.idle | {"http_in_flight": 1}), json.dumps(self.idle)
        result, _ = self.stop_old([(0, slow), (2, idle), (6, slow), (7, idle)], step=1)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        stopped = [line for line in result.stdout.splitlines() if line.startswith("STOP")]
        self.assertEqual(len(stopped), 1)
        self.assertEqual(int(stopped[0].split()[-1]), 15)

    def test_stop_old_refuses_what_it_cannot_confirm_and_says_why(self):
        unknown = json.dumps(self.idle | {"write_transactions_committing": None})
        v5 = '{"draining":true,"websockets":0,"pending_live":0}'
        for label, receipts, expected in [
                ("unknown-commit", [(0, unknown)], "write_transactions_committing=未知"),
                ("v5", [(0, v5)], "人工确认"),
                ("v5-names-the-field", [(0, v5)], "http_in_flight=未返回"),
                ("unreachable", [(0, None)], "没有返回可用状态"),
                ("becomes-unreachable", [(0, json.dumps(self.idle)), (1, None)], "没有返回可用状态"),
                ("not-draining", [(0, json.dumps(self.idle | {"draining": False}))], "未处于排空")]:
            with self.subTest(case=label):
                result, _ = self.stop_old(receipts)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("STOP", result.stdout)
                self.assertIn(expected, result.stdout)

    def test_stop_old_rechecks_the_active_color_after_the_wait(self):
        slow, idle = json.dumps(self.idle | {"http_in_flight": 1}), json.dumps(self.idle)
        result, _ = self.stop_old([(0, slow), (60, idle)], switched_back_at=30)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("STOP", result.stdout)
        self.assertIn("拒绝停止仍接流的 blue", result.stdout)


class BlueGreenTests(unittest.TestCase):
    def invoke(self, operation, color, *, ready=True, drained=True,
               drain_status='{"draining":true,"websockets":1,"pending_live":0}',
               gate_output="active_rooms=0\nactive_p2p_rooms=0\ngate_state=ok\n",
               meeting_override=False):
        script = Path(__file__).with_name("surrealdb-blue-green.sh")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "color").write_text("blue")
            (root / "netrc").touch(mode=0o600)
            gate = root / "meeting-deploy-gate.sh"
            gate.write_text("#!/usr/bin/env bash\nprintf %b " + repr(gate_output) + "\n")
            gate.chmod(0o755)
            commands = {
                "switch": """case $1 in
                    current) cat "$FIXTURE/color" ;;
                    switch) printf '%s' "$2" >"$FIXTURE/color"; echo "$*" >>"$FIXTURE/log" ;;
                    drained) echo "$*" >>"$FIXTURE/log"; [[ $DRAINED == true ]] ;;
                esac""",
                "systemctl": 'echo "$*" >>"$FIXTURE/log"',
                "curl": """case ${!#} in
                    */ready|*/health) [[ $READY == true ]] ;;
                    */_internal/drain) echo "$*" >>"$FIXTURE/log"; printf '%s\n' "$DRAIN_STATUS" ;;
                esac""",
            }
            for name, content in commands.items():
                executable = root / name
                executable.write_text("#!/usr/bin/env bash\n" + content + "\n")
                executable.chmod(0o755)
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "FIXTURE": tmp,
                   "READY": str(ready).lower(), "DRAINED": str(drained).lower(), "DRAIN_STATUS": drain_status,
                   "SURREAL_BG_LOCK_FILE": str(root / "lock"), "SURREAL_BG_CADDY_HOOK": str(root / "switch"),
                   "SURREAL_BG_NETRC": str(root / "netrc"), "SURREAL_BG_READY_SECONDS": "1",
                   "SURREAL_BG_DRAIN_SECONDS": "1", "SURREAL_BG_MEETING_GATE": str(gate),
                   **({"SURREAL_BG_MEETING_OVERRIDE": "1"} if meeting_override else {})}
            result = subprocess.run(["bash", "-c", 'sleep() { SECONDS=$((SECONDS + $1)); }; source "$0"',
                                     str(script), operation, color], env=env, capture_output=True,
                                    text=True, timeout=8, check=False)
            log = (root / "log").read_text() if (root / "log").exists() else ""
            return result, log

    def test_switch_starts_then_switches_and_drains_the_previous_color(self):
        result, log = self.invoke("switch", "green")
        self.assertEqual(result.returncode, 0, result.stderr)
        start, switch, drain = log.splitlines()
        self.assertEqual(start, "start surrealdb-bg@green.service")
        self.assertEqual(switch, "switch green http://127.0.0.1:18001")
        self.assertIn("--request POST http://127.0.0.1:18000/_internal/drain", drain)

    def test_unready_target_does_not_change_route(self):
        result, log = self.invoke("switch", "green", ready=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("switch green", log)

    def test_stop_rejects_active_and_nonempty_backend(self):
        active, log = self.invoke("stop", "blue")
        self.assertNotEqual(active.returncode, 0)
        self.assertEqual(log, "")
        nonempty, log = self.invoke("stop", "green")
        self.assertNotEqual(nonempty.returncode, 0)
        self.assertNotIn("stop surrealdb-bg@", log)

    def test_stop_reports_what_kept_the_backend_running(self):
        for status, expected in [
                (json.dumps(DrainEvidenceTests.idle | {"http_in_flight": 1}), "http_in_flight=1"),
                (json.dumps(DrainEvidenceTests.idle | {"write_transactions_committing": None}), "write_transactions_committing=未知"),
                ('{"draining":true,"websockets":0,"pending_live":0}', "人工确认")]:
            with self.subTest(status=status):
                result, log = self.invoke("stop", "green", drain_status=status)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected, result.stderr)
                self.assertIn("保留运行", result.stderr)
                self.assertNotIn("stop surrealdb-bg@", log)

    def test_only_valid_idle_status_reaches_the_caddy_drain_check(self):
        idle = json.dumps(DrainEvidenceTests.idle)
        _, log = self.invoke("stop", "green", drained=False, drain_status=idle)
        self.assertIn("drained green http://127.0.0.1:18001", log)
        for status in ("not JSON", '{"draining":true,"websockets":false,"pending_live":0}', '{"draining":true}'):
            with self.subTest(status=status):
                _, log = self.invoke("stop", "green", drain_status=status)
                self.assertNotIn("drained green", log)
                self.assertNotIn("stop surrealdb-bg@", log)


    def test_switch_blocks_on_active_sfu_or_p2p_or_unknown_and_allows_override(self):
        for label, out, expected in [
            ("sfu_active", "active_rooms=2\nactive_p2p_rooms=0\ngate_state=ok\n", "SFU=2"),
            ("p2p_active", "active_rooms=0\nactive_p2p_rooms=3\ngate_state=ok\n", "直连 P2P=3"),
            ("p2p_unknown", "active_rooms=0\np2p_state=unknown\ngate_state=unknown\n", "直连 P2P=未知"),
            ("sfu_unknown", "sfu_state=unknown\nactive_p2p_rooms=0\ngate_state=unknown\n", "SFU=未知"),
        ]:
            with self.subTest(label=label):
                res, log = self.invoke("switch", "green", gate_output=out)
                self.assertNotEqual(res.returncode, 0)
                self.assertIn(expected, res.stderr)
                self.assertNotIn("switch green", log)
        res, log = self.invoke(
            "switch", "green",
            gate_output="active_rooms=0\nactive_p2p_rooms=2\ngate_state=ok\n",
            meeting_override=True,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("switch green", log)


if __name__ == "__main__":
    unittest.main()
