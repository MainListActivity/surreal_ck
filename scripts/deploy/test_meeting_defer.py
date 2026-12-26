import unittest
from dataclasses import replace

from meeting_defer import Candidate, Evidence, Slot, claim, defer, finish


class Policy(unittest.TestCase):
    def setUp(self):
        self.c = Candidate("a"*40, "b"*64, 21, 1, 41, 1)
        self.f = Evidence(self.c, self.c.sha, True, True, False, False, False)
        self.slot = Slot(100, 180, 170)
        self.args = dict(now=90, enabled=True, stage="before_activation",
                         outcome="only_known_occupied_timeout", original_attempt=True)
        self.row = defer(self.c, self.slot, self.f, **self.args)

    def clk(self, **changes):
        return claim(self.row, self.f, **(dict(now=100,enabled=True,live_gate="clear") | changes))

    def test_positive_and_half_open_window(self):
        self.assertEqual(self.row.phase, "pending")
        self.assertEqual(self.clk(now=99), self.row)
        self.assertEqual(self.clk(now=100).phase, "claimed")
        self.assertEqual(self.clk(now=169).phase, "claimed")
        self.assertEqual(self.clk(now=170).reason, "expired")
        earlier = replace(self.row, slot=Slot(100,150,170))
        self.assertEqual(claim(earlier,self.f,now=150,enabled=True,live_gate="clear").reason,"expired")

    def test_source_rejections(self):
        for key, bad_values in {
            "stage":["activated","unknown"],"outcome":["general_failure","artifact_missing","unknown","occupied_plus_error"],
            "enabled":[False,None,1],"original_attempt":[None,False],"now":[None,True,170]
        }.items():
            for bad in bad_values:
                with self.subTest(key=key,bad=bad):
                    self.assertIsNone(defer(self.c,self.slot,self.f,**(self.args | {key:bad})))
        for slot in [Slot(170,180,170),Slot(99,88,200),Slot(True,100,200)]:
            self.assertIsNone(defer(self.c,slot,self.f,**self.args))

    def test_no_backdated_slots_or_boolean_run_identity(self):
        for now in (100, 110, 169):
            self.assertIsNone(defer(self.c, self.slot, self.f, **(self.args | {"now": now})))
        for key in ("source_attempt", "quality_attempt"):
            fake = replace(self.f, latest=replace(self.c, **{key: True}))
            self.assertIsNone(defer(self.c, self.slot, fake, **self.args))
            self.assertEqual(claim(self.row, fake, now=100, enabled=True, live_gate="clear").phase, "stopped")

    def test_guard_evidence_at_both_boundaries(self):
        for k, vals in {
            "main_head":[None,"c"*40],"latest":[None,replace(self.c,bundle_sha256="c"*64),replace(self.c,quality_attempt=2),
            replace(self.c,source_attempt=2)],"certified":[False,None],"bundle_verified":[False,None],
            "frozen":[True,None],"inflight_other":[True,None],"already_activated":[True,None]
        }.items():
            for v in vals:
                with self.subTest(k=k,v=v):
                    f=replace(self.f,**{k:v})
                    self.assertIsNone(defer(self.c,self.slot,f,**self.args))
                    self.assertEqual(claim(self.row,f,now=100,enabled=True,live_gate="clear").phase,"stopped")

    def test_empty_or_ambiguous_inputs_cannot_claim(self):
        self.assertEqual(self.clk(enabled=None).reason,"disabled")
        self.assertEqual(self.clk(now=False).phase,"stopped")
        for v in ["occupied",None,"unreadable",""]:
            self.assertEqual(self.clk(live_gate=v).phase,"stopped")
        for c in [replace(self.c,sha="main"),replace(self.c,bundle_sha256="x"),replace(self.c,quality_run=True)]:
            self.assertIsNone(defer(c,self.slot,replace(self.f,latest=c,main_head=c.sha),**self.args))

    def test_atomic_adapter_contract_and_unknown_dispatch(self):
        # Simulated interleaving: two readers see the same row before either CAS.
        record = {self.c.key:self.row}
        winners = 0
        for snapshot in [self.row,self.row]:
            proposed = claim(snapshot,self.f,now=100,enabled=True,live_gate="clear")
            if record[self.c.key] == snapshot:
                record[self.c.key] = proposed
                winners += proposed.phase == "claimed"
        self.assertEqual(winners,1)
        claimed=record[self.c.key]
        for end in [claimed,finish(claimed,verified_deployed=None),finish(claimed,verified_deployed=True)]:
            self.assertIs(claim(end,self.f,now=101,enabled=True,live_gate="clear"),end)
        self.assertEqual(self.c.key,replace(self.c,source_run=42,bundle_sha256="d"*64).key)


if __name__ == "__main__":
    unittest.main()
