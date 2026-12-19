import os
import unittest
from unittest.mock import patch
import sqlite3
import io
import json
from pathlib import Path
import tempfile
import backup


class Tests(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(':memory:')
        self.db.row_factory=sqlite3.Row
        self.db.executescript('CREATE TABLE x(id INTEGER PRIMARY KEY AUTOINCREMENT, value);'
                              'INSERT INTO x(value) VALUES(NULL),(NULL);DELETE FROM x WHERE id=2;')
        self.run_sql=lambda sql: self.db.execute(sql).fetchall()

    def test_roundtrip(self):
        self.db.execute("INSERT INTO x(value) VALUES(?)",("a'\n\0字",))
        self.db.execute("INSERT INTO x(value) VALUES(?)",(b'\x00\xff',))
        self.db.execute("INSERT INTO x(value) VALUES(?)",(2**62+1,))
        self.db.execute("DELETE FROM x WHERE id=5")
        clone=sqlite3.connect(':memory:')
        clone.executescript(backup.snapshot(self.run_sql).decode())
        self.assertEqual(clone.execute('SELECT * FROM x').fetchall(),
                         [tuple(row) for row in self.run_sql('SELECT * FROM x')])
        self.assertEqual(clone.execute('SELECT seq FROM sqlite_sequence').fetchone(), (5,))

    def test_partial(self):
        with self.assertRaises(ValueError):
            backup.snapshot(lambda sql:[row for row in self.run_sql(sql)
                                       if 'k' not in row.keys() or row['k']!='row'])

    def test_real_rejected(self):
        self.db.execute("INSERT INTO x(value) VALUES(1.5)")
        with self.assertRaises(TypeError):
            backup.snapshot(self.run_sql)

    def test_schema_drift(self):
        def change(sql):
            if 'json_array' in sql:
                self.db.execute('CREATE TABLE late(v)')
            return self.run_sql(sql)
        with self.assertRaises(ValueError):
            backup.snapshot(change)

    @unittest.skipUnless(os.getenv("MA_HONO_ROOT"), "requires ma_hono checkout")
    def test_migrations(self):
        for f in sorted((Path(os.environ["MA_HONO_ROOT"])/'drizzle/migrations').glob('*.sql')):
            self.db.executescript(f.read_text())
        data=backup.snapshot(self.run_sql)
        clone=sqlite3.connect(':memory:')
        clone.executescript(data.decode())
        self.assertGreater(len(json.loads(data.splitlines()[0][15:])['counts']),30)
        self.assertEqual(clone.execute('PRAGMA integrity_check').fetchone(),('ok',))

    def test_rest_read_metadata_and_reject_write(self):
        def reply(rows_written):
            body = json.dumps({"success": True, "errors": [], "result": [
                {"success": True, "meta": {"rows_read": 4, "rows_written": rows_written},
                 "results": [{"n": 2}]}
            ]}).encode()
            response = io.BytesIO(body)
            response.status = 200
            response.headers = {"Content-Length": str(len(body))}
            return response

        with tempfile.TemporaryDirectory() as tmp:
            token = Path(tmp) / "cred"
            token.write_text("synthetic-local-fixture")
            token.chmod(0o400)
            with patch("backup.urllib.request.build_opener") as factory:
                open_request = factory.return_value.open
                open_request.side_effect = [reply(0), reply(1)]
                run = backup.query_client("a" * 32, "00000000-0000-0000-0000-000000000001", token)
                with self.assertRaises(ValueError):
                    run("DELETE FROM x")
                open_request.assert_not_called()
                self.assertEqual(run("SELECT n FROM x"), [{"n": 2}])
                request = open_request.call_args.args[0]
                self.assertTrue(request.full_url.endswith("/00000000-0000-0000-0000-000000000001/query"))
                self.assertEqual(json.loads(request.data), {"sql": "SELECT n FROM x"})
                self.assertEqual(run.usage, {"queries": 1, "rows_read": 4})
                with self.assertRaises(ValueError):
                    run("SELECT n FROM x")
                self.assertEqual(run.usage, {"queries": 1, "rows_read": 4})

    def test_seal_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            dst=Path(tmp)/'backup.age'
            with patch('backup.subprocess.run',side_effect=OSError):
                with self.assertRaises(OSError):
                    backup.seal(b'data','age1'+'x'*58,dst)
            self.assertEqual(list(Path(tmp).iterdir()),[])


if __name__=='__main__':
    unittest.main()
