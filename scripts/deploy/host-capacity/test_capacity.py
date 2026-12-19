#!/usr/bin/env python3
"""Non-root fixtures; no production processes, accounts or network."""
import collections
import datetime as dt
import hashlib
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
F = runpy.run_path(str(HERE/"sck-host-capacity"))
G = F["collect"].__globals__
T = 1_798_761_600 // 60 * 60
K = F["CAP"]
def rec(t, metrics=None):
    return {"v":1,"at":t,"metrics":metrics or {},"quality":{},"rootDataSameFilesystem":True}

def write_row(d,t,metrics=None,cap=K):
    return F["persist"](d,t,lambda prev:(rec(t,metrics),{"minute":t//60}),cap)

def snapshot(d):
    return [(p.name,p.stat().st_mtime_ns,p.read_bytes()) for p in sorted(d.iterdir())]

def ps(root,pid,name,ppid,ticks,rss,group,start=333):
    d=root/str(pid)
    d.mkdir(exist_ok=True)
    fields=["0"]*22
    fields[0],fields[1],fields[11],fields[19],fields[21] = "S",str(ppid),str(ticks),str(start),str(rss)
    (d/"stat").write_text(f"{pid} ({name}) "+" ".join(fields))
    (d/"cgroup").write_text("0::"+group+"\n")

class Cases(unittest.TestCase):
    def test_cpu_guest_idle_iowait_steal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/"stat").write_text("cpu  100 40 10 100 4 5 2 3 20 3\ncpu0  0\ncpu1  0\n")
            a,n=F["host_cpu"](root)
            self.assertEqual((n,a[:2]),(2,[80,37]))
            pct=F["host_pct"](a,[0]*10)
            self.assertAlmostEqual(sum(pct["cpu_"+x+"_pct"] for x in F["CPU"]),100,places=2)
            self.assertAlmostEqual(pct["cpu_busy_pct"],(157/264)*100,places=2)
            self.assertEqual(F["host_pct"]([20]*10,[21]*10),{})
            self.assertEqual(F["host_pct"]([21]*10,[21]*10),{})

    def test_unit_controlgroup_selection_missing_and_transition(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            self.assertTrue(all(v is None for v in F["active_units"](root).values()))
            (root/"cgroup.controllers").touch(); base=root/"system.slice"
            blue=base/"system-surrealdb-bg.slice"/"surrealdb-bg@blue.service"
            green=blue.with_name("surrealdb-bg@green.service")
            for c,populated in [(blue,"0"),(green,"1")]:
                c.mkdir(parents=True); (c/"cgroup.events").write_text("populated "+populated+"\n")
            groups=F["active_units"](root)
            self.assertEqual(groups["surrealdb"],{"/"+str(green.relative_to(root))})
            self.assertEqual(groups["origin"],set())
            (blue/"cgroup.events").unlink()
            self.assertIsNone(F["active_units"](root)["surrealdb"])
    def test_blue_green_payload_not_wrapper_and_no_name_only_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc=Path(tmp)
            gs={r:set() for r in F["UNITS"]}
            gs["surrealdb"]={"/system.slice/blue","/system.slice/green"}
            for base,c in [(10,"blue"),(20,"green")]:
                ps(proc,base,"conmon",1,20,8192,"/system.slice/"+c)
                ps(proc,base+1,"surreal",base,40,2,"/machine.slice/container"+c)
            ps(proc,30,"surreal",1,999,999,"/other.service")
            ps(proc,31,"odd) (name",1,111,999,"/not-inspected")
            found,q=F["processes"](proc,gs,4096)
            self.assertEqual(sum(v[1] for v in found["surrealdb"].values()),16384)
            self.assertEqual(q["tikv"],"no_populated_unit")
            gs["surrealdb"].add("/new-unmatched")
            self.assertNotIn("surrealdb",F["processes"](proc,gs,4096)[0])

    def test_data_mount_host_view_ignores_only_sampler_private_mount(self):
        root = "1 0 8:1 / / rw - ext4 /dev/test rw\n"
        private = "2 1 0:8 / /var/lib/private rw - tmpfs tmpfs rw\n"
        state = "3 2 8:1 /var/lib/private/cap /var/lib/private/cap rw - ext4 /dev/test rw\n"
        data = "4 1 8:2 / /mnt/db\\040disk rw - ext4 /dev/fake rw\n"
        same_device_bind = "5 1 8:1 /some/root /var/lib/private rw - ext4 /dev/test rw\n"
        shadow = "6 4 8:2 /different /mnt/db\\040disk rw - ext4 /dev/fake rw\n"
        path = "/var/lib/private/tikv-store"
        named = "/mnt/db disk"
        with tempfile.TemporaryDirectory() as tmp, patch.dict(G,disk_usage=lambda mount,proc:{"used_bytes":600}):
            proc = Path(tmp)
            (proc/"1").mkdir()
            (proc/"self").mkdir()
            for data_path,expected,host,local,same,reason in [
                (path,"/",root,root+private+state,True,None),
                (path,"/",root+same_device_bind,root+same_device_bind,None,"mount_mismatch"),
                (path,"/var/lib/private",root+same_device_bind,root+same_device_bind,True,None),
                (path,"/var/lib/private",root+same_device_bind,root+private,None,"namespace_mount_mismatch"),
                (path,"/var/lib/private",root,root+private,None,"mount_mismatch"),
                (named+"/app",named,root+data,root+data,False,None),
                (named+"/app",named,root,root,None,"mount_mismatch"),
                (named+"/app",named,root+data,root+data+shadow,None,"namespace_mount_mismatch"),
                (named+"/app",named,root+data,root,None,"namespace_mount_mismatch"),
            ]:
                with self.subTest(host=host,local=local,expected=expected):
                    (proc/"1/mountinfo").write_text(host)
                    (proc/"self/mountinfo").write_text(local)
                    m,q={},{}
                    self.assertIs(F["disks"](data_path,expected,proc,m,q),same)
                    self.assertEqual(q.get("data"),reason)
                    self.assertEqual(m["root_used_bytes"],600)
                    self.assertEqual("data_used_bytes" in m,reason is None)

    def test_mount_table_skips_irrelevant_namespace_pseudo_filesystems(self):
        # snapd exposes an nsfs row whose fsroot is mnt:[...], not a path.
        # It is outside both lookup chains and must not poison root/data checks.
        root = "1 0 8:1 / / rw - ext4 /dev/test rw\\n"
        nsfs = "99 1 0:8 mnt:[4026532578] /run/snapd/ns/lxd.mnt rw - nsfs nsfs rw\\n"
        bad_other = "100 1 0:9 mnt:[4026532579] /run/irrelevant rw - ext4 /dev/other rw\\n"
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            (proc/"mountinfo").write_text(root + nsfs + bad_other)
            table = F["mount_table"](proc,"mountinfo",(Path("/"),))
            self.assertEqual(F["visible_mount"](table,Path("/")).ident,1)
            self.assertNotIn(Path("/run/snapd/ns/lxd.mnt"),table)
            self.assertNotIn(Path("/run/irrelevant"),table)

    def test_mount_overlay_hides_old_child_regardless_of_text_order(self):
        root = "1 0 8:1 / / rw - ext4 /dev/test rw\n"
        inner = "2 1 8:2 / /var rw - ext4 /dev/test2 rw\n"
        hidden = "3 2 8:3 / /var/lib/data rw - ext4 /dev/test3 rw\n"
        top = "4 2 8:4 / /var rw - ext4 /dev/test4 rw\n"
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            (proc/"mountinfo").write_text(top+hidden+root+inner)
            table = F["mount_table"](proc,"mountinfo")
            self.assertEqual(F["visible_mount"](table,Path("/var/lib/data/app")).ident,4)

    def test_unreadable_or_invalid_host_view_never_falls_back(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(G,disk_usage=lambda *_:self.fail("no usable view")):
            proc = Path(tmp)
            (proc/"self").mkdir()
            (proc/"1").mkdir()
            local = "1 0 8:1 / / rw - ext4 /dev/test rw\n"
            (proc/"self/mountinfo").write_text(local)
            for unavailable in (None, "", "broken", "2 1 8:1 / /var rw - ext4 /dev/test rw\n"):
                if unavailable is not None:
                    (proc/"1/mountinfo").write_text(unavailable)
                m,q={},{}
                self.assertIsNone(F["disks"]("/var/lib/data","/",proc,m,q))
                self.assertEqual(m,{})
                self.assertEqual(q,{"mounts":"host_mountinfo_unavailable"})
            (proc/"1/mountinfo").write_text(local)
            (proc/"self/mountinfo").unlink()
            m,q={},{}
            self.assertIsNone(F["disks"]("/var/lib/data","/",proc,m,q))
            self.assertEqual(q,{"mounts":"sampler_mountinfo_unavailable"})

    def test_disk_usage_uses_verified_fd_mount_and_backing_device(self):
        proc = Path("/proc")
        mount = F["visible_mount"](F["mount_table"](proc,"self/mountinfo",(Path("/"),)),Path("/"))
        self.assertGreater(F["disk_usage"](mount,proc)["total_bytes"],0)
        with self.assertRaises(F["MountChanged"]):
            F["disk_usage"](mount._replace(ident=mount.ident+1),proc)
        with self.assertRaises(F["MountChanged"]):
            F["disk_usage"](mount._replace(dev=(mount.dev[0]+1,mount.dev[1])),proc)

    def test_realistic_raw_deltas_gap_reboot_and_process_turnover(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp)
            (p/"sys/kernel/random").mkdir(parents=True)
            boot=p/"sys/kernel/random/boot_id"; boot.write_text("b1")
            (p/"self").mkdir(); (p/"self/mountinfo").write_text("1 0 8:1 / / rw - ext4 fake rw\n")
            (p/"1").mkdir(); (p/"1/mountinfo").write_text((p/"self/mountinfo").read_text())
            (p/"loadavg").write_text("0.5 0.1 0.2")
            (p/"meminfo").write_text("MemTotal: 24000 kB\nMemAvailable: 12000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n")
            stat=p/"stat"
            def sample(i,now,mono,prev,start=333):
                stat.write_text("cpu "+" ".join([str(i*100)]*8+["0","0"])+"\ncpu0  0\n")
                ps(p,72,"bun",1,30+i*20,100,"/svc",start)
                return F["collect"](prev,"/data","/",now,mono,p)
            with patch.dict(G,active_units=lambda:{"surrealdb":set(),"tikv":set(),"origin":{"/svc"}}):
                r,a=sample(1,T,120,{})
                self.assertNotIn("cpu_busy_pct",r["metrics"]); self.assertNotIn("tikv_rss_bytes",r["metrics"])
                r,b=sample(2,T+60,180,a)
                self.assertGreater(r["metrics"]["origin_cpu_cores"],0)
                self.assertEqual(r["metrics"]["mem_available_bytes"],12000*1024)
                self.assertEqual(r["metrics"]["cpu_busy_pct"],62.5)
                r,c=sample(3,T+120,240,b,334)
                self.assertNotIn("origin_cpu_cores",r["metrics"]); self.assertIn("cpu_busy_pct",r["metrics"])
                r,d=sample(5,T+240,360,c,334); self.assertNotIn("cpu_busy_pct",r["metrics"])
                boot.write_text("b2")
                r,_=sample(6,T+300,420,d,334); self.assertNotIn("origin_cpu_cores",r["metrics"])

    def test_duplicate_crash_tail_rotation_retention_and_cap(self):
        with tempfile.TemporaryDirectory() as tmp:
            d=Path(tmp)
            for i in range(16):
                write_row(d,T+i*86400,{"load1":i})
            self.assertEqual(len(F["files"](d)),14)
            ds=F["files"](d); now=T+15*86400
            with ds[-1].open("ab") as f: f.write(b'{"t":')
            self.assertFalse(write_row(d,now))
            self.assertTrue(ds[-1].read_bytes().endswith(b"\n"))
            (d/"previous.json").unlink()
            self.assertFalse(write_row(d,now))
            before=len(ds)
            self.assertTrue(write_row(d,now+60,cap=128*1024+410))
            self.assertLess(len(F["files"](d)),before)
            self.assertLessEqual(sum(p.stat().st_size for p in d.iterdir()),128*1024+410)
            with self.assertRaises(ValueError): write_row(d,now+120,cap=128*1024)
            with self.assertRaises(ValueError): write_row(d,now-86400)
            foreign=d/"user-note.txt"; foreign.write_text("not ours")
            write_row(d,now+86400); self.assertEqual(foreign.read_text(),"not ours")

    def test_summary_readonly_percentiles_missing_and_contiguous_peak(self):
        with tempfile.TemporaryDirectory() as tmp:
            d=Path(tmp)
            t=int(dt.datetime(2026,12,18,23,57,tzinfo=dt.timezone.utc).timestamp())
            for i,v in enumerate([2,4,6,8,10,None,900,901]):
                if v is not None: write_row(d,t+i*60,{"load1":v,"mem_available_bytes":2000-v})
            before=snapshot(d)
            data=F["report"](d,t,8); m=data["metrics"]["load1"]
            self.assertEqual((data["sampled"],data["missing"],m["p95"],m["max"]),(7,1,901,901))
            self.assertEqual(m["peak5"]["mean"],6)
            self.assertEqual(data["metrics"]["mem_available_bytes"]["peak5"]["mean"],1994)
            self.assertEqual(data["metrics"]["origin_cpu_cores"]["n"],0)
            self.assertEqual(snapshot(d),before)
            self.assertEqual(F["describe"]([(i,i+1) for i in range(20)])["p95"],19)

    def test_corrupt_summary_does_not_forge_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            d=Path(tmp)
            write_row(d,T,{"load1":2})
            p=F["files"](d)[0]; original=p.read_bytes(); p.write_bytes(original+original+b"bad\n")
            rep=F["report"](d,T,5)
            self.assertEqual((rep["sampled"],rep["duplicates"],rep["corrupt"]),(1,1,1))
            self.assertIsNone(rep["metrics"]["tikv_rss_bytes"]["p95"])

    def test_full_utc_day_rolling_window_and_disjoint_peaks(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)
            t=int(dt.datetime(2026,12,18,tzinfo=dt.timezone.utc).timestamp())
            with (path/"2026-12-18.jsonl").open("w") as f:
                for i in range(1440):
                    row=rec(t+i*60,{"cpu_busy_cores":4.0 if 600<=i<605 else 1.0,
                                     "mem_available_bytes":100 if 820<=i<825 else 9999})
                    f.write(json.dumps(row)+"\n")
            r=F["report"](path,t,1440)
            self.assertEqual((r["sampled"],r["coveragePct"],r["corrupt"]),(1440,100.0,0))
            cpu=r["metrics"]["cpu_busy_cores"]; mem=r["metrics"]["mem_available_bytes"]
            self.assertEqual((cpu["p95"],cpu["max"],cpu["peak5"]["mean"]),(1.0,4.0,4.0))
            self.assertNotEqual(mem["peak5"]["firstSampleUtc"],cpu["peak5"]["firstSampleUtc"])
            self.assertEqual(F["report"](path,t+600*60,1440)["missing"],600)
    def test_private_statedirectory_symlink_and_untrusted_writable_destination(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); actual=root/"private"; actual.mkdir(mode=0o700)
            alias=root/"state"; alias.symlink_to(actual,target_is_directory=True)
            write_row(alias,T,{"load1":1}); self.assertEqual(F["report"](alias,T,1)["sampled"],1)
            actual.chmod(0o777)
            with self.assertRaises(PermissionError): write_row(alias,T+60)
            self.assertEqual(F["report"](alias,T,2)["sampled"],1)
    def test_explicit_upgrade_window_omits_previous_minutes_and_keeps_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            d=Path(tmp)
            start="2026-12-18T23:59Z"
            t=F["utc_minute"](start)
            self.assertEqual(F["iso"](t),"2026-12-18T23:59:00Z")
            for i in (-2,-1,0,1):
                write_row(d,t+i*60,{"data_used_pct":50} if i>=0 else {})
            before=snapshot(d)
            command=[sys.executable,"-I","-B",str(HERE/"sck-host-capacity"),"--state",tmp,"summary"]
            r=json.loads(subprocess.check_output(command+["--from-minute",start,"--minutes","2"]))
            self.assertEqual((r["sampled"],r["expected"],r["missing"],r["metrics"]["data_used_pct"]["n"]),(2,2,0,2))
            self.assertEqual(r["endUtcExclusive"],"2026-12-19T00:01:00Z")
            for options in (["--from-minute",start,"--minutes","0"],
                            ["--from-minute","2026-12-18T23:59+00:00"],
                            ["--from-minute","2099-12-18T23:59Z"],
                            ["--last-24h","--minutes","2"]):
                self.assertEqual(subprocess.run(command+options,capture_output=True).returncode,2)
            self.assertEqual(snapshot(d),before)

    def test_integrity_manifest_and_modes(self):
        for line in (HERE/"SHA256SUMS").read_text().splitlines():
            digest,name=line.split()
            self.assertEqual(hashlib.sha256((HERE/name).read_bytes()).hexdigest(),digest)
        self.assertEqual((HERE/"sck-host-capacity").stat().st_mode & 0o777,0o755)
        self.assertIn("DynamicUser=yes",(HERE/"sck-host-capacity.service").read_text())

if __name__=="__main__":
    unittest.main()
