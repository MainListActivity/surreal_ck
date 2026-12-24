import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import assets
import runner


class Offline(unittest.TestCase):
    def test_only_pinned_github_release_candidate(self):
        base="https://github.com/MainListActivity/surrealdb/releases/download/"
        asset="/surreal-native-quota.linux-amd64.tgz"
        url=base+"candidate-v6"+asset
        self.assertEqual(assets.release_url(url),url)
        for bad in (url.replace("https:","http:"),url+"?x=1",url.replace("github.com/","github.com.evil/"),
                    base+"ci-only-memory"+asset,base+"candidate/v6"+asset,url.replace("surrealdb","other")):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                assets.release_url(bad)

    def test_inner_outer_and_commit_pins(self):
        env=dict(V6_URL="https://github.com/MainListActivity/surreal_ck/releases/download/v6/surreal-native-quota.linux-amd64.tgz",
                 V6_COMMIT="a"*40,V6_BINARY_SHA256="b"*64,V6_SHA256="c"*64)
        self.assertEqual(assets.v6_inputs(env)[1]["version"],"4.0.1-native-quota.6+sha."+"a"*12)
        for key,bad in (("V6_COMMIT",assets.V5),("V6_COMMIT","a"*12),("V6_SHA256","bad"),("V6_BINARY_SHA256","b"*63)):
            with self.subTest(key=key),self.assertRaises(ValueError):
                assets.v6_inputs({**env,key:bad})

    def test_duplicate_json_and_unknown_must_not_be_zero(self):
        with self.assertRaises(ValueError):
            assets.json_unique(b'{"a":0,"a":0}')
        raw='{"draining":true,"websockets":0,"pending_live":0}'
        fx=object.__new__(runner.Fixture)
        fx.request=lambda *args: (200,raw.encode())
        class Wrong:
            def decisions(self,data):
                return (True,True)
        fx.consumer=Wrong()
        with self.assertRaisesRegex(ValueError,"missing-state"):
            fx.window("v5","unknown")

    def test_feature_attestation_rejects_extra_memory_different_commit_and_bad_hash(self):
        import hashlib
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"receipt.json"
            doc=dict(git_sha="d"*40, storage_backend="tikv", build_features=sorted(assets.PRODUCTION_FEATURES))
            def sign():
                path.write_text(json.dumps(doc))
                return hashlib.sha256(path.read_bytes()).hexdigest()
            pin={"commit":"d"*40}
            self.assertEqual(assets.check_build_receipt(path,sign(),pin),sorted(assets.PRODUCTION_FEATURES))
            with self.assertRaisesRegex(ValueError,"SHA-256 mismatch"):
                assets.check_build_receipt(path,"0"*64,pin)
            doc["build_features"].append("storage-mem")
            with self.assertRaisesRegex(ValueError,"production feature"):
                assets.check_build_receipt(path,sign(),pin)
            doc.update(git_sha="e"*40,build_features=sorted(assets.PRODUCTION_FEATURES))
            with self.assertRaisesRegex(ValueError,"production feature"):
                assets.check_build_receipt(path,sign(),pin)

    def test_bad_phase_status_fails_no_hidden_retry(self):
        fx=object.__new__(runner.Fixture)
        from unittest.mock import Mock
        fx.request=Mock(return_value=(200,b'[{"status":"ERR","result":"not committed"}]'))
        with self.assertRaisesRegex(ValueError,"without retry"):
            fx.sql("v6","test-only")
        self.assertEqual(fx.request.call_count,1)

    def test_rejected_response_and_workload_guard_cannot_request_stop(self):
        fx=object.__new__(runner.Fixture)
        fx.request=lambda *args: (503,b'{}')
        with self.assertRaisesRegex(ValueError,"expected HTTP 200"):
            fx.window("v6","zero")
        raw=json.dumps({"draining":True,**dict.fromkeys(assets.FIELDS,0),"maintenance_tasks_in_flight":1}).encode()
        fx.request=lambda *args:(200,raw)
        from unittest.mock import Mock
        fx.consumer=Mock();fx.consumer.decisions.return_value=(True,True)
        with self.assertRaisesRegex(ValueError,"admitted"):
            fx.window("v6","maintenance")

    def test_one_predicate_never_overrules_the_other(self):
        fx=object.__new__(runner.Fixture)
        fx.request=lambda *args:(200,b'{"draining":true}')
        from unittest.mock import Mock
        fx.consumer=Mock();fx.consumer.decisions.return_value=(True,False)
        with self.assertRaisesRegex(ValueError,"disagreement"):
            fx.window("v5","unknown")

    def test_contract_change_not_silently_accepted(self):
        doc={"storage":{"backend":"tikv","state":"ready","ready":True,"migration_required":False,
                        "storage_version":17,"marker":{"migration_state":"clean","minimum_compatible_fork_release":"stage"}},
             "build":{"git_sha":"rev","engine_version":"version"}, **dict.fromkeys(("catalog","usage","quota","info","error"),{})}
        fx=object.__new__(runner.Fixture)
        fx.pins={"v5":{"commit":"rev","version":"version"},"v6":{"commit":"rev","version":"version"}}
        fx.obj=lambda *args: json.loads(json.dumps(doc))
        fx.contract=None; fx.storage("v5")
        doc["storage"]["storage_version"]+=1
        with self.assertRaisesRegex(ValueError,"contract changed"):
            fx.storage("v6")

    def test_schema_and_values_checked_not_just_counts(self):
        fx=object.__new__(runner.Fixture); fx.rows={"mixrows:a":3}; fx.schema=None; fx.extra=False
        fx.event=lambda *args,**kwargs:None
        schema={"fields":{"value":"DEFINE FIELD value ON TABLE mixrows TYPE int"}}
        rows=[{"id":"mixrows:a","value":3}]
        fx.sql=lambda n,s: rows if s.startswith("SELECT") else json.loads(json.dumps(schema))
        fx.readback("v5")
        schema["fields"]["value"]="DEFINE FIELD value ON TABLE mixrows TYPE string"
        with self.assertRaisesRegex(ValueError,"definitions drift"):
            fx.readback("v6")
        rows[0]["value"]=4
        with self.assertRaisesRegex(ValueError,"row set drift"):
            fx.readback("v6")

    def test_only_sanitized_tail_in_exit_report(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"log"
            path.write_text("bearer DO_NOT_REPRODUCE: private data\nthread 'worker' panicked at src/mock.rs:12:3")
            out=runner.log_tail(path)
            self.assertTrue(out["panic_seen_in_tail"])
            self.assertIn("src/mock.rs:12:3",out["tail_signatures"])
            self.assertNotIn("DO_NOT",json.dumps(out))

    def test_refuses_full_execution_outside_github_runner(self):
        with patch.dict(os.environ,{"GITHUB_ACTIONS":"false"}),self.assertRaisesRegex(ValueError,"disposable"):
            runner.main()

    def test_ports_loopback_distinct(self):
        with patch("socket.socket") as sock:
            from unittest.mock import MagicMock
            one,two=MagicMock(),MagicMock()
            one.getsockname.return_value=("127.0.0.1",12345);two.getsockname.return_value=("127.0.0.1",12346)
            sock.side_effect=[one,two]
            self.assertEqual(runner.reserved_ports(("a","b")),{"a":12345,"b":12346})
            for s in [one,two]:
                s.bind.assert_called_once_with(("127.0.0.1",0)); s.close.assert_called_once()


if __name__=="__main__":
    unittest.main()
