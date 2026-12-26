import json
import os
import signal
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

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

    def test_pd_probe_uses_stdlib_http_client_not_its_own_function(self):
        response = Mock(status=200)
        response.read.return_value = b'{"stores":[]}'
        conn = Mock()
        conn.getresponse.return_value = response
        with patch("http.client.HTTPConnection", return_value=conn) as connect:
            self.assertEqual(runner.http(2379, "GET", "/pd/api/v1/stores", timeout=3),
                             (200, b'{"stores":[]}'))
        connect.assert_called_once_with("127.0.0.1", 2379, timeout=3)
        conn.close.assert_called_once()

    def test_startup_readiness_retries_refused_transport_then_succeeds(self):
        checker = Mock(side_effect=[ConnectionRefusedError("synthetic"), True])
        with patch("runner.time.sleep"):
            runner.future_ready(checker, 10, "synthetic PD")
        self.assertEqual(checker.call_count, 2)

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

    def schema_fixture(self, added=True):
        """Two live versions over one synthetic store; `replies` may override one of them."""
        fx=object.__new__(runner.Fixture)
        fx.rows={"mixrows:a":3}; fx.schema=None; fx.extra=False; fx.verified_phase=0
        fx.draining=set(); fx.clean_stops=set(); fx.control=None
        fx.procs={n:Mock(pid=i) for i,n in enumerate(("v5","v6"))}
        fx.report={"step":"t","events":[]}; fx.event=Mock()
        fx.table={"events":{},"fields":{"value":"DEFINE FIELD `value` ON mixrows TYPE int PERMISSIONS FULL"},
                  "indexes":{},"lives":{},"tables":{},
                  "migrations":{"generation":2,"guaranteed":[],"migrations":[]}}
        fx.stored=[{"id":"mixrows:a","value":3}]; fx.replies={}
        def sql(node,statement,*_):
            if statement.startswith("SELECT"):
                return fx.stored
            if statement.startswith("DEFINE FIELD"):
                fx.table["fields"]["synthetic_revision"]=(
                    "DEFINE FIELD synthetic_revision ON mixrows TYPE none | int PERMISSIONS FULL")
                fx.table["migrations"]["generation"]+=1
                return None
            return json.loads(json.dumps(fx.replies.get(node,fx.table)))
        fx.sql=sql
        fx.readback("v5")
        if added:
            fx.add_field("v6"); fx.readback("v6")
        return fx

    @staticmethod
    def report_progress(fx, finished, failures=0, field="synthetic_revision"):
        fx.table["migrations"]["verification"]=[{"field":field,"failures":failures,"finished":finished}]

    def test_schema_and_values_checked_not_just_counts(self):
        fx=self.schema_fixture(added=False)
        fx.table["fields"]["value"]="DEFINE FIELD `value` ON mixrows TYPE string PERMISSIONS FULL"
        with self.assertRaisesRegex(ValueError,"definitions drift"):
            fx.readback("v6")
        fx.stored[0]["value"]=4
        with self.assertRaisesRegex(ValueError,"row set drift"):
            fx.readback("v6")

    def test_background_field_verification_is_progress_not_drift(self):
        fx=self.schema_fixture()
        for finished in (False,True):
            self.report_progress(fx,finished)
            for node in ("v5","v6"):
                fx.readback(node)
        self.assertEqual(fx.event.call_args.kwargs["field_verification"],"finished")

    def test_real_drift_during_background_verification_is_caught_and_named(self):
        def change(group,name,value):
            def apply(table):
                table[group][name]=value
            return group+"."+name,apply
        cases=[
            change("fields","value","DEFINE FIELD `value` ON mixrows TYPE string PERMISSIONS FULL"),
            change("fields","value","DEFINE FIELD `value` ON mixrows TYPE int PERMISSIONS NONE"),
            change("fields","synthetic_revision","DEFINE FIELD synthetic_revision ON mixrows TYPE int PERMISSIONS FULL"),
            change("fields","surprise","DEFINE FIELD surprise ON mixrows"),
            change("indexes","surprise","DEFINE INDEX surprise ON mixrows FIELDS value"),
            change("events","surprise","DEFINE EVENT surprise ON mixrows"),
            change("lives","surprise","LIVE SELECT * FROM mixrows"),
            change("tables","surprise","DEFINE TABLE surprise AS SELECT * FROM mixrows"),
            change("migrations","generation",4),
            change("migrations","guaranteed",["value"]),
            change("migrations","migrations",[{"name":"surprise","generation":3}]),
            change("migrations","progress",{"lap":1}),
            change("migrations","undeclared",{"failures":0,"finished":True}),
        ]
        for name,apply in cases:
            with self.subTest(name):
                fx=self.schema_fixture(); self.report_progress(fx,True); apply(fx.table)
                with self.assertRaisesRegex(ValueError,"definitions drift on v6"):
                    fx.readback("v6")
                drift=fx.report["schema_drift"]
                self.assertEqual([d["definition"] for d in drift["differences"]],[name])
                self.assertEqual(drift["peer"]["node"],"v5")
                self.assertTrue(drift["peer"]["same_as_node"])
                self.assertNotIn("DEFINE",json.dumps(drift))
        fx=self.schema_fixture(); del fx.table["fields"]["value"]
        with self.assertRaisesRegex(ValueError,"definitions drift"):
            fx.readback("v5")

    def test_drift_arriving_together_with_the_intended_field_is_caught(self):
        # The old runner forgot its baseline here and accepted whatever came back.
        fx=self.schema_fixture(added=False); fx.add_field("v6")
        fx.table["indexes"]["surprise"]="DEFINE INDEX surprise ON mixrows FIELDS value"
        with self.assertRaisesRegex(ValueError,"definitions drift"):
            fx.readback("v6")

    def test_first_read_is_pinned_too(self):
        fx=self.schema_fixture(added=False); fx.schema=None
        fx.table["indexes"]["surprise"]="DEFINE INDEX surprise ON mixrows FIELDS value"
        with self.assertRaisesRegex(ValueError,"definitions drift"):
            fx.readback("v5")

    def test_progress_must_be_known_clean_and_forwards_only(self):
        fx=self.schema_fixture(added=False); self.report_progress(fx,False)
        with self.assertRaisesRegex(ValueError,"before any field"):
            fx.readback("v5")
        for values,why in ((dict(failures=1),"non-conforming"),(dict(failures=False),"non-conforming"),
                           (dict(field="value"),"unexpected field")):
            fx=self.schema_fixture(); self.report_progress(fx,True,**values)
            with self.assertRaisesRegex(ValueError,why):
                fx.readback("v6")
        for later in (False,None):
            fx=self.schema_fixture(); self.report_progress(fx,True); fx.readback("v6")
            if later is None:
                del fx.table["migrations"]["verification"]
            else:
                self.report_progress(fx,later)
            with self.assertRaisesRegex(ValueError,"backwards"):
                fx.readback("v6")

    def test_versions_must_agree_at_the_same_moment_including_progress(self):
        fx=self.schema_fixture(); self.report_progress(fx,False)
        fx.replies["v5"]=json.loads(json.dumps(fx.table)); self.report_progress(fx,True)
        with self.assertRaisesRegex(ValueError,"different schema at the same moment"):
            fx.readback("v6")
        self.assertEqual([d["definition"] for d in fx.report["schema_drift"]["differences_between_versions"]],
                         ["migrations.verification"])

    def test_unreadable_peer_is_reported_not_claimed_identical(self):
        fx=self.schema_fixture(); fx.draining.add("v5"); fx.readback("v6")
        self.assertEqual(fx.event.call_args.kwargs["other_version"],"draining")
        fx.draining.clear(); fx.clean_stops.add(("v5",fx.procs["v5"].pid)); fx.readback("v6")
        self.assertEqual(fx.event.call_args.kwargs["other_version"],"not-running")

    def test_mixed_end_state_must_match_v5_alone(self):
        fx=self.schema_fixture(); self.report_progress(fx,True)
        fx.control=json.loads(json.dumps(fx.table["migrations"])); fx.finish_verification("v5")
        fx.control["generation"]=9
        with self.assertRaisesRegex(ValueError,"differently from v5 alone"):
            fx.finish_verification("v5")

    def test_release_probe_export_reads_confirmed_hotback_before_coldback(self):
        fx = object.__new__(runner.Fixture)
        fx.rows = {"mixrows:hotback": 5}
        fx.event = Mock()
        fx.report = {"not_verified": []}
        fx.sql = Mock(return_value=[])
        fx.readback = Mock()
        fx.request = Mock(side_effect=[
            (200, b"DEFINE TABLE mixrows; CREATE mixrows:hotback SET value=5;"),
            (200, b'[{"status":"OK","result":null}]'),
        ])
        completed = Mock()
        completed.done.return_value = True
        completed.result.return_value = None
        executor = Mock()
        executor.__enter__ = Mock(return_value=Mock(submit=Mock(return_value=completed)))
        executor.__exit__ = Mock(return_value=False)
        with patch("runner.ThreadPoolExecutor", return_value=executor):
            fx.release_probes()
        self.assertEqual(fx.request.call_args_list[0].args[:3], ("v6", "GET", "/export"))
        self.assertNotIn("mixrows:coldback", fx.rows)
        self.assertEqual(fx.rows["mixrows:held"], 9)

    def test_cold_export_requires_new_confirmed_coldback_and_actual_export(self):
        fx = object.__new__(runner.Fixture)
        fx.rows = {"mixrows:hotback": 5}
        fx.event = Mock()
        fx.request = Mock(return_value=(200, b"CREATE mixrows:hotback;"))
        with self.assertRaisesRegex(ValueError, "not yet confirmed"):
            fx.export_confirmed("v5", "coldback")
        fx.request.assert_not_called()
        fx.rows["mixrows:coldback"] = 7
        with self.assertRaisesRegex(ValueError, "lacks expected contents"):
            fx.export_confirmed("v5", "coldback")
        fx.request.return_value = (200, b"CREATE mixrows:hotback; CREATE mixrows:coldback;")
        fx.export_confirmed("v5", "coldback")
        self.assertEqual(fx.event.call_args.kwargs["node"], "v5")
        self.assertEqual(fx.event.call_args.kwargs["expected_row"], "coldback")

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


class SyntheticChild:
    """Deterministic Popen stub: no OS processes, signals or database I/O."""
    def __init__(self, pid, rc=None):
        self.pid = pid
        self.returncode = rc

    def poll(self):
        return self.returncode

    def wait(self, timeout):
        return self.returncode

    def send_signal(self, sig):
        # Simulate Popen.send_signal returning normally after a process vanishes.
        self.returncode = 0


class ExitAcceptance(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.report = {"events": [], "not_verified": ["synthetic missing observation"]}
        with patch("runner.reserved_ports", return_value={}):
            self.fx = runner.Fixture(self.root, {}, {}, None, self.report)
        self.fx.ports = {"v5": 11111, "v6": 22222, "pd": 33333, "tikv": 44444}
        self.fx.procs = {name: SyntheticChild(i + 1) for i, name in enumerate(("pd", "tikv", "v5", "v6"))}
        self.fx.logs = {name: self.root / (name + ".log") for name in self.fx.procs}
        for path in self.fx.logs.values():
            path.write_text("synthetic empty log")

    def test_v6_exits_during_v5_request_even_if_response_succeeds(self):
        def response(*args):
            self.fx.procs["v6"].returncode = -signal.SIGABRT
            return 200, b"{}"
        with patch("runner.http", side_effect=response):
            with self.assertRaisesRegex(ValueError, "v6 exited"):
                self.fx.request("v5", "GET", "/health")

    def test_v6_already_exited_before_next_v5_request_no_io(self):
        self.fx.procs["v6"].returncode = 133
        with patch("runner.http", return_value=(200, b"{}")) as transport:
            with self.assertRaisesRegex(ValueError, "v6 exited"):
                self.fx.request("v5", "GET", "/health")
            transport.assert_not_called()

    def test_disappeared_before_term_not_a_clean_exit(self):
        # Last Popen.poll saw an alive process, but the stable process handle is
        # readable (has exited) before TERM. Old send_signal silently returned.
        with patch("runner.os.pidfd_open", create=True, return_value=91), \
             patch("runner.select.select", return_value=([91], [], [])), \
             patch("runner.signal.pidfd_send_signal", create=True) as send, \
             patch("runner.os.close"):
            with self.assertRaisesRegex(ValueError, "exited before TERM"):
                self.fx.stop("v6")
            send.assert_not_called()

    def stop_with(self, rc, late=False, panic=False):
        candidate = self.fx.procs["v6"]
        if panic:
            self.fx.logs["v6"].write_text("synthetic thread panicked at src/mock.rs:12:3")
        if late:
            candidate.wait = Mock(side_effect=[subprocess.TimeoutExpired("synthetic", 30), rc])
        def delivered(fd, sig):
            candidate.returncode = rc
        with patch("runner.os.pidfd_open", return_value=91), \
             patch("runner.select.select", return_value=([], [], [])), \
             patch("runner.signal.pidfd_send_signal", side_effect=delivered) as send, \
             patch("runner.os.close"):
            self.fx.stop("v6")
        send.assert_called_once_with(91, signal.SIGTERM)

    def test_expected_term_zero_exit_has_verified_receipt(self):
        self.stop_with(0)
        self.assertIn(("v6", 4), self.fx.term_requested)
        self.assertIn(("v6", 4), self.fx.clean_stops)
        self.assertEqual([x["step"] for x in self.report["events"]], ["TERM/v6", "exit/v6"])
        self.assertEqual(self.report["events"][-1]["returncode"], 0)
        self.fx.check_running()  # Companions may continue after an approved clean exit.

    def test_term_nonzero_signal_panic_or_late_not_a_clean_receipt(self):
        for rc, late, panic in ((133, False, False), (-6, False, False),
                                (-15, False, False), (0, False, True), (0, True, False)):
            with self.subTest(rc=rc, late=late, panic=panic):
                self.fx.procs["v6"] = SyntheticChild(4)
                self.fx.logs["v6"].write_text("")
                self.fx.term_requested.clear()
                self.fx.clean_stops.clear()
                with self.assertRaisesRegex(ValueError, "unclean or late exit"):
                    self.stop_with(rc, late, panic)
                self.assertIn(("v6", 4), self.fx.term_requested)
                self.assertNotIn(("v6", 4), self.fx.clean_stops)
                evidence = self.fx.failure_children()["v6"]
                self.assertEqual(evidence["returncode"], rc)
                self.assertEqual(evidence["signal"], -rc if rc < 0 else None)
                self.assertFalse(evidence["clean_stop"])
                self.assertTrue(evidence["term_requested"])

    def test_signal_delivery_disappearance_is_not_swallowed(self):
        with patch("runner.os.pidfd_open", return_value=91), \
             patch("runner.select.select", return_value=([], [], [])), \
             patch("runner.signal.pidfd_send_signal", side_effect=ProcessLookupError), \
             patch("runner.os.close"):
            with self.assertRaises(ProcessLookupError):
                self.fx.stop("v6")
        self.assertFalse(self.fx.clean_stops)
        self.assertFalse(self.fx.term_requested)

    def run_final(self, case, cleanup):
        # Run the actual top-level rc/summary classifier, with no network,
        # artifacts, child creation, sockets or OS signal calls.
        self.fx.cases = case
        self.fx.cleanup_success = cleanup
        # Do not send OS signals to the SyntheticChild PID values.
        cleanup_fallback = Mock(return_value=[])
        if not isinstance(self.fx.cleanup_failure, Mock):
            self.fx.cleanup_failure = cleanup_fallback
        self.fx.report = self.report
        def bind_report(*args):
            self.fx.report = args[-1]
            self.fx.report["not_verified"].append("synthetic missing observation")
            return self.fx
        pin = dict(commit="synthetic", version="synthetic",
                   amd64_archive_sha256="synthetic", amd64_binary_sha256="synthetic")
        env = dict(GITHUB_ACTIONS="true", RUNNER_ENVIRONMENT="github-hosted",
                   MIX_ALLOW_FIXTURE_V5_TERM="yes", DRAIN_CONSUMER_DIR=str(self.root),
                   MIX_REPORT_DIR=str(self.root / "report"), RUNNER_TEMP=str(self.root))
        with patch.dict(os.environ, env, clear=True), \
             patch("runner.Consumers", return_value=Mock(matrix=Mock(return_value=85))), \
             patch("runner.binaries", return_value=({}, {"v5": pin, "v6": pin})), \
             patch("runner.Fixture", side_effect=bind_report):
            rc = runner.main()
        return rc, json.loads((self.root / "report" / "summary.json").read_text())

    def test_final_unexpected_candidate_exit_is_failed_even_with_incomplete_coverage(self):
        # Simulate the candidate exiting after last logical data read and before
        # final classification. Merely stopping v5/PD/TiKV must not pass it.
        def after_readback():
            self.fx.procs["v6"].returncode = -signal.SIGABRT
        def cleanup():
            for n in ("v5", "pd", "tikv"):
                self.fx.procs[n].returncode = 0
        cleanup = Mock(side_effect=cleanup)
        rc, summary = self.run_final(after_readback, cleanup)
        cleanup.assert_not_called()
        self.assertEqual((rc, summary["conclusion"]), (1, "failed"))
        self.assertEqual(summary["children_at_stop"]["v6"]["returncode"], -signal.SIGABRT)
        self.assertEqual(summary["children_at_stop"]["v6"]["signal"], signal.SIGABRT)
        self.assertFalse(summary["children_at_stop"]["v6"]["term_requested"])


    def cleanup_mock(self):
        order=[]
        by_pid={p.pid:p for p in self.fx.procs.values()}
        by_pid.update({p.pid:p for p in self.fx.clients})
        def term(fd, sig):
            self.assertEqual(sig,signal.SIGTERM)
            order.append(fd)
            if not isinstance(by_pid[fd].wait,Mock):
                by_pid[fd].returncode=0
        with patch("runner.os.pidfd_open",side_effect=lambda pid:pid), \
             patch("runner.select.select",return_value=([],[],[])), \
             patch("runner.signal.pidfd_send_signal",side_effect=term), \
             patch("runner.os.close"):
            receipts=self.fx.cleanup_failure()
        return order,receipts

    def test_failure_before_fork_start_stops_tikv_then_pd(self):
        self.fx.procs={"pd":self.fx.procs["pd"],"tikv":self.fx.procs["tikv"]}
        order,receipts=self.cleanup_mock()
        self.assertEqual(order,[2,1])
        self.assertEqual([x["name"] for x in receipts],["tikv","pd"])
        self.assertTrue(all(x["returncode"]==0 and x["term_requested"] for x in receipts))

    def test_failure_cleanup_closes_owned_client_then_both_forks_before_storage(self):
        self.fx.clients=[SyntheticChild(9)]
        order,receipts=self.cleanup_mock()
        self.assertEqual(order,[9,3,4,2,1])
        self.assertEqual([x["name"] for x in receipts],
                         ["ws-helper-1","v5","v6","tikv","pd"])
        self.assertTrue(all(x["returncode"]==0 and x["term_requested"] for x in receipts))
        self.assertFalse(self.fx.clean_stops)  # a failure cleanup cannot promote the run

    def test_failure_cleanup_preserves_unexpected_exit_and_does_not_resignal_dead_child(self):
        self.fx.procs["v6"].returncode=-6
        order,receipts=self.cleanup_mock()
        self.assertEqual(order,[3,2,1])
        v6=next(x for x in receipts if x["name"]=="v6")
        self.assertEqual((v6["returncode"],v6["signal"],v6["term_requested"]),(-6,6,False))

    def test_failure_cleanup_keeps_storage_alive_if_fork_has_not_exited(self):
        self.fx.procs["v6"].wait=Mock(side_effect=[subprocess.TimeoutExpired("synthetic",30),
                                                  subprocess.TimeoutExpired("synthetic",45)])
        order,receipts=self.cleanup_mock()
        self.assertEqual(order,[3,4])
        self.assertEqual(receipts[-1],{"blocked":["tikv","pd"],"waiting_for":["v6"]})
        self.assertIsNone(self.fx.procs["tikv"].returncode)
        self.assertIsNone(self.fx.procs["pd"].returncode)
        self.assertFalse(any(x.get("kill_sent") for x in receipts))

    def test_failure_cleanup_does_not_reset_previous_term_deadline(self):
        p=self.fx.procs["v6"]
        key=("v6",p.pid)
        self.fx.term_requested.add(key)
        self.fx.term_started[key]=0
        p.wait=Mock(side_effect=[subprocess.TimeoutExpired("synthetic",0),
                                 subprocess.TimeoutExpired("synthetic",0)])
        with patch("runner.time.monotonic",return_value=50), \
             patch("runner.os.pidfd_open") as openfd, patch("runner.signal.pidfd_send_signal") as send:
            receipt=self.fx.term_and_wait("v6",p,failed_path=True)
        openfd.assert_not_called();send.assert_not_called()
        self.assertEqual([c.kwargs["timeout"] for c in p.wait.call_args_list],[0,0])
        self.assertIsNone(receipt["returncode"])

    def test_failure_summary_records_safe_origin_and_cleanup_without_hiding_first_error(self):
        def fail_here():
            self.fx.report["step"]="foundation/wait-for-pd-tikv"
            raise AttributeError("SYNTHETIC_SECRET_NOT_FOR_REPORT")
        def cleanup_after_failure():
            for p in self.fx.procs.values():
                p.returncode=0
            return [{"name":"synthetic","returncode":0}]
        self.fx.cleanup_failure=Mock(side_effect=cleanup_after_failure)
        rc,report=self.run_final(fail_here,Mock())
        self.assertEqual((rc,report["conclusion"],report["error"]),(1,"failed","AttributeError"))
        self.assertEqual(report["error_context"]["function"],"fail_here")
        self.assertEqual(report["error_context"]["step"],"foundation/wait-for-pd-tikv")
        self.assertEqual(report["error_context"]["file"],"test_runner.py")
        self.assertIsInstance(report["error_context"]["line"],int)
        self.assertNotIn("SYNTHETIC_SECRET_NOT_FOR_REPORT",json.dumps(report))
        self.assertIsNone(report["children_at_stop"]["pd"]["returncode"])
        self.assertEqual(report["children_after_cleanup"]["pd"]["returncode"],0)
        self.assertEqual(report["failure_cleanup"],[{"name":"synthetic","returncode":0}])

    def test_primary_failure_survives_snapshot_and_cleanup_exceptions(self):
        def primary():
            self.fx.report["step"]="synthetic-primary"
            raise AttributeError("SYNTHETIC_PRIMARY_SECRET")
        self.fx.failure_children=Mock(side_effect=OSError("SYNTHETIC_SNAPSHOT_SECRET"))
        self.fx.cleanup_failure=Mock(side_effect=PermissionError("SYNTHETIC_CLEANUP_SECRET"))
        rc,report=self.run_final(primary,Mock())
        self.fx.cleanup_failure.assert_called_once_with()
        self.assertEqual((rc,report["conclusion"],report["error"]),(1,"failed","AttributeError"))
        self.assertEqual(report["error_context"]["step"],"synthetic-primary")
        self.assertEqual(report["snapshot_error"]["type"],"OSError")
        self.assertEqual(report["cleanup_error"]["type"],"PermissionError")
        self.assertEqual(report["after_cleanup_snapshot_error"]["type"],"OSError")
        self.assertNotIn("SECRET",json.dumps(report))

    def prepare_receipts(self):
        # The completed generations, including the first v5 deliberately stopped
        # before its replacement. No subprocesses or signals are started.
        self.fx.started = [("pd", 1), ("tikv", 2), ("v5", 5), ("v5", 3), ("v6", 4)]
        self.fx.clean_stops = {("v5", 5), ("v6", 4)}
        self.fx.term_requested = set(self.fx.clean_stops)
        self.fx.procs["v6"].returncode = 0

    def finish_other_children(self):
        for n in ("v5", "tikv", "pd"):
            p = self.fx.procs[n]
            p.returncode = 0
            self.fx.clean_stops.add((n,p.pid))
            self.fx.term_requested.add((n,p.pid))

    def test_final_zero_exit_without_receipt_is_failed(self):
        def case():
            self.prepare_receipts()
            self.fx.clean_stops.remove(("v6", 4))
            self.fx.term_requested.remove(("v6", 4))
            self.fx.procs["v6"].returncode = None
        def cleanup():
            self.finish_other_children()
            self.fx.procs["v6"].returncode = 0
        rc, summary = self.run_final(case, cleanup)
        self.assertEqual((rc, summary["conclusion"]), (1, "failed"))
        self.assertEqual(summary["children_at_stop"]["v6"]["returncode"], 0)
        self.assertFalse(summary["children_at_stop"]["v6"]["term_requested"])
        self.assertFalse(summary["children_at_stop"]["v6"]["clean_stop"])

    def test_final_expected_stop_with_missing_observation_stays_partial(self):
        rc, summary = self.run_final(self.prepare_receipts, self.finish_other_children)
        self.assertEqual((rc, summary["conclusion"]), (2, "partial"))
        self.assertNotIn("children_at_stop", summary)

    def test_final_expected_stop_complete_coverage_is_passed(self):
        def case():
            self.prepare_receipts()
            self.fx.report["not_verified"].clear()  # classification control, no claim of real coverage
        rc, summary = self.run_final(case, self.finish_other_children)
        self.assertEqual((rc, summary["conclusion"]), (0, "passed"))
        self.assertNotIn("children_at_stop", summary)


if __name__=="__main__":
    unittest.main()
