"""Synthetic-only contract tests; no credentials, object storage or production endpoints."""
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest


def module():
    p = pathlib.Path(__file__).with_name("claims-retention-plan.py")
    s = importlib.util.spec_from_file_location("claims_plan", p)
    m = importlib.util.module_from_spec(s)
    s.loader.exec_module(m)
    return m


m = module()
key = "claims/ws_example/s/12345678-1234-4234-9234-123456789abc/synthetic.pdf"


class Fixture:
    ns = "example"
    sid = "claim_submission:s"

    def __init__(self):
        self.ws = dict(wid="workspace:w", slug="case", owner_digest="c"*64, status="active",
                       aged=True, handoff_digest="a"*64, provisioning_database_id=4,
                       provisioning_database_marker="generation")
        self.inv = dict(invite="ops_invitation:i", operator_subject="test-operator", workspace_slug="case",
                        status="completed", disabled_marker=True, repair=False, cancellable=True)
        self.reg = dict(origin="test-kit:test-operator", purge_in_progress=True)
        self.phys = [dict(id=4, comment="generation")]
        self.members = []
        self.local_members = []
        self.subscriptions = []
        self.foreign = []
        self.attachments = [dict(rid="claim_attachment:legacy",parent=self.sid,storage_key=key,byte_size=4)]
        self.intents = []

    def read(self, db, sql):
        assert sql.startswith(("RETURN ", "SELECT ")) and not any(x in sql for x in ("DELETE ", "UPDATE ", "REMOVE ", "CREATE "))
        if "INFO FOR NS" in sql: return self.phys
        if "provisioning_database_id" in sql: return [self.ws]
        if "FROM quota_subscription_item" in sql: return self.subscriptions
        if "FROM ops_invitation" in sql: return [self.inv]
        if "FROM test_subject" in sql: return [self.reg]
        if "FROM user WHERE" in sql: return self.local_members
        if "FROM user_workspace_index" in sql: return self.members
        if "AND db_name !=" in sql: return self.foreign
        if "INFO FOR DB" in sql: return ["claim_submission","claim_attachment","claim_upload_intent"]
        if " FROM claim_submission " in sql: return [self.sid]
        if " FROM claim_attachment " in sql: return self.attachments
        if " FROM claim_upload_intent " in sql: return self.intents
        raise AssertionError("unexpected read")


class Plan(unittest.TestCase):
    def setUp(self):
        self.r = Fixture()
    def runplan(self, mode="hosted", operators=("test-operator",)):
        return m.run(self.r,"ws_example", mode, set(operators))
    def test_hosted(self):
        result=self.runplan()
        self.assertEqual(list(result["objects"]), [key])
        self.assertFalse(result["executable"])
        for field,value in (("aged",False),("handoff_digest",None),("hosted_retention_hold",True),("test_origin","example")):
            with self.subTest(field=field):
                self.r = Fixture()
                self.r.ws[field]=value
                with self.assertRaises(m.Block): self.runplan()
        self.r=Fixture(); self.r.subscriptions=["q"]
        with self.assertRaises(m.Block): self.runplan()
    def test_manual_requires_invitation_owner_and_intent(self):
        self.assertTrue(self.runplan("test-kit-purge")["dry_run"])
        with self.assertRaises(m.Block): self.runplan("test-kit-purge", ())
        self.r.reg["purge_in_progress"]=False
        with self.assertRaises(m.Block): self.runplan("test-kit-purge")
        self.r.reg["purge_in_progress"]=True
        self.r.members=["unproven"]
        with self.assertRaises(m.Block): self.runplan("test-kit-purge")
    def test_local_foreign_or_unstable_blocks_all_synthetic(self):
        for mode in ("test-kit-purge","failed-test-kit"):
            self.r=Fixture(); self.r.local_members=[1]
            with self.assertRaisesRegex(m.Block,"local_membership_unproven"): self.runplan(mode)
            for status in ("provisioning","provisioning_error","unknown"):
                self.r=Fixture(); self.r.ws["status"]=status
                with self.assertRaisesRegex(m.Block,"workspace_unstable"): self.runplan(mode)
    def test_failed_provenance(self):
        with self.assertRaises(m.Block): self.runplan("failed-test-kit")
        self.r.inv.update(status="failed",disabled_marker=False)
        self.assertTrue(self.runplan("failed-test-kit")["dry_run"])
        self.r.inv["repair"]=True
        with self.assertRaises(m.Block): self.runplan("failed-test-kit")
        self.r.inv["repair"]=False; self.r.foreign=["other"]
        with self.assertRaises(m.Block): self.runplan("failed-test-kit")
    def test_incarnation_pending_meeting_and_reference_hold(self):
        self.r.phys[0]["id"]=9
        with self.assertRaises(m.Block): self.runplan()
        self.r=Fixture(); self.r.intents=[{"state":"pending"}]
        with self.assertRaises(m.Block): self.runplan()
        for suspect in ("meeting-evidence/obj","claims/ws_other/s/s/s","claims/ws_example/s/pending/s",key.replace("/s/","/other/")):
            self.r=Fixture(); self.r.attachments[0]["storage_key"]=suspect
            with self.assertRaises(m.Block): self.runplan()
    def test_changed_read(self):
        initial = self.r.read
        counter=[0]
        def drift(db,q):
            if " FROM claim_attachment " in q:
                counter[0]+=1
                if counter[0]>1: return []
            return initial(db,q)
        self.r.read=drift
        with self.assertRaisesRegex(m.Block,"snapshot_changed"): self.runplan()
    def test_private_no_overwrite(self):
        with tempfile.TemporaryDirectory() as d:
            target=pathlib.Path(d)/"manifest.json"
            data=self.runplan()
            m.emit_private(target,data)
            self.assertEqual(json.loads(target.read_text()),data)
            self.assertEqual(target.stat().st_mode & 0o777,0o600)
            with self.assertRaises(FileExistsError): m.emit_private(target,data)
            link=pathlib.Path(d)/"link"; link.symlink_to(target)
            with self.assertRaises(FileExistsError): m.emit_private(link,data)
            os.chmod(d,0o755)
            with self.assertRaises(m.Block): m.emit_private(pathlib.Path(d)/"other",data)


if __name__=="__main__":
    unittest.main()
