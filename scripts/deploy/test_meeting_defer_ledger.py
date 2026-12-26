from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace
from pathlib import Path
from multiprocessing import Process
import os
from tempfile import TemporaryDirectory
import unittest

from meeting_defer import Candidate, Evidence, Slot
from meeting_defer_ledger import Ledger, dispatch_once


CANDIDATE = Candidate("a" * 40, "b" * 64, 12, 1, 40, 1)
FACTS = Evidence(CANDIDATE, CANDIDATE.sha, True, True, False, False, False)
SLOT = Slot(2000, 3000, 2800)
RELEASE = {"now": 2010, "enabled": True, "live_gate": "clear"}
RECORD = {"now": 1900, "enabled": True, "stage": "before_activation",
          "outcome": "only_known_occupied_timeout", "original_attempt": True}


def contender(path):
    return Ledger(Path(path)).claim_once(CANDIDATE, FACTS, **RELEASE)


def die_after_claim(path):
    os._exit(23 if contender(path) else 24)


class LedgerTest(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.path = Path(self.temporary.name, "ledger.sqlite")
        self.ledger = Ledger(self.path, initialize=True)

    def add(self):
        self.assertTrue(self.ledger.enqueue(CANDIDATE, SLOT, FACTS, **RECORD))

    def test_duplicate_record_does_not_extend_slot_or_create_a_second_identity(self):
        self.add()
        self.assertFalse(self.ledger.enqueue(CANDIDATE, Slot(3000, 4000, 3900), FACTS, **RECORD))
        replaced = replace(CANDIDATE, source_attempt=2)
        self.assertFalse(self.ledger.enqueue(replaced, SLOT, replace(FACTS, latest=replaced), **RECORD))
        self.assertTrue(self.ledger.claim_once(CANDIDATE, FACTS, **RELEASE))

    def test_concurrent_processes_and_restart_have_exactly_one_winner(self):
        self.add()
        with ProcessPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(contender, [str(self.path)] * 12))
        self.assertEqual(sum(results), 1)
        self.assertFalse(contender(str(self.path)))

    def test_process_dies_after_claim_is_never_replayed(self):
        self.add()
        process = Process(target=die_after_claim, args=(str(self.path),))
        process.start()
        process.join(5)
        if process.is_alive():
            process.kill()
            process.join()
            self.fail("isolated claimant did not exit")
        self.assertEqual(process.exitcode, 23)
        self.assertFalse(contender(str(self.path)))
        self.assertFalse(self.ledger.enqueue(CANDIDATE, SLOT, FACTS, **RECORD))

    def test_dispatch_error_is_never_replayed(self):
        self.add()
        def interrupted():
            raise RuntimeError("synthetic transport interruption")
        with self.assertRaises(RuntimeError):
            dispatch_once(self.ledger, CANDIDATE, FACTS, interrupted, **RELEASE)
        self.assertFalse(contender(str(self.path)))

    def test_early_check_does_not_consume_future_window(self):
        self.add()
        self.assertFalse(self.ledger.claim_once(CANDIDATE, FACTS, **{**RELEASE, "now": 1999}))
        dispatched = []
        def activate():
            dispatched.append(True)
            return True
        self.assertTrue(dispatch_once(self.ledger, CANDIDATE, FACTS, activate, **RELEASE))
        self.assertEqual(dispatched, [True])
        self.assertFalse(contender(str(self.path)))

    def test_unknown_and_frozen_never_queue_or_dispatch(self):
        self.assertFalse(self.ledger.enqueue(CANDIDATE, SLOT, FACTS, **{**RECORD, "outcome": "unknown"}))
        self.add()
        self.assertFalse(self.ledger.claim_once(CANDIDATE, replace(FACTS, frozen=True), **RELEASE))
        self.assertFalse(contender(str(self.path)))

    def test_unknown_gate_at_due_slot_stops_even_when_later_clear(self):
        self.add()
        invoked = []
        self.assertFalse(dispatch_once(self.ledger, CANDIDATE, FACTS, lambda: invoked.append(True),
                                       **{**RELEASE, "live_gate": "unknown"}))
        self.assertFalse(dispatch_once(self.ledger, CANDIDATE, FACTS, lambda: invoked.append(True), **RELEASE))
        self.assertEqual(invoked, [])

    def test_missing_or_replaced_ledger_does_not_recreate(self):
        self.path.unlink()
        with self.assertRaises(FileNotFoundError):
            Ledger(self.path)
        target = self.path.with_name("target")
        target.write_text("not a ledger", encoding="utf-8")
        self.path.symlink_to(target)
        with self.assertRaises(OSError):
            Ledger(self.path)
        self.assertEqual(target.read_text(encoding="utf-8"), "not a ledger")


if __name__ == "__main__":
    unittest.main()
