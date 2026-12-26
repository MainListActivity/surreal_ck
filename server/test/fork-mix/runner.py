"""GitHub Linux runner: new loopback-only PD/TiKV, two production-feature fork releases."""
import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import datetime
import http.client as http_client
import json
import os
from pathlib import Path
import re
import secrets
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time
import traceback

import schema_state
from assets import ROOT, FIELDS, Consumers, binaries, check, check_build_receipt, digest, json_unique

HERE = Path(__file__).resolve().parent
NS = {"surreal-ns": "mix", "surreal-db": "data"}
DRAIN = "/_internal/drain"
MODE = "/_internal/catalog-mode"
LIMIT = 1024 * 1024


def utc():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")


def http(port, method, path, headers=None, body=None, timeout=15):
    conn = http_client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        res = conn.getresponse()
        data = res.read(LIMIT + 1)
        check(len(data) <= LIMIT, "fixture response exceeded cap")
        return res.status, data
    finally:
        conn.close()


def expect(status, expected, label):
    check(status == expected, f"{label}: expected HTTP {expected}, got {status}")


def future_ready(checker, timeout, label):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            if checker():
                return
        except (ConnectionError, TimeoutError, http_client.RemoteDisconnected):
            pass
        time.sleep(.35)
    raise ValueError("deadline waiting for " + label)


class Live:
    def __init__(self, fx, node):
        self.fx = fx
        self.process = subprocess.Popen(["node", str(HERE / "live.mjs"), str(fx.ports[node])],
            env={**fx.env(), "MIX_FIXTURE_PASSWORD": fx.password}, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
        fx.clients.append(self.process)
        self.line({"ready": True})

    def take(self):
        self.fx.check_running()
        check(bool(select.select([self.process.stdout], [], [], 16)[0]), "WS helper reply timeout")
        result = json_unique(self.process.stdout.readline(16384))
        self.fx.check_running()
        return result

    def line(self, wanted):
        check(self.take() == wanted, "unexpected WS helper reply")

    def labels(self):
        self.process.stdin.write(b"read-maint\n")
        return self.take()["labels"]

    def data(self):
        self.process.stdin.write(b"read-data\n")
        return self.take()

    def observe(self, name):
        self.process.stdin.write((name + "\n").encode())
        self.line({"observed": name})

    def close(self):
        self.process.stdin.write(b"close\n")
        self.line({"closed": True})
        self.process.stdin.close()
        check(self.process.wait(5) == 0, "WS client did not close cleanly")


def log_tail(path):
    try:
        with path.open("rb") as f:
            f.seek(max(0, f.seek(0, 2) - 32768))
            text = f.read().decode("utf8", "replace")
    except (OSError, AttributeError):
        return {"panic_seen_in_tail": None, "tail_signatures": [], "log_unavailable": True}
    panic = bool(re.search(r"panicked at|fatal runtime error|SIGABRT|core dumped", text, re.I))
    # Do not upload raw arguments, headers, SQL, row contents or environment.
    signatures = [m.group(0)[:240] for m in re.finditer(
        r"[a-zA-Z_0-9./-]+\.rs:\d+(?::\d+)?|panicked at|fatal runtime error|SIGABRT|core dumped",
        text, re.I)]
    return {"panic_seen_in_tail": panic, "tail_signatures": signatures[-20:]}


def reserved_ports(keys):
    sockets = [socket.socket() for _ in keys]
    try:
        for s in sockets:
            s.bind(("127.0.0.1", 0))
        return dict(zip(keys, [s.getsockname()[1] for s in sockets]))
    finally:
        for s in sockets:
            s.close()


class Fixture:
    def __init__(self, path, bins, pins, consumer, report):
        self.root, self.bins, self.pins = path, bins, pins
        self.consumer, self.report = consumer, report
        self.ports = reserved_ports(("pd", "peer", "tikv", "metrics", "v5", "v6"))
        self.procs, self.logs, self.rows = {}, {}, {}
        self.clients = []
        self.started = []
        self.term_requested = set()
        self.term_started = {}
        self.clean_stops = set()
        self.password = secrets.token_urlsafe(28)
        self.headers = {"Authorization": "Basic " + base64.b64encode(("root:" + self.password).encode()).decode(),
                        "Accept": "application/json"}
        self.contract = self.schema = self.cluster_id = None
        self.extra = False
        self.verified_phase = 0
        self.control = None
        self.draining = set()
        self.active = None

    def event(self, tag, **values):
        self.report["step"] = tag
        self.report["events"].append(dict(utc=utc(), step=tag, **values))
        print(utc(), tag, flush=True)

    def env(self):
        # No hosted credentials/endpoints or previous fork settings inherited by the children.
        return {"PATH": os.environ["PATH"], "HOME": str(self.root), "TMPDIR": str(self.root),
                "TZ": "UTC", "NO_PROXY": "*", "SURREAL_TIKV_SOLE_CATALOG_WRITER": "false",
                "SURREAL_QUOTA_WRITE_FENCE_DRAIN": "true", "SURREAL_ASYNC_EVENT_PROCESSING_INTERVAL": "1s"}

    def start_child(self, name, args, more=None):
        self.check_running()
        check(name not in self.procs or (name, self.procs[name].pid) in self.clean_stops,
              "cannot replace a child without its verified exit receipt: " + name)
        logfile = self.root / (name + "-" + str(time.time_ns()) + ".log")
        self.logs[name] = logfile
        with logfile.open("xb") as log:
            self.procs[name] = subprocess.Popen([str(s) for s in args], cwd=self.root,
                env={**self.env(), **(more or {})}, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        self.started.append((name, self.procs[name].pid))
        self.event("start/" + name, pid=self.procs[name].pid)
        self.check_running()

    def alive(self, name):
        rc = self.procs[name].poll()
        check(rc is None, f"{name} exited ({rc}) before requested termination")

    def check_running(self):
        # A successful reply from one node is not evidence its peer is still alive.
        for name, p in self.procs.items():
            if (name, p.pid) not in self.clean_stops:
                self.alive(name)

    def assert_clean_shutdown(self):
        # A successful data path alone cannot promote the run. Require one
        # independently verified stop per child generation, including cold v5.
        expected = Counter({"pd": 1, "tikv": 1, "v5": 2, "v6": 1})
        check(Counter(name for name, pid in self.started) == expected,
              "missing or extra fixture process generation")
        check(len(set(self.started)) == len(self.started) and
              set(self.started) == self.clean_stops == self.term_requested,
              "missing or mismatched expected TERM/clean exit receipts")
        check(set(self.procs) == set(expected) and
              all((name, p.pid) in self.clean_stops and p.poll() == 0
                  for name, p in self.procs.items()), "unexpected final process exit")

    def failure_children(self):
        result = {}
        for name, p in self.procs.items():
            rc = p.poll()
            key = (name, p.pid)
            result[name] = dict(pid=p.pid, returncode=rc,
                                signal=(-rc if rc is not None and rc < 0 else None),
                                term_requested=key in self.term_requested,
                                clean_stop=key in self.clean_stops, **log_tail(self.logs[name]))
        return result

    def foundation(self):
        p = self.ports
        text = (ROOT / "scripts/ci/tikv-drain-fixture.sh").read_text()
        for k in ("pd", "tikv"):
            matches = re.findall(r'cat > "\$root/' + k + r'''\.toml" <<'TOML'\n(.*?)\nTOML$''', text, re.M | re.S)
            check(len(matches)==1, "cannot identify pinned CI " + k + " fixture config")
            (self.root / (k + ".toml")).write_text(matches[0] + "\n")
        addr = lambda k: f"127.0.0.1:{p[k]}"
        peer, client = "http://" + addr("peer"), "http://" + addr("pd")
        self.start_child("pd", [self.bins["PD_BINARY"], "--name=pd1", "--data-dir=pd",
            "--config=pd.toml", "--client-urls="+client, "--advertise-client-urls="+client,
            "--peer-urls="+peer, "--advertise-peer-urls="+peer, "--initial-cluster=pd1="+peer])
        self.start_child("tikv", [self.bins["TIKV_BINARY"], "--config=tikv.toml", "--data-dir=tikv",
            "--pd-endpoints="+addr("pd"), "--addr="+addr("tikv"), "--advertise-addr="+addr("tikv"),
            "--status-addr="+addr("metrics")])
        self.report["step"] = "foundation/wait-for-pd-tikv"
        def ready():
            self.alive("pd"); self.alive("tikv")
            s, raw = http(p["pd"], "GET", "/pd/api/v1/stores", timeout=3)
            if s != 200:
                return False
            stores = json_unique(raw)
            if len(stores.get("stores", [])) != 1 or stores["stores"][0]["store"].get("state_name") != "Up":
                return False
            s, raw = http(p["pd"], "GET", "/pd/api/v1/regions", timeout=3)
            regions = json_unique(raw).get("regions", []) if s == 200 else []
            return regions and all(r.get("leader", {}).get("id") for r in regions)
        future_ready(ready, 150, "single PD/TiKV store and region leader")
        self.same_cluster()
        self.event("foundation/ready", cluster_id=str(self.cluster_id))

    def same_cluster(self):
        self.check_running()
        self.alive("pd"); self.alive("tikv")
        s, raw = http(self.ports["pd"], "GET", "/pd/api/v1/cluster")
        self.check_running()
        expect(s, 200, "PD cluster ID")
        new = json_unique(raw).get("id")
        if isinstance(new, str) and re.fullmatch("[1-9][0-9]{0,19}", new):
            new = int(new)
        check(type(new) is int and new > 0 and self.cluster_id in (None, new), "cluster identity changed")
        self.cluster_id = new

    def request(self, node, method, path, body=None, extra=None, timeout=15):
        self.report["step"] = "request/" + node + "/" + method + path
        self.check_running()
        self.alive(node)
        try:
            return http(self.ports[node], method, path, {**self.headers, **(extra or {})}, body, timeout)
        finally:
            self.check_running()

    def obj(self, node, method, path, body=None, timeout=15):
        s, raw = self.request(node, method, path, json.dumps(body).encode() if body is not None else None,
                              {"Content-Type": "application/json"}, timeout)
        expect(s, 200, f"{node} {method} {path}")
        data = json_unique(raw)
        check(type(data) is dict, "expected JSON object")
        return data

    def start_db(self, node):
        self.same_cluster()
        self.draining.discard(node)  # a new process starts out admitting
        self.start_child(node, [self.bins[node], "start", "--no-banner", "--log", "warn",
            "--bind", "127.0.0.1:"+str(self.ports[node]), "--allow-all",
            "tikv://127.0.0.1:"+str(self.ports["pd"])], {"SURREAL_USER":"root", "SURREAL_PASS":self.password})
        future_ready(lambda: self.request(node, "GET", "/ready", timeout=4)[0] == 200, 100, node + " ready")
        expect(self.request(node,"GET","/health")[0], 200, node + " health")
        self.storage(node)
        mode = self.obj(node,"POST",MODE,{"sole":False,"wait_ms":15000},20)
        check(mode["effective"] is False and mode["drained"] is True, "multi-writer not effective")
        self.event("ready/" + node, cluster_id=str(self.cluster_id), contract=self.contract,
                   commit=self.pins[node]["commit"], mode="multiple")

    def storage(self, node):
        cap = self.obj(node, "GET", "/capabilities"); pin = self.pins[node]
        st = cap["storage"]
        check(st["backend"] == "tikv" and st["state"] == "ready" and st["ready"] is True
              and st["migration_required"] is False and type(st["storage_version"]) is int
              and st["marker"]["migration_state"] == "clean"
              and st["marker"]["minimum_compatible_fork_release"], "missing/unclean storage marker")
        check(cap["build"]["git_sha"] == pin["commit"] and cap["build"]["engine_version"] == pin["version"],
              "runtime capability build differs from verified release")
        contract = {**{k:cap[k] for k in ("storage", "catalog", "usage", "quota", "info", "error")}}
        check(self.contract is None or self.contract == contract, "persisted format or feature contract changed")
        self.contract = contract

    def sql(self, node, body, bootstrap=False, timeout=15):
        s, raw = self.request(node, "POST","/sql", body.encode(), {"Content-Type":"text/plain",
                              **({} if bootstrap else NS)}, timeout)
        expect(s,200,"SQL")
        arr = json_unique(raw)
        check(isinstance(arr,list) and bool(arr) and all(v.get("status")=="OK" for v in arr),
              "SurrealQL statement did not return OK; stage stopped without retry")
        return arr[-1]["result"]

    def put(self, node, key, n):
        self.sql(node, f"BEGIN; CREATE mixrows:{key} SET value={n}; COMMIT;")
        self.rows["mixrows:"+key] = n

    def info(self, node, table="mixrows"):
        return self.sql(node,f"INFO FOR TABLE {table};")

    def readback(self, node):
        got = self.sql(node,"SELECT id,value FROM mixrows ORDER BY id;")
        self.verify_data(node,got,self.info(node),self.peer_of(node))

    def peer_of(self, node):
        """The other version, or why it cannot be read at this moment."""
        peer = {"v5":"v6","v6":"v5"}[node]
        p = self.procs.get(peer)
        if p is None or (peer,p.pid) in self.clean_stops:
            return peer, "not-running"
        return peer, "draining" if peer in self.draining else None

    def record_drift(self, node, got, peer, blocked):
        # Read the other version now, while the difference is still there. Names and digests only.
        drift={"node":node,"differences":schema_state.differences(self.schema,got)}
        if blocked:
            drift["peer"]={"node":peer,"not_read":blocked}
        else:
            step=self.report["step"]
            try:
                other,_=schema_state.split(self.info(peer))
                drift["peer"]={"node":peer,
                    "differences_from_expected":schema_state.differences(self.schema,other),
                    "same_as_node":schema_state.canonical(other)==schema_state.canonical(got)}
            except Exception as exc:
                drift["peer"]={"node":peer,"not_read":type(exc).__name__}
            self.report["step"]=step
        self.report["schema_drift"]=drift

    def same_on_both(self, node, peer):
        # Compare the complete replies, progress included. The background job may commit between
        # two reads, so only a pair bracketed by two identical reads of `node` counts.
        for _ in range(5):
            before,other,after=self.info(node),self.info(peer),self.info(node)
            if schema_state.canonical(before)!=schema_state.canonical(after):
                continue
            if schema_state.canonical(before)!=schema_state.canonical(other):
                self.report["schema_drift"]={"node":node,"peer":peer,
                    "differences_between_versions":schema_state.differences(before,other)}
                raise ValueError(f"{node} and {peer} report different schema at the same moment")
            return
        raise ValueError("no stable moment to compare schema on both versions")

    def verify_data(self,node,got,schema,peer=("", "not-read-here")):
        want = [{"id":k,"value":v} for k,v in sorted(self.rows.items())]
        check(got == want, f"ordered row set drift on {node}")
        definitions,progress = schema_state.split(schema)
        if self.schema is None:
            self.schema = schema_state.baseline(definitions,"mixrows")
        if schema_state.canonical(definitions) != schema_state.canonical(self.schema):
            self.record_drift(node,definitions,*peer)
            raise ValueError(f"schema definitions drift on {node}")
        self.verified_phase = schema_state.phase(progress,self.extra,self.verified_phase)
        if peer[1] is None:
            self.same_on_both(node,peer[0])
        self.event("readback/"+node, rows=len(got),
                   rows_sha256=digest(json.dumps(got,sort_keys=True).encode()),
                   schema_sha256=schema_state.sha(definitions), full_reply_sha256=schema_state.sha(schema),
                   field_verification=schema_state.PHASES[self.verified_phase],
                   other_version="identical" if peer[1] is None else peer[1])

    def add_field(self, node):
        self.sql(node,"DEFINE FIELD synthetic_revision ON TABLE mixrows TYPE option<int>;")
        # Expect precisely this change. Do not adopt whatever the next read happens to return.
        self.schema=schema_state.with_new_field(self.schema,"mixrows"); self.extra=True

    def v5_only_control(self):
        """Same DEFINE FIELD over an existing row, before any v6 process exists in this cluster."""
        check("v6" not in self.procs,"control needs v5 alone")
        self.sql("v5","DEFINE TABLE mixcontrol SCHEMAFULL; DEFINE FIELD value ON TABLE mixcontrol TYPE int; "
                 "CREATE mixcontrol:seed SET value=1;")
        first=self.info("v5","mixcontrol"); definitions,progress=schema_state.split(first)
        want=schema_state.baseline(definitions,"mixcontrol")
        check(schema_state.differences(want,definitions)==[],"unexpected v5 control baseline")
        reached=schema_state.phase(progress,False,0)
        self.sql("v5","DEFINE FIELD synthetic_revision ON TABLE mixcontrol TYPE option<int>;")
        want=schema_state.with_new_field(want,"mixcontrol")
        began=time.monotonic(); seen=[]; last=None
        def finished():
            nonlocal reached,last
            last=self.info("v5","mixcontrol"); now,progress=schema_state.split(last)
            check(schema_state.differences(want,now)==[],"v5 control definitions drift")
            reached=schema_state.phase(progress,True,reached)
            state=schema_state.PHASES[reached]
            if not seen or seen[-1]["state"]!=state:
                seen.append({"s":round(time.monotonic()-began,3),"state":state,
                             "schema_sha256":schema_state.sha(now),"full_reply_sha256":schema_state.sha(last)})
            return reached==2
        future_ready(finished,60,"v5-only field verification")
        self.control=last["migrations"]
        self.event("control/v5-only-field-verification",transitions=seen,v6_started=False)

    def finish_verification(self, node):
        def finished():
            definitions,progress=schema_state.split(self.info(node))
            check(schema_state.differences(self.schema,definitions)==[],"schema definitions drift on "+node)
            self.verified_phase=schema_state.phase(progress,self.extra,self.verified_phase)
            return self.verified_phase==2
        future_ready(finished,60,"mixed-version field verification")
        check(schema_state.canonical(self.info(node)["migrations"])==schema_state.canonical(self.control),
              "mixed versions ended field verification differently from v5 alone")
        self.event("field-verification/same-end-state-as-v5-alone",node=node)

    def route(self,node):
        expect(self.request(node,"GET","/ready")[0],200,"route readiness")
        self.active = node
        self.event("fixture-client-target/"+node)

    def drain(self,node,on):
        check(self.obj(node, "POST" if on else "DELETE", DRAIN).get("draining") is on, "drain transition failed")
        (self.draining.add if on else self.draining.discard)(node)

    def window(self,node,kind,seconds=8.1,timeout=40):
        start = time.monotonic(); first = prev = None; samples=[]
        while time.monotonic()-start < timeout:
            status,raw=self.request(node,"GET",DRAIN)
            expect(status,200,"drain sample")
            obs=json_unique(raw)
            check(obs.get("draining") is True,"draining unintentionally disabled")
            a,b=self.consumer.decisions(raw)
            check(a==b, "consumer disagreement")
            if kind == "unknown":
                check(all(k not in obs for k in FIELDS[2:]) and not a,"v5 missing-state auto-stop allowed")
                match=obs.get("websockets")==0 and obs.get("pending_live")==0
            elif kind in ("busy", "maintenance"):
                key = "write_transactions_open" if kind == "busy" else "maintenance_tasks_in_flight"
                match=type(obs.get(key)) is int and obs[key]>0
                check(not a or not match,"busy transaction admitted")
            else:
                match=a and b
            t=time.monotonic()
            if match and (prev is None or t-prev <= 2):
                if first is None:
                    first=t
                samples.append({"s":round(t-start,3), **{k:obs.get(k) for k in FIELDS}})
                if t-first>=seconds:
                    self.event("drain/"+node+"/"+kind,pid=self.procs[node].pid,seconds=round(t-first,3),
                        samples=samples, simulated_stop_decisions=int(kind=="zero"))
                    return
            else:
                first=None; samples=[]
                if kind in ("busy","maintenance") and a:
                    return False  # real transition too short, not proof of a sustained hold
            prev=t
            time.sleep(.45)
        if kind in ("busy","maintenance"):
            return False
        raise ValueError("no complete continuous observation: "+node+"/"+kind)

    def term_and_wait(self, name, p, *, failed_path=False):
        key=(name,p.pid)
        label="failure-cleanup/" if failed_path else ""
        began=time.monotonic()
        started=self.term_started.get(key,began)
        rc=p.poll()
        late=time.monotonic()-started>=30
        if rc is None:
            if key not in self.term_requested:
                # Bind the signal only to the owned child. A vanished process
                # is not an accepted or clean stop; never fall back to raw PID.
                fd=os.pidfd_open(p.pid)
                try:
                    check(p.poll() is None and not select.select([fd],[],[],0)[0],
                          name + " exited before TERM")
                    signal.pidfd_send_signal(fd,signal.SIGTERM)
                    self.term_requested.add(key)
                    self.term_started[key]=started
                    self.event(label+"TERM/"+name,pid=p.pid)
                finally:
                    os.close(fd)
            # Never send KILL to make a failing acceptance look successful.
            try:
                rc=p.wait(timeout=max(0,30-(time.monotonic()-started)))
            except subprocess.TimeoutExpired:
                late=True
                try:
                    rc=p.wait(timeout=max(0,45-(time.monotonic()-started)))
                except subprocess.TimeoutExpired:
                    rc=None
        else:
            check(failed_path, name + " exited before TERM")
        late=late or time.monotonic()-started>30
        tail=log_tail(self.logs.get(name))
        receipt=dict(pid=p.pid, returncode=rc, signal=(-rc if rc is not None and rc<0 else None),
                     elapsed_s=round(time.monotonic()-started,3), kill_sent=False,
                     term_requested=key in self.term_requested, late=late, **tail)
        self.event(label+"exit/"+name,**receipt)
        return receipt

    def stop(self,name):
        self.check_running()
        p=self.procs[name]; self.alive(name)
        receipt=self.term_and_wait(name,p)
        check(not receipt["late"] and receipt["returncode"]==0
              and receipt["term_requested"] and receipt["panic_seen_in_tail"] is False,
              "unclean or late exit: "+name)
        self.clean_stops.add((name,p.pid))
        self.check_running()

    def cleanup_failure(self):
        # Preserve the primary failure, even if an additional cleanup fails.
        # On a disposable fixture, close our helper clients, then finish both
        # database children, and only then remove their storage backend.
        receipts=[]
        def clean(name,p):
            try:
                receipt=self.term_and_wait(name,p,failed_path=True)
            except Exception as exc:
                rc=p.poll()
                receipt=dict(pid=p.pid,returncode=rc,
                             signal=(-rc if rc is not None and rc<0 else None),
                             term_requested=(name,p.pid) in self.term_requested,
                             cleanup_error=type(exc).__name__,kill_sent=False,
                             **log_tail(self.logs.get(name)))
                self.event("failure-cleanup/error/"+name,**receipt)
            receipts.append(dict(name=name,**receipt))

        for i,p in enumerate(self.clients):
            clean("ws-helper-"+str(i+1),p)
        for name in ("v5","v6"):
            if name in self.procs:
                clean(name,self.procs[name])
        def running(names):
            return [name for name in names if name in self.procs and self.procs[name].poll() is None]
        # A stuck fork still needs TiKV/PD to finish its shutdown. If TERM
        # times out or is refused, explicitly record the barrier and preserve
        # the storage processes rather than tearing them out from under it.
        blocking=running(("v5","v6"))
        if blocking:
            receipts.append({"blocked":["tikv","pd"],"waiting_for":blocking})
            return receipts
        if "tikv" in self.procs:
            clean("tikv",self.procs["tikv"])
        if running(("tikv",)):
            receipts.append({"blocked":["pd"],"waiting_for":["tikv"]})
            return receipts
        if "pd" in self.procs:
            clean("pd",self.procs["pd"])
        return receipts

    def cases(self):
        self.foundation()
        self.start_db("v5"); self.route("v5")
        self.sql("v5","DEFINE NAMESPACE mix; USE NS mix; DEFINE DATABASE data;",bootstrap=True)
        self.sql("v5","DEFINE TABLE mixrows SCHEMAFULL; DEFINE FIELD value ON TABLE mixrows TYPE int; DEFINE TABLE mixsignal;")
        self.v5_only_control()
        self.put(self.active,"seed",1); self.readback(self.active)
        baseline = Live(self,"v5"); baseline.observe("before")
        self.start_db("v6")
        for node in ("v5","v6"):
            check(self.obj(node,"GET",MODE)["effective"] is False,"overlapping sole writer")
            self.readback(node)
        self.put("v6","six",2); self.put("v5","five",3)
        for node in ("v5","v6"):
            self.readback(node)
        self.route("v6"); self.drain("v5",True)
        for url in ("/health","/ready"):
            expect(self.request("v5","GET",url)[0],503,"v5 draining probe")
        expect(self.request("v5","POST","/sql",b"RETURN 1;",{"Content-Type":"text/plain"})[0],503,
               "v5 must refuse new queries")
        baseline.observe("after"); baseline.close()
        check(self.sql("v6","SELECT VALUE label FROM mixsignal ORDER BY label;")==["after","before"],
              "already-admitted v5 operation not visible through v6")
        self.window("v5","unknown")
        self.put(self.active,"during",4)
        self.add_field("v6"); self.readback("v6")
        self.drain("v5",False); self.route("v5"); self.drain("v6",True)
        self.storage("v5"); self.readback("v5")
        hot=Live(self,"v5"); hot.observe("hot"); hot.close()
        self.put("v5","hotback",5); self.readback("v5")
        self.drain("v6",False); self.readback("v6")
        self.release_probes()
        self.route("v6"); self.drain("v5",True); self.window("v5","unknown")
        first_pid=self.procs["v5"].pid
        # Explicitly authorized ONLY for fixture termination; never interpret missing fields as safe.
        check(os.environ.get("MIX_ALLOW_FIXTURE_V5_TERM")=="yes",
              "operator did not authorize manual TERM of the owned synthetic v5")
        check(baseline.process.returncode==0 and hot.process.returncode==0,"owned WS client still active")
        self.event("preauthorized-fixture-TERM/v5",old_fields="unknown",automatic_stop=False,
                   note="isolated fixture permission only, not a live operator/production checklist")
        self.stop("v5")
        self.put("v6","afterstop",6); self.readback("v6")
        admitted=self.maintenance_then_cold_v5()
        check(self.procs["v5"].pid!=first_pid,"new v5 process not proven")
        self.readback("v5")
        self.route("v5"); self.put(self.active,"coldback",7); self.readback("v5")
        self.export_confirmed("v5", "coldback")
        # The old v6 session remains admitted while the node is draining.
        self.finish_verification("v5")
        snapshot=admitted.data(); self.verify_data("v6/retained-WS",snapshot["rows"],snapshot["schema"])
        check(schema_state.canonical(snapshot["schema"])==schema_state.canonical(self.info("v5")),
              "retained v6 session and v5 report different schema")
        admitted.close()
        self.window("v6","zero")
        self.stop("v6")
        def adopted():
            labels=self.sql("v5","SELECT VALUE label FROM mixdone ORDER BY label;")
            check(labels in (["held"],["held","next"]), "unexpected or duplicated async side effect")
            return labels==["held","next"]
        future_ready(adopted,150,"v5 single remaining process observes both async effects")
        self.event("maintenance/after-v6-exit",observed_effects=2,peer="v5",
                   note="queued before v5 started; read back on v5 after v6 exit; worker ID not on row")
        self.same_cluster(); self.readback("v5"); self.storage("v5")
        sole=self.obj("v5","POST",MODE,{"sole":True,"wait_ms":120000},125)
        check(sole["effective"] is True and self.obj("v5","GET",MODE)["effective"] is True,
              "single-writer was not restored")
        self.put(self.active,"final",8); self.readback("v5")
        check(self.sql("v5","SELECT VALUE label FROM mixdone ORDER BY label;")==["held","next"],
              "async writes duplicated after final cutback")
        self.check_running()
        self.event("mixed-version-roundtrip-passed",restored="v5",cluster_id=str(self.cluster_id))

    def maintenance_then_cold_v5(self):
        # v5 is stopped. Two ordinary async events on this release, no fixture-only endpoint.
        self.sql("v6", "DEFINE TABLE mixsource; DEFINE TABLE mixdone; "
                 "DEFINE EVENT onitem ON TABLE mixsource ASYNC WHEN $event='CREATE' THEN { "
                 "IF $after.label='held' { SLEEP 18s; }; CREATE mixdone SET label=$after.label; };")
        existing = Live(self,"v6")
        self.sql("v6","CREATE mixsource:held SET label='held';")
        deadline = time.monotonic()+20
        observed = False
        while time.monotonic()<deadline:
            if existing.labels():
                break
            if self.obj("v6","GET",DRAIN).get("maintenance_tasks_in_flight",0)>0:
                # Ignore very short, unrelated heartbeat passes. A single observed start is not proof.
                time.sleep(.65)
                if self.obj("v6","GET",DRAIN).get("maintenance_tasks_in_flight",0)>0:
                    observed = True
                    break
            time.sleep(.15)
        if observed:
            self.drain("v6",True)
            held=self.window("v6","maintenance",seconds=10,timeout=14)
            if held is False:
                self.report["not_verified"].append("release/maintenance: 10s sustained busy pass not observed")
        else:
            self.report["not_verified"].append("release/maintenance: already-started pass not sampled")
        # If the initial claim was not observed, finish the first event through normal admission
        # before draining: do not claim a start during drain, or run the real peer prematurely.
        if observed and held is False and existing.labels()!=["held"]:
            self.drain("v6",False)
        future_ready(lambda:existing.labels()==["held"],35,"first synthetic async event exactly once")
        self.drain("v6",True)
        existing.process.stdin.write(b"queue-next\n"); existing.line({"queued":"next"})
        start=time.monotonic()
        while time.monotonic()-start < 10.2:
            check(existing.labels()==["held"],"draining sole process consumed newly queued work")
            time.sleep(.4)
        self.event("maintenance/next-still-unclaimed",seconds=round(time.monotonic()-start,3))
        self.start_db("v5")
        # Events are queued per node. v5 need not adopt work belonging to a still-live
        # peer immediately: keep v6 draining, then verify adoption after its real TERM.
        return existing

    def export_confirmed(self, node, row):
        # Ordinary small export to EOF; never assert a row not yet committed.
        check("mixrows:" + row in self.rows, "export target not yet confirmed")
        code, export=self.request(node,"GET","/export",extra={**NS,"Accept":"application/octet-stream"})
        expect(code,200,"release export")
        check(b"mixrows" in export and row.encode() in export, "fixture export lacks expected contents")
        self.event("release-export/EOF",node=node,expected_row=row,bytes=len(export),sha256=digest(export))

    def release_probes(self):
        self.export_confirmed("v6", "hotback")
        # Bound the hold to one finite SQL request in this fresh local database. Normal SLEEP is
        # already used by upstream's transaction tests; never stall a TiKV node or a peer.
        statement="BEGIN; CREATE mixrows:held SET value=9; SLEEP 18s; COMMIT;"
        with ThreadPoolExecutor(max_workers=1) as pool:
            claim=pool.submit(self.sql,"v6",statement,False,28)
            limit=time.monotonic()+5; seen=False
            while time.monotonic()<limit and not claim.done():
                snap=self.obj("v6","GET",DRAIN)
                if type(snap.get("write_transactions_open")) is int and snap["write_transactions_open"]>0:
                    seen=True; break
                time.sleep(.15)
            if seen:
                self.drain("v6",True)
                held=self.window("v6","busy",seconds=10,timeout=14)
                if held is False:
                    self.report["not_verified"].append("release/open-write: sustained 10s not observed")
                self.window("v6","zero",seconds=8.1,timeout=40)
                self.drain("v6",False)
            else:
                self.report["not_verified"].append("release/open-write: no live hold observed")
            claim.result(timeout=30)  # any real server/SQL error fails, not 'unverified'
        self.rows["mixrows:held"]=9
        for node in ("v6","v5"):
            self.readback(node)
        # Explicit cancellation may make the server mark statements ERR; check the real
        # cancellation result plus an independent negative read, never count arbitrary ERR as OK.
        sql="BEGIN; CREATE mixrows:canceled SET value=10; CANCEL;"
        s,raw=self.request("v6","POST","/sql",sql.encode(),{**NS,"Content-Type":"text/plain"})
        expect(s,200,"explicit cancel")
        res=json_unique(raw)
        check(isinstance(res,list) and bool(res) and
              all(x.get("status")=="OK" or (x.get("status")=="ERR" and
                  "cancel" in str(x.get("result","")).lower()) for x in res),"unexpected cancellation result")
        check(self.sql("v5","SELECT * FROM mixrows:canceled;")==[], "explicit cancel persisted data")
        # No release endpoint can pin the last HTTP frame, the actual COMMIT poll, or a
        # maintenance lease. Do not fake these with client backpressure, delays or a test route.
        self.report["not_verified"].extend([
            "release/slow-response-body: last server body frame and drop not held",
            "release/committing: real commit not deterministically held",
            "release/maintenance: other maintenance kinds and executing node identity not independently attested",
        ])

    def cleanup_success(self):
        # No process group, system service or foreign PID is ever targeted.
        for name in ("v5","tikv","pd"):
            self.stop(name)


def error_location(exc, step):
    # File basename, function and line number only. No source lines, locals,
    # command arguments, data or full filesystem paths.
    frame=traceback.extract_tb(exc.__traceback__)[-1]
    return {"step":step, "file":Path(frame.filename).name,
            "function":frame.name, "line":frame.lineno, "type":type(exc).__name__}


def main():
    # An explicit runner-only boundary: no alternate DB endpoint, no production credentials.
    check(os.environ.get("GITHUB_ACTIONS")=="true" and
          os.environ.get("RUNNER_ENVIRONMENT")=="github-hosted" and sys.platform=="linux",
          "full acceptance must run on a disposable GitHub Linux runner")
    output=Path(os.environ["MIX_REPORT_DIR"]).resolve()
    output.mkdir(mode=0o700,parents=True,exist_ok=False)
    state=Path(tempfile.mkdtemp(prefix="fork-mix-",dir=os.environ["RUNNER_TEMP"]))
    report={"start_utc":utc(),"events":[],"not_verified":[],"conclusion":"failed","step":"preflight"}
    fixture=None; rc=1
    try:
        check(os.environ.get("MIX_ALLOW_FIXTURE_V5_TERM")=="yes","explicit isolated v5 termination approval required")
        check(hasattr(os,"pidfd_open") and hasattr(signal,"pidfd_send_signal"),
              "Linux runner needs pidfd support for reliable TERM receipts")
        consumer=Consumers(os.environ["DRAIN_CONSUMER_DIR"])
        report["offline_checker_cases"]=consumer.matrix()
        report["step"]="artifact-verification"
        paths,pins=binaries(state)
        report["pins"]={n:{k:pins[n][k] for k in ("commit","version","amd64_archive_sha256","amd64_binary_sha256")} for n in ("v5","v6")}
        if "V6_BUILD_RECEIPT" in os.environ or "V6_BUILD_RECEIPT_SHA256" in os.environ:
            report["v6_build_features"]=check_build_receipt(Path(os.environ["V6_BUILD_RECEIPT"]),
                os.environ["V6_BUILD_RECEIPT_SHA256"],pins["v6"])
        else:
            report["not_verified"].append("v6 independent build-feature attestation absent; binary digests are pinned")
        report["step"]="create-fixture"
        fixture=Fixture(state,paths,pins,consumer,report)
        fixture.cases()
        fixture.check_running()
        report["step"]="cleanup-success"
        fixture.cleanup_success()
        report["step"]="classify"
        fixture.assert_clean_shutdown()
        report["conclusion"]="partial" if report["not_verified"] else "passed"
        rc=2 if report["not_verified"] else 0
    except (Exception, KeyboardInterrupt) as exc:
        # Snapshot the original site BEFORE cleanup can produce another error.
        # Do not forward arbitrary exception strings from HTTP or third-party code.
        location=error_location(exc,report["step"])
        report["error_context"]=location
        report["error"]=str(exc)[:450].split("?")[0] if (
            type(exc) is ValueError and location["file"] in ("runner.py","assets.py")
        ) else type(exc).__name__
        print("FAIL:",report["error"],location,file=sys.stderr)
        if fixture:
            try:
                report["children_at_stop"]=fixture.failure_children()
            except Exception as snapshot_error:
                report["snapshot_error"]=error_location(snapshot_error,report["step"])
            try:
                report["failure_cleanup"]=fixture.cleanup_failure()
            except Exception as cleanup_error:
                report["cleanup_error"]=error_location(cleanup_error,report["step"])
            finally:
                try:
                    report["children_after_cleanup"]=fixture.failure_children()
                except Exception as snapshot_error:
                    report["after_cleanup_snapshot_error"]=error_location(snapshot_error,report["step"])
    finally:
        report["finished_utc"]=utc()
        (output/"summary.json").write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n")
    return rc


if __name__=="__main__":
    sys.exit(main())
