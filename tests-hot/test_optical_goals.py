"""Tests for tools/optical_cold.py and tools/optical_hot.py (the optical link's goals, phase L4). The two helpers talk
over pseudo-terminals joined by a relay; the Midnight work is done by the stand-in scripts of tests-hot/fake-dist (no
wallet, no network). The "secrets" set here are made-up markers."""
import json
import os
import re
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.join(os.path.dirname(HERE), "tools")
sys.path.insert(0, TOOLS)
import optical_cold as oc  # noqa: E402
import optical_hot as oh  # noqa: E402
import optical_file as of  # noqa: E402
import optical_link as ol  # noqa: E402
from optical_file import slurp  # noqa: E402

FAKE = os.path.join(HERE, "fake-dist")
ADDRESS = "mn_addr_preprod1" + "q" * 50
RECIPIENT = "mn_addr_preprod1" + "z" * 50


def snapshot(address=ADDRESS, network="preprod"):
    coin = {"utxo": {"value": "5000000", "type": "0" * 64, "intentHash": "ab" * 32, "outputNo": 0}}
    return {"networkId": network, "publicKey": {"address": address}, "state": {"availableUtxos": [coin], "pendingUtxos": []}}


class GoalTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hot_dir = os.path.join(self.tmp.name, "hot")
        self.cold_dir = os.path.join(self.tmp.name, "cold")
        os.makedirs(self.hot_dir)
        os.makedirs(self.cold_dir)
        self.cwd = os.getcwd()
        os.chdir(self.cold_dir)
        self.saved_env = dict(os.environ)
        # Made-up markers, not phrases: the tests check they reach the scripts and are never printed.
        os.environ.update(MIDNIGHT_NETWORK="preprod", SPONSOR_MNEMONIC="sponsor-marker-77", COLD_MNEMONIC="cold-marker-77")  # allow-secret
        self.write_snapshot(snapshot())
        self.write_public("preprod")
        self.m1, self.s1 = ol._pty()
        self.m2, self.s2 = ol._pty()
        self.relay = ol.Relay(self.m1, self.m2, 0.05, 0.03, 0.02, seed=11)
        self.cold_link = ol.Link(self.s1, 9600, "cold", idle_timeout=20, pace=None)
        self.hot_link = ol.Link(self.s2, 9600, "hot", goals=oh.GOALS, idle_timeout=20, pace=None)
        for x in (self.cold_link, self.hot_link):
            x.reply_timeout, x.retries = 0.3, 30
        self.hot_said, self.cold_said = [], []

    def tearDown(self):
        self.relay.stop.set()
        self.cold_link.stop()
        self.hot_link.stop()
        for fd in (self.m1, self.s1, self.m2, self.s2):
            os.close(fd)
        os.chdir(self.cwd)
        os.environ.clear()
        os.environ.update(self.saved_env)
        self.tmp.cleanup()

    def write_snapshot(self, value):
        path = os.path.join(self.tmp.name, "prepared.snapshot.json")
        with open(path, "w") as f:
            json.dump(value, f)
        os.environ["FAKE_SNAPSHOT"] = path

    def write_public(self, network):
        with open(os.path.join(self.cold_dir, "cold-public.json"), "w") as f:
            json.dump({"sdk": 2, "network": network, "address": ADDRESS, "publicKey": {"stand": "in"}}, f)

    def answer(self, word):
        r, w = os.pipe()
        os.write(w, word.encode() + b"\n")
        os.close(w)
        self.addCleanup(os.close, r)
        return r

    def run_both(self, cold_fn, confirm_submit=False, ask=None):
        hot = oh.Hot(self.hot_link, self.hot_dir, dist=FAKE, confirm_submit=confirm_submit, ask=ask or (lambda q: "SUBMIT"),
                     echo=self.hot_said.append)
        t = threading.Thread(target=lambda: hot.session(self.hot_link.wait_hello(20)), daemon=True)
        t.start()
        try:
            return cold_fn()
        finally:
            t.join(30)
            if hot.sync is not None:  # a background sponsor-sync the session left running
                hot.sync.wait()
            self.assertFalse(t.is_alive(), "the hot side did not finish its session")

    def cold(self, word="SEND"):
        c = oc.Cold(self.cold_link, dist=FAKE, stdin=self.answer(word), say=self.cold_said.append)
        self.cold_link.on_event = c.on_event  # as main() wires it

        class Guarded:  # as main() calls the goals: a refusal on the cold side ends the session on both
            def __getattr__(_, name):
                return lambda *a: c.guarded(getattr(c, name), *a)
        return Guarded()

    def sessions(self, where):
        root = os.path.join(where, "optical" if where == self.hot_dir else "optical-sessions")
        (only,) = os.listdir(root)
        return os.path.join(root, only)

    def test_status_brings_the_snapshot_and_shows_the_balance(self):
        folder = self.run_both(lambda: self.cold().status())
        self.assertEqual(json.loads(slurp(os.path.join(folder, oc.SNAPSHOT))), snapshot())
        self.assertIn("  NIGHT 5.000000  ", self.cold_said)
        self.assertTrue(any("Session" in s and "done" in s for s in self.hot_said), self.hot_said)

    def test_a_transfer_goes_through_with_send_on_the_cold_side(self):
        receipt = self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        self.assertEqual(receipt, {"result": "submitted", "tx": "ab" * 32})
        self.assertTrue(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))
        hot_session, cold_session = self.sessions(self.hot_dir), self.sessions(self.cold_dir)
        self.assertEqual(slurp(os.path.join(hot_session, "tx.hex")), slurp(os.path.join(cold_session, "tx.hex")))
        self.assertEqual(json.loads(slurp(os.path.join(cold_session, "receipt.json")))["result"], "submitted")
        self.assertTrue(any("answered SUBMIT" in s for s in self.hot_said))
        self.assertTrue(any(s.startswith("SUBMITTED: transaction " + "ab" * 32) for s in self.cold_said), self.cold_said)
        # The hot script got this session's own files, and the secret reached it only through the environment.
        self.assertTrue(any(hot_session in s and "ARGS" in s for s in self.hot_said), self.hot_said)
        self.assertTrue(any("Sponsor secret in the environment: yes" in s for s in self.hot_said))
        for said in (self.hot_said, self.cold_said):
            self.assertFalse(any("marker-77" in s for s in said), "a secret was printed")

    def test_without_send_nothing_crosses_and_nothing_is_submitted(self):
        with self.assertRaises(oc.Stop):
            self.run_both(lambda: self.cold("no").transfer(RECIPIENT, "1000000"))
        self.assertFalse(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))
        self.assertFalse(os.path.exists(os.path.join(self.sessions(self.hot_dir), "tx.hex")))

    def test_with_confirm_submit_the_hot_side_can_still_decline(self):
        receipt = self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"), confirm_submit=True, ask=lambda q: "no")
        self.assertEqual(receipt["result"], "cancelled")
        self.assertFalse(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))

    def test_a_snapshot_of_another_wallet_is_refused(self):
        self.write_snapshot(snapshot(address="mn_addr_preprod1" + "x" * 50))
        with self.assertRaises(oc.Stop):
            self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        self.assertEqual(os.listdir(self.sessions(self.cold_dir)), [], "nothing written for a refused snapshot")

    def test_the_hot_side_refuses_a_public_key_for_another_network(self):
        # Without the phrase the cold side cannot check the file (with it, the panel stops first: see G4's tests).
        del os.environ["COLD_MNEMONIC"]
        self.write_public("mainnet")
        with self.assertRaises(ol.Aborted):
            self.run_both(lambda: self.cold().status())
        self.assertTrue(any("network" in s for s in self.hot_said), self.hot_said)

    def listed(self):
        with open(os.path.join(self.hot_dir, "cold-shielded-txs.txt"), "w") as f:
            f.write("# a payment to the cold shielded address\n" + "12" * 32 + "\n")

    def test_a_shielded_transfer_goes_through(self):
        self.listed()
        token = "af" * 32
        receipt = self.run_both(lambda: self.cold("SEND").shielded("mn_shield-addr_preprod1" + "q" * 100, "5", token))
        self.assertEqual(receipt["result"], "submitted")
        hot_session, cold_session = self.sessions(self.hot_dir), self.sessions(self.cold_dir)
        self.assertEqual(slurp(os.path.join(hot_session, "cold-zswap.feed.json")), slurp(os.path.join(cold_session, "cold-zswap.feed.json")))
        self.assertEqual(slurp(os.path.join(hot_session, "tx.hex")), slurp(os.path.join(cold_session, "tx.hex")))
        self.assertTrue(any("Listed transactions: 1" in s for s in self.hot_said), self.hot_said)
        self.assertFalse(os.path.exists(os.path.join(hot_session, "cold-public.json")), "a shielded spend needs no public key")

    def test_without_a_transaction_list_the_hot_side_says_so(self):
        with self.assertRaises(ol.Aborted):
            self.run_both(lambda: self.cold("SEND").shielded("mn_shield-addr_preprod1" + "q" * 100, "5", "af" * 32))
        self.assertTrue(any("cold-shielded-txs.txt" in s for s in self.hot_said), self.hot_said)

    def test_a_feed_of_another_kind_is_refused_by_the_cold_side(self):
        # The real hot side checks its own feed before sending (so the check above it never lets this through);
        # this one is hostile and skips that, to show the cold side refuses on its own and tells the hot side at once.
        heard = {}

        def hostile_hot():
            self.hot_link.wait_hello(20)
            t0 = time.monotonic()
            try:  # the ABORT may arrive while the send is still waiting for its last answer, or after
                self.hot_link.send("zswapfeed", b'{"kind": "wnight-contract-feed"}')
                self.hot_link.receive({"tx"})
            except ol.Aborted as e:
                heard["abort"], heard["after"] = str(e), time.monotonic() - t0
        t = threading.Thread(target=hostile_hot, daemon=True)
        t.start()
        with self.assertRaises(of.FileError):
            self.cold("SEND").shielded("mn_shield-addr_preprod1" + "q" * 100, "5", "af" * 32)
        t.join(20)
        self.assertIn("cold-stopped", heard.get("abort", ""))
        self.assertLess(heard["after"], 10, "told at once, not left to its quiet timeout")
        self.assertEqual(os.listdir(self.sessions(self.cold_dir)), [], "nothing written")
    def test_a_wrap_gets_the_snapshot_and_the_contract_feed(self):
        receipt = self.run_both(lambda: self.cold("SEND").wrap("2000000"))
        self.assertEqual(receipt["result"], "submitted")
        hot_session, cold_session = self.sessions(self.hot_dir), self.sessions(self.cold_dir)
        for name in ("cold-unshielded.snapshot.json", "cold-contract.feed.json", "tx.hex"):
            self.assertEqual(slurp(os.path.join(hot_session, name)), slurp(os.path.join(cold_session, name)), name)
        self.assertTrue(any("cwd " + hot_session in s for s in self.hot_said), "hot-contract-feed ran in the session folder")
        args = json.loads(slurp(os.path.join(self.cold_dir, "fake-cold-args.json")))
        rel = os.path.relpath(cold_session, self.cold_dir)
        self.assertEqual(args, ["2000000", "--feed", os.path.join(rel, "cold-contract.feed.json"),
                                "--snapshot", os.path.join(rel, "cold-unshielded.snapshot.json"), "--out", os.path.join(rel, "tx.hex")])

    def test_a_redeem_gets_both_feeds_and_passes_the_recipient(self):
        self.listed()
        to = "mn_addr_preprod1" + "r" * 50
        receipt = self.run_both(lambda: self.cold("SEND").redeem("1000000", to))
        self.assertEqual(receipt["result"], "submitted")
        cold_session = self.sessions(self.cold_dir)
        self.assertEqual(sorted(os.listdir(cold_session)), ["cold-contract.feed.json", "cold-zswap.feed.json", "receipt.json", "tx.hex"])
        self.assertFalse(os.path.exists(os.path.join(self.sessions(self.hot_dir), "cold-public.json")))
        args = json.loads(slurp(os.path.join(self.cold_dir, "fake-cold-args.json")))
        self.assertEqual(args[:2], ["1000000", to])
        self.assertEqual(args[2::2], ["--feed", "--zswap-feed", "--out"])

    def test_a_redeem_declined_sends_nothing(self):
        self.listed()
        with self.assertRaises(oc.Stop):
            self.run_both(lambda: self.cold("no").redeem("1000000"))
        self.assertFalse(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))


class G4Test(GoalTest):
    """Time and wallet checks (OPTICAL-DESIGN.md, G4). A clean relay: progress events are not resent, so on a lossy
    line one may be missed (the goals do not depend on them; these tests look at them)."""

    def setUp(self):
        super().setUp()
        self.relay.loss = self.relay.damage = self.relay.dup = 0.0

    def no_hot(self, fn):
        """A cold goal that must stop before the hot side is contacted."""
        with self.assertRaises(oc.Stop) as c:
            fn()
        with self.assertRaises(ol.LinkError, msg="the hot side was contacted"):
            self.hot_link.wait_hello(1.5)
        self.assertFalse(os.path.exists(os.path.join(self.cold_dir, "optical-sessions")))
        return str(c.exception)

    def test_the_panel_shows_the_wallet_and_the_clock_is_compared(self):
        self.run_both(lambda: self.cold().status())
        self.assertIn("  unshielded: " + ADDRESS, self.cold_said)
        self.assertIn("  shielded:   mn_shield-addr_preprod1" + "s" * 50, self.cold_said)
        self.assertIn("cold-public.json matches this phrase.", self.cold_said)
        self.assertTrue(any(s.startswith("Clock: within 2 s") for s in self.cold_said), self.cold_said)

    def test_a_first_cold_public_is_saved_on_share_and_sent(self):
        os.remove(os.path.join(self.cold_dir, "cold-public.json"))
        receipt = self.run_both(lambda: self.cold("SHARE\nSEND").transfer(RECIPIENT, "1000000"))
        self.assertEqual(receipt["result"], "submitted")
        self.assertEqual(json.loads(slurp(os.path.join(self.cold_dir, "cold-public.json")))["address"], ADDRESS)
        self.assertTrue(any("first time for this wallet" in s for s in self.cold_said), self.cold_said)
        self.assertTrue(os.path.exists(os.path.join(self.sessions(self.hot_dir), "cold-public.json")))

    def test_without_share_nothing_is_saved_or_sent(self):
        os.remove(os.path.join(self.cold_dir, "cold-public.json"))
        said = self.no_hot(lambda: self.cold("no\nSEND").transfer(RECIPIENT, "1000000"))
        self.assertIn("not saved", said)
        self.assertFalse(os.path.exists(os.path.join(self.cold_dir, "cold-public.json")))

    def test_a_cold_public_of_another_wallet_stops_before_the_hot_side(self):
        os.environ["FAKE_COLD_ADDRESS"] = "mn_addr_preprod1" + "x" * 50
        said = self.no_hot(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        self.assertIn("Move the file aside", said)

    def test_status_without_the_phrase_or_the_file_says_how(self):
        del os.environ["COLD_MNEMONIC"]
        os.remove(os.path.join(self.cold_dir, "cold-public.json"))
        self.assertIn("read -rs COLD_MNEMONIC", self.no_hot(lambda: self.cold().status()))

    def test_the_sponsor_syncs_ahead_and_submit_waits_for_it(self):
        os.environ["FAKE_SYNC_MS"] = "1500"
        receipt = self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        self.assertEqual(receipt["result"], "submitted")
        said = "\n".join(self.hot_said)
        self.assertIn("Starting sponsor-sync in the background", said)
        self.assertLess(said.index("sync | Synced in 1 s"), said.index("answered SUBMIT"), "sponsor-submit ran before the sync ended")
        self.assertLess(said.index("sponsor-sync finished."), said.index("answered SUBMIT"))
        self.assertTrue(any("hot sponsor: synced" in s for s in self.cold_said), self.cold_said)

    def test_with_no_saved_sponsor_state_the_cold_side_builds_nothing(self):
        os.environ.update(FAKE_SYNC_FIRST="1", FAKE_SYNC_MS="3000")
        hot = oh.Hot(self.hot_link, self.hot_dir, dist=FAKE, echo=self.hot_said.append)
        t = threading.Thread(target=lambda: hot.session(self.hot_link.wait_hello(20)), daemon=True)
        t.start()
        with self.assertRaises(ol.Aborted):
            self.cold("SEND").transfer(RECIPIENT, "1000000")
        t.join(30)
        self.assertFalse(t.is_alive())
        self.assertTrue(any("first sync takes hours" in s for s in self.cold_said), self.cold_said)
        self.assertFalse(any("Running cold-transfer" in s for s in self.cold_said), "the cold script ran")
        self.assertIsNone(hot.sync.proc.poll(), "the first sync should keep running")
        hot.sync.wait()

    def test_hot_lines_wait_while_a_cold_script_has_the_terminal(self):
        c = oc.Cold(self.cold_link, dist=FAKE, say=self.cold_said.append)
        c.holding = []
        c.on_event("sponsor", "synced")
        self.assertEqual(self.cold_said, [])
        self.assertEqual(c.holding, ["  hot sponsor: synced"])

    def test_the_port_is_the_only_adapter_or_must_be_named(self):
        import serial_test as st
        self.assertEqual(st.choose_port("/dev/ttyX"), "/dev/ttyX")
        self.assertEqual(st.choose_port(None, [("/dev/ttyUSB0", "FTDI")]), "/dev/ttyUSB0")
        for found in ([], [("/dev/ttyUSB0", "a"), ("/dev/ttyUSB1", "b")]):
            with self.assertRaises(SystemExit) as c:
                st.choose_port(None, found)
            self.assertIn("--port" if found else "Plug one in", str(c.exception))


class ClockTest(unittest.TestCase):
    def test_advice(self):
        t = 1_800_000_000.0
        self.assertTrue(oc.clock_advice(oh.clock_text(t + 1.5), now=t)[0].startswith("Clock: within 2 s"))
        slow = "\n".join(oc.clock_advice(oh.clock_text(t + 205), now=t))
        self.assertIn("3 min 25 s slow", slow)
        self.assertIn('sudo date --utc --set="+205 seconds"', slow)
        self.assertNotIn("WARNING", slow)
        fast = "\n".join(oc.clock_advice(oh.clock_text(t - 4000), now=t))
        self.assertIn("fast", fast)
        self.assertIn('--set="-4000 seconds"', fast)
        self.assertIn("WARNING", fast)
        for bad in ("", "yesterday", "2026-13-45T99:99:99.000Z local x", "2026-12-07T14:31:05.123Z local $(reboot)"):
            self.assertEqual(oc.clock_advice(bad, now=t), ["Clock: the hot side's time was unreadable; not compared."], bad)


class SourceTest(unittest.TestCase):
    def test_the_helpers_name_secrets_only_to_see_whether_one_is_set(self):
        for name in ("optical_cold.py", "optical_hot.py"):
            with open(os.path.join(TOOLS, name)) as f:
                src = f.read()
            code = "\n".join(line for line in src.split("\n") if not line.lstrip().startswith(("#", "read -rs")))
            uses = re.findall(r"[A-Z]+_(?:MNEMONIC|SEED|PASSPHRASE)", code.split('"""', 2)[2])
            allowed = {"COLD_MNEMONIC", "COLD_SEED", "SPONSOR_MNEMONIC", "SPONSOR_SEED"}
            self.assertTrue(set(uses) <= allowed, (name, uses))
            for line in code.split("\n"):
                if re.search(r"_(MNEMONIC|SEED|PASSPHRASE)", line) and "SECRETS = (" not in line and '"""' not in line:
                    self.assertNotRegex(line, r"environ\[|getenv|print|event|send", (name, line))


if __name__ == "__main__":
    unittest.main()
