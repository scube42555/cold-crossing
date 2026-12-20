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
import addresses as ad  # noqa: E402
import optical_cold as oc  # noqa: E402
import optical_hot as oh  # noqa: E402
import optical_file as of  # noqa: E402
import optical_link as ol  # noqa: E402
from optical_file import slurp  # noqa: E402

FAKE = os.path.join(HERE, "fake-dist")
ADDRESS = "mn_addr_preprod1" + "q" * 50
# Well-formed (checksummed) made-up addresses: the cold side now checks a recipient's form before anything is sent.
RECIPIENT = ad.encode("mn_addr_preprod", bytes(range(32)))
OTHER = ad.encode("mn_addr_preprod", bytes(range(1, 33)))
SHIELDED_TO = ad.encode("mn_shield-addr_preprod", bytes(range(64)))
DUST_TO = ad.encode("mn_dust_preprod", bytes(range(9)))
CARDANO_TO = ad.encode("addr_test", bytes([0x60]) + bytes(range(28)), ad.BECH32)
CARDANO_ME = ad.encode("addr_test", bytes([0x60]) + bytes(range(5, 33)), ad.BECH32)
CARDANO_OTHER = ad.encode("addr_test", bytes([0x60]) + bytes(range(9, 37)), ad.BECH32)


class _ProofServer(__import__("http.server").server.BaseHTTPRequestHandler):
    """A stand-in proof server for the hot side's early check: GET /version answers 9.0.2."""

    def do_GET(self):  # noqa: N802
        body = b"9.0.2" if self.path == "/version" else b""
        self.send_response(200 if body else 404)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


_proof_server = None


def setUpModule():
    global _proof_server
    import http.server
    _proof_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _ProofServer)
    threading.Thread(target=_proof_server.serve_forever, daemon=True).start()
    os.environ["PROOF_SERVER_URL"] = "http://127.0.0.1:%d" % _proof_server.server_address[1]


def tearDownModule():
    _proof_server.shutdown()
    os.environ.pop("PROOF_SERVER_URL", None)


def closed_port():
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def snapshot(address=ADDRESS, network="preprod"):
    coin = {"utxo": {"value": "5000000", "type": "0" * 64, "intentHash": "ab" * 32, "outputNo": 0}}
    return {"networkId": network, "publicKey": {"address": address}, "state": {"availableUtxos": [coin], "pendingUtxos": []}}


class GoalBase(unittest.TestCase):
    """Two linked helpers over a relay; the goals' tests subclass it (each test class runs only its own tests)."""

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
        saved_rest, oh.RETRY_REST = oh.RETRY_REST, (0, 0)  # read-only steps retry at once here
        self.addCleanup(setattr, oh, "RETRY_REST", saved_rest)

    def tearDown(self):
        self.relay.stop.set()
        self.cold_link.stop()
        self.hot_link.stop()
        for fd in (self.m1, self.s1, self.m2, self.s2):
            os.close(fd)
        os.chdir(self.cwd)
        os.environ.clear()
        os.environ.update(self.saved_env)
        oc.FILE_SECRETS.clear()  # what a --secrets test loaded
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

    def run_both(self, cold_fn, confirm_submit=False, ask=None, recipient=None):
        hot = oh.Hot(self.hot_link, self.hot_dir, dist=FAKE, confirm_submit=confirm_submit, ask=ask or (lambda q: "SUBMIT"),
                     echo=self.hot_said.append, recipient=recipient)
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

    def no_hot(self, fn):
        """A cold goal that must stop before the hot side is contacted."""
        with self.assertRaises(oc.Stop) as c:
            fn()
        with self.assertRaises(ol.LinkError, msg="the hot side was contacted"):
            self.hot_link.wait_hello(1.5)
        self.assertFalse(os.path.exists(os.path.join(self.cold_dir, "optical-sessions")))
        return str(c.exception)

    def listed(self):
        with open(os.path.join(self.hot_dir, "cold-shielded-txs.txt"), "w") as f:
            f.write("# a payment to the cold shielded address\n" + "12" * 32 + "\n")

    def sessions(self, where):
        root = os.path.join(where, "optical" if where == self.hot_dir else "optical-sessions")
        (only,) = os.listdir(root)
        return os.path.join(root, only)


class GoalTest(GoalBase):
    def test_status_brings_the_snapshot_and_shows_the_balance(self):
        folder = self.run_both(lambda: self.cold().status())
        self.assertEqual(json.loads(slurp(os.path.join(folder, oc.SNAPSHOT))), snapshot())
        self.assertIn("  NIGHT 5.000000  ", self.cold_said)
        self.assertTrue(any("Session" in s and "done" in s for s in self.hot_said), self.hot_said)
        # A line of asterisks closes the session in the hot log, after its last line.
        done = max(i for i, s in enumerate(self.hot_said) if "Session" in s and "done" in s)
        self.assertTrue(any(set(s) == {"*"} and len(s) >= 20 for s in self.hot_said[done:]), self.hot_said[done:])

    def test_a_transfer_goes_through_with_send_on_the_cold_side(self):
        receipt = self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        self.assertEqual(receipt, {"result": "submitted", "tx": "00" + "ab" * 32})
        self.assertTrue(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))
        hot_session, cold_session = self.sessions(self.hot_dir), self.sessions(self.cold_dir)
        self.assertEqual(slurp(os.path.join(hot_session, "tx.hex")), slurp(os.path.join(cold_session, "tx.hex")))
        self.assertEqual(json.loads(slurp(os.path.join(cold_session, "receipt.json")))["result"], "submitted")
        self.assertTrue(any("answered SUBMIT" in s for s in self.hot_said))
        self.assertTrue(any(s.startswith("SUBMITTED: transaction 00" + "ab" * 32) for s in self.cold_said), self.cold_said)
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

    def test_a_shielded_transfer_goes_through(self):
        self.listed()
        token = "af" * 32
        receipt = self.run_both(lambda: self.cold("SEND").shielded(SHIELDED_TO, "5", token))
        self.assertEqual(receipt["result"], "submitted")
        hot_session, cold_session = self.sessions(self.hot_dir), self.sessions(self.cold_dir)
        self.assertEqual(slurp(os.path.join(hot_session, "cold-zswap.feed.json")), slurp(os.path.join(cold_session, "cold-zswap.feed.json")))
        self.assertEqual(slurp(os.path.join(hot_session, "tx.hex")), slurp(os.path.join(cold_session, "tx.hex")))
        self.assertTrue(any("Listed transactions: 1" in s for s in self.hot_said), self.hot_said)
        self.assertFalse(os.path.exists(os.path.join(hot_session, "cold-public.json")), "a shielded spend needs no public key")

    def test_an_unreachable_proof_server_stops_the_goal_before_the_cold_side_builds(self):
        saved = os.environ["PROOF_SERVER_URL"]
        os.environ["PROOF_SERVER_URL"] = "http://127.0.0.1:%d" % closed_port()
        self.addCleanup(os.environ.__setitem__, "PROOF_SERVER_URL", saved)
        with self.assertRaises(ol.Aborted) as c:
            self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        self.assertIn("hot-failed", str(c.exception))
        # The reason reaches the cold side as the hot side's last event, before the abort.
        self.assertTrue(any("proof server is not reachable" in s and "could not connect" in s for s in self.cold_said), self.cold_said)
        self.assertTrue(any(set(s) == {"*"} for s in self.hot_said), "a stopped session is closed by the divider too")
        # Nothing was built or signed: no snapshot was asked for, no tx.hex exists on either side.
        for root in (self.hot_dir, self.cold_dir):
            for dirpath, _, files in os.walk(root):
                self.assertNotIn("tx.hex", files, dirpath)
        self.assertFalse(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))

    def test_a_reachable_proof_server_is_named_with_its_version(self):
        self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        self.assertIn("Proof server: reachable (version 9.0.2).", self.hot_said)

    def test_without_a_transaction_list_the_hot_side_says_so(self):
        with self.assertRaises(ol.Aborted):
            self.run_both(lambda: self.cold("SEND").shielded(SHIELDED_TO, "5", "af" * 32))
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
            self.cold("SEND").shielded(SHIELDED_TO, "5", "af" * 32)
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
        to = OTHER
        receipt = self.run_both(lambda: self.cold("SEND").redeem("1000000", to))
        self.assertEqual(receipt["result"], "submitted")
        cold_session = self.sessions(self.cold_dir)
        self.assertEqual(sorted(os.listdir(cold_session)), ["cold-contract.feed.json", "cold-zswap.feed.json", "receipt.json", "tx.hex"])
        self.assertFalse(os.path.exists(os.path.join(self.sessions(self.hot_dir), "cold-public.json")))
        args = json.loads(slurp(os.path.join(self.cold_dir, "fake-cold-args.json")))
        self.assertEqual(args[:2], ["1000000", to])
        self.assertEqual(args[2::2], ["--feed", "--zswap-feed", "--out"])

    def flaky_feed(self, fails):
        os.environ["FAKE_FEED_FAIL"] = "%s:%d" % (os.path.join(self.tmp.name, "feed-tries"), fails)

    def test_a_read_only_step_that_fails_is_tried_again(self):
        self.listed()
        self.flaky_feed(2)
        receipt = self.run_both(lambda: self.cold("SEND").redeem("1000000", OTHER))
        self.assertEqual(receipt["result"], "submitted")
        said = "\n".join(self.hot_said)
        self.assertIn("hot-contract-feed failed (try 1 of 3)", said)
        self.assertIn("hot-contract-feed failed (try 2 of 3)", said)
        self.assertIn("HTTP 502 Bad Gateway", said, "the script's own reason is passed on")
        self.assertTrue(any("hot retry: hot-contract-feed failed (try 1 of 3)" in s for s in self.cold_said), self.cold_said)

    def test_three_failures_stop_with_the_reason_on_the_cold_side(self):
        self.listed()
        self.flaky_feed(3)
        c = self.cold("SEND")
        with self.assertRaises(ol.Aborted) as e:
            self.run_both(lambda: c.redeem("1000000", OTHER))
        self.assertFalse(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))
        cold = self.cold_link.on_event.__self__
        line = cold.stopped(e.exception)
        self.assertTrue(line.startswith("the hot side stopped: after 3 tries, hot-contract-feed failed:"), line)
        self.assertIn("HTTP 502", line)

    def test_a_redeem_declined_sends_nothing(self):
        self.listed()
        with self.assertRaises(oc.Stop):
            self.run_both(lambda: self.cold("no").redeem("1000000"))
        self.assertFalse(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))


class G4Test(GoalBase):
    """Time and wallet checks (OPTICAL-DESIGN.md, G4). A clean relay: progress events are not resent, so on a lossy
    line one may be missed (the goals do not depend on them; these tests look at them)."""

    def setUp(self):
        super().setUp()
        self.relay.loss = self.relay.damage = self.relay.dup = 0.0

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


class G5Test(GoalBase):
    """The address book and the recipient from the hot side (OPTICAL-DESIGN.md, G5), with the stand-in
    cold-address-book (the real one's sealing is tested in tests/addressbook.test.ts). A clean relay, as G4's."""

    def setUp(self):
        super().setUp()
        self.relay.loss = self.relay.damage = self.relay.dup = 0.0
        self.log = os.path.join(self.tmp.name, "book.log")
        os.environ["FAKE_BOOK_LOG"] = self.log

    def offline(self, answers=""):
        """A Cold for the book commands: no link."""
        return oc.Cold(None, dist=FAKE, stdin=self.answer(answers), say=self.cold_said.append)

    def book(self):
        return oc.Cold(None, dist=FAKE, say=lambda s: None).read_book()

    def add(self, name, address, network="preprod"):
        self.offline("ADD").address_add(name, address, network)

    def test_an_address_is_added_listed_and_removed(self):
        self.add("bob", RECIPIENT)
        self.assertEqual(oc.book_lookup(self.book(), "bob", "midnight-preprod", "unshielded"), RECIPIENT)
        self.assertEqual(self.book()["entries"]["bob"]["midnight-preprod"]["unshielded"]["from"], "typed")
        self.assertTrue(any("in groups: " in s for s in self.cold_said))
        self.add("bob", CARDANO_TO)  # the same name, another chain
        self.assertIn("cardano-preprod", self.book()["entries"]["bob"])
        self.offline().address_list("preprod")
        self.assertTrue(any(RECIPIENT in s and "unshielded" in s for s in self.cold_said), self.cold_said)
        self.offline("REMOVE").address_remove("bob", "preprod")
        self.assertEqual(self.book()["entries"], {})

    def test_a_name_with_no_book_at_that_path_names_the_path(self):
        """A mistyped --book (adress-book.enc) is not an empty book: a name, a listing or a removal stops on the path."""
        self.add("bob", RECIPIENT)
        self.add("bob", CARDANO_TO)
        for run in (lambda c: c.recipient("bob", "unshielded", "preprod"), lambda c: c.cardano_recipient("bob"),
                    lambda c: c.address_list(), lambda c: c.address_remove("bob")):
            c = self.offline("REMOVE")
            c.book_path = "adress-book.enc"
            with self.assertRaises(oc.Stop) as e:
                run(c)
            self.assertIn("no address book at adress-book.enc: check --book", str(e.exception))
        c = self.offline()
        self.assertEqual(c.cardano_recipient("bob"), CARDANO_TO)  # the right path still finds it
        with self.assertRaises(oc.Stop) as e:
            c.cardano_recipient("carol")
        self.assertIn("in the address book %s" % oc.BOOK, str(e.exception))

    def test_nothing_is_added_without_add(self):
        with self.assertRaises(oc.Stop):
            self.offline("yes").address_add("bob", RECIPIENT, "preprod")
        self.assertFalse(os.path.exists(oc.BOOK))

    def test_the_network_must_agree_and_nothing_is_assumed(self):
        for address, network in ((RECIPIENT, "preview"), (RECIPIENT, "mainnet"), (CARDANO_TO, "mainnet"), (CARDANO_TO, "undeployed")):
            with self.assertRaises(oc.Stop, msg=(address[:12], network)):
                self.add("bob", address, network)
        self.add("bob", CARDANO_TO, "preview")  # only the person can tell preview from preprod for Cardano
        self.assertIn("cardano-preview", self.book()["entries"]["bob"])
        self.assertEqual(oc.main(["address-add", "carol", RECIPIENT, "--dist", FAKE]), 1)  # a typed address needs --network
        self.assertNotIn("carol", self.book()["entries"])

    def test_an_address_is_never_replaced_or_kept_under_two_names(self):
        self.add("bob", RECIPIENT)
        with self.assertRaises(oc.Stop) as c:
            self.add("bob", OTHER)
        self.assertIn("address-remove", str(c.exception))
        with self.assertRaises(oc.Stop) as c:
            self.add("carol", RECIPIENT)
        self.assertIn("already in the address book as bob", str(c.exception))

    def test_a_key_or_a_typo_is_refused(self):
        esk = ad.encode("mn_shield-esk_preprod", bytes(range(40)))
        with self.assertRaises(oc.Stop) as c:
            self.add("bob", esk)
        self.assertNotIn(esk, str(c.exception))
        self.assertIn("key", str(c.exception))
        typo = RECIPIENT[:-1] + ("q" if RECIPIENT[-1] != "q" else "p")
        with self.assertRaises(oc.Stop) as c:
            self.add("bob", typo)
        self.assertIn("checksum", str(c.exception))

    def derived(self, skipped=None):
        os.environ["RECIPIENT_MNEMONIC"] = "recipient-marker-77"  # allow-secret
        hrp = lambda kind, net: "mn_%s%s" % (kind, "" if net == "mainnet" else "_" + net)
        nets = {net: {"unshielded": ad.encode(hrp("addr", net), bytes(32)), "shielded": ad.encode(hrp("shield-addr", net), bytes(64)),
                      "dust": ad.encode(hrp("dust", net), bytes(9))} for net in ("preview", "preprod", "mainnet", "undeployed")}
        nets["preprod"]["cardano"] = ad.encode("addr_test", bytes([0x00]) + bytes(56), ad.BECH32)
        nets["mainnet"]["cardano"] = ad.encode("addr", bytes([0x01]) + bytes(56), ad.BECH32)
        if skipped:
            nets["cardanoSkipped"] = skipped
        os.environ["FAKE_DERIVED"] = json.dumps(nets)
        return nets

    def test_a_recipient_phrase_adds_every_address_on_every_network(self):
        nets = self.derived()
        self.add("bob", None, None)
        entry = self.book()["entries"]["bob"]
        # not undeployed; Cardano on preprod and mainnet
        self.assertEqual(sorted(entry), ["cardano-mainnet", "cardano-preprod", "midnight-mainnet", "midnight-preprod", "midnight-preview"])
        for net in ("preview", "preprod", "mainnet"):
            midnight = {k: v for k, v in nets[net].items() if k != "cardano"}
            self.assertEqual({k: v["address"] for k, v in entry["midnight-" + net].items()}, midnight)
        for net in ("preprod", "mainnet"):
            self.assertEqual(entry["cardano-" + net]["address"]["address"], nets[net]["cardano"])
        self.assertIn("account 0 address 0", "\n".join(self.cold_said))
        self.assertEqual({v["from"] for p in entry.values() for v in p.values()}, {"phrase"})
        with open(self.log) as f:
            runs = f.read().split("\n")
        # derive gets the recipient's phrase and not the cold one; the book gets the cold one and not the recipient's
        self.assertIn("derive cold=no recipient=yes network=undefined", runs)
        self.assertTrue(all("recipient=no" in r for r in runs if r.startswith(("read", "write"))), runs)
        self.assertFalse(any("marker-77" in s for s in self.cold_said))

    def test_a_recipient_phrase_with_a_network_adds_only_that_one(self):
        self.derived()
        self.add("bob", None, "undeployed")
        self.assertEqual(sorted(self.book()["entries"]["bob"]), ["midnight-undeployed"])
        self.add("carol", None, "preprod")
        self.assertEqual(sorted(self.book()["entries"]["carol"]), ["cardano-preprod", "midnight-preprod"])

    def test_a_phrase_with_a_passphrase_gets_no_cardano_address(self):
        self.derived(skipped="RECIPIENT_PASSPHRASE is set: it is the Midnight wallet's passphrase")
        self.add("bob", None, None)
        self.assertEqual(sorted(self.book()["entries"]["bob"]), ["midnight-mainnet", "midnight-preprod", "midnight-preview"])
        said = "\n".join(self.cold_said)
        self.assertIn("No Cardano address from this phrase: RECIPIENT_PASSPHRASE is set", said)
        self.assertIn("address-add bob addr_test1", said)

    def test_a_wrong_cardano_address_from_derive_stops(self):
        nets = self.derived()
        nets["preprod"]["cardano"] = nets["mainnet"]["cardano"]  # a mainnet address given for preprod
        os.environ["FAKE_DERIVED"] = json.dumps(nets)
        with self.assertRaises(oc.Stop) as c:
            self.add("bob", None, None)
        self.assertIn("no Cardano preprod address", str(c.exception))
        self.assertNotIn("bob", self.book()["entries"])

    def test_a_book_of_another_wallet_is_not_used(self):
        self.add("bob", RECIPIENT)
        os.environ["COLD_MNEMONIC"] = "another-marker-77"  # allow-secret
        with self.assertRaises(oc.Stop) as c:
            self.book()
        self.assertIn("does not open with this phrase", str(c.exception))
        with self.assertRaises(oc.Stop):  # and is not written over
            self.add("carol", OTHER)

    def test_a_name_is_a_recipient(self):
        self.add("bob", RECIPIENT)
        receipt = self.run_both(lambda: self.cold("SEND").transfer("bob", "1000000"))
        self.assertEqual(receipt["result"], "submitted")
        self.assertIn("Recipient: bob, from the address book: " + RECIPIENT, self.cold_said)

    def passed(self):
        path = os.path.join(self.tmp.name, "args.log")
        return [json.loads(l) for l in slurp(path).decode().splitlines()] if os.path.exists(path) else []

    def test_the_name_goes_to_the_script_for_its_summary(self):
        os.environ["FAKE_ARGS_LOG"] = os.path.join(self.tmp.name, "args.log")
        self.add("bob", RECIPIENT)
        self.run_both(lambda: self.cold("SEND").transfer("bob", "1000000"))
        (args,) = self.passed()
        self.assertEqual(args[args.index("--name"):][:2], ["--name", "bob"])
        self.assertEqual(args[0], RECIPIENT, "the address is still what the script gets")

    def test_an_address_not_in_the_book_goes_without_a_name(self):
        os.environ["FAKE_ARGS_LOG"] = os.path.join(self.tmp.name, "args.log")
        self.add("bob", OTHER)
        self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        (args,) = self.passed()
        self.assertNotIn("--name", args)

    def test_an_unknown_name_or_a_wrong_kind_stops_before_the_hot_side(self):
        self.assertIn("no address book at", self.no_hot(lambda: self.cold("SEND").transfer("carol", "1000000")))
        self.add("bob", RECIPIENT)  # a book, without carol
        self.assertIn("no 'carol'", self.no_hot(lambda: self.cold("SEND").transfer("carol", "1000000")))
        self.assertIn("shielded", self.no_hot(lambda: self.cold("SEND").transfer(SHIELDED_TO, "1000000")))

    def test_a_typed_address_in_the_book_shows_its_name(self):
        self.add("bob", RECIPIENT)
        self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        self.assertIn("Recipient: %s (in the address book as bob)" % RECIPIENT, self.cold_said)

    def test_a_known_recipient_from_the_hot_side_shows_its_name(self):
        self.add("bob", RECIPIENT)
        receipt = self.run_both(lambda: self.cold("SEND").transfer(None, "1000000"), recipient=RECIPIENT)
        self.assertEqual(receipt["result"], "submitted")
        self.assertIn("Recipient from the hot machine: bob, in the address book: " + RECIPIENT, self.cold_said)
        self.assertTrue(any("asks for the recipient" in s for s in self.hot_said), self.hot_said)

    def test_a_new_recipient_from_the_hot_side_is_named_and_kept(self):
        receipt = self.run_both(lambda: self.cold("carol\nSEND").transfer(None, "1000000"), recipient=RECIPIENT)
        self.assertEqual(receipt["result"], "submitted")
        said = "\n".join(self.cold_said)
        self.assertIn("NEW ADDRESS, proposed by the hot machine", said)
        self.assertIn("not with the hot machine's screen", said)
        self.assertEqual(self.book()["entries"]["carol"]["midnight-preprod"]["unshielded"]["from"], "hot")

    def test_a_new_recipient_can_be_used_once(self):
        receipt = self.run_both(lambda: self.cold("once\nSEND").transfer(None, "1000000"), recipient=RECIPIENT)
        self.assertEqual(receipt["result"], "submitted")
        self.assertFalse(os.path.exists(oc.BOOK))

    def test_a_refused_recipient_ends_the_session_with_nothing_signed(self):
        with self.assertRaises(oc.Stop):
            self.run_both(lambda: self.cold("\nSEND").transfer(None, "1000000"), recipient=RECIPIENT)
        self.assertFalse(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))
        self.assertFalse(os.path.exists(os.path.join(self.sessions(self.cold_dir), "tx.hex")))

    def test_the_hot_side_asks_on_its_terminal_and_refuses_the_wrong_kind(self):
        asked = []

        def ask(q):
            asked.append(q)
            if "recipient" not in q:
                return "SUBMIT"
            return SHIELDED_TO if len(asked) == 1 else RECIPIENT  # first the wrong kind, then the right one
        receipt = self.run_both(lambda: self.cold("once\nSEND").transfer(None, "1000000"), ask=ask)
        self.assertEqual(receipt["result"], "submitted")
        self.assertEqual(len([q for q in asked if "recipient" in q]), 2)
        self.assertTrue(any("Recipient refused" in s for s in self.hot_said), self.hot_said)

    def test_a_shielded_recipient_from_the_hot_side(self):
        self.listed()
        receipt = self.run_both(lambda: self.cold("once\nSEND").shielded(None, "5", "af" * 32), recipient=SHIELDED_TO)
        self.assertEqual(receipt["result"], "submitted")

    def test_a_hostile_hot_side_cannot_slip_in_another_network(self):
        heard = {}

        def hostile_hot():
            self.hot_link.wait_hello(20)
            try:
                self.hot_link.send("recipient", json.dumps({"kind": "unshielded", "address": ad.encode("mn_addr_preview", bytes(32))}).encode())
                self.hot_link.receive({"pubkey"})
            except ol.Aborted as e:
                heard["abort"] = str(e)
        t = threading.Thread(target=hostile_hot, daemon=True)
        t.start()
        with self.assertRaises(oc.Stop) as c:
            self.cold("once\nSEND").transfer(None, "1000000")
        t.join(20)
        self.assertIn("midnight-preview", str(c.exception))
        self.assertIn("bad-recipient", heard.get("abort", ""))


class G9SecretsTest(GoalBase):
    """--secrets <file> (OPTICAL-DESIGN.md, G9): the goal reads the named lines itself; nothing is exported, each script
    gets only its own phrase, the hot share and unknown names are refused, and no value is ever printed."""

    NAMES = ("COLD_MNEMONIC", "COLD_CARDANO_MNEMONIC", "COLD_CARDANO_PASSPHRASE", "BRIDGE_OPERATOR_MNEMONIC")

    def write(self, text, mode=0o600):
        path = os.path.join(self.tmp.name, "cold.env")
        with open(path, "w") as f:
            f.write(text)
        os.chmod(path, mode)
        return path

    def load(self, text, mode=0o600):
        said = []
        oc.load_secrets(self.write(text, mode), say=said.append)
        return said

    def refused(self, text):
        with self.assertRaises(oc.Stop) as c:
            self.load(text)
        self.assertNotIn("marker-77", str(c.exception), "a secret was shown")
        return str(c.exception)

    def setUp(self):
        super().setUp()
        for n in self.NAMES:
            os.environ.pop(n, None)

    def test_each_script_gets_only_its_own_and_nothing_is_exported(self):
        said = self.load("# made at boot\nCOLD_MNEMONIC=cold-marker-77\nexport COLD_CARDANO_MNEMONIC='cardano-marker-77'\n"  # allow-secret
                         "COLD_CARDANO_PASSPHRASE= pass marker-77 \nBRIDGE_OPERATOR_MNEMONIC=\"operator-marker-77\"\n")  # allow-secret
        self.assertEqual(said, ["Secrets from %s: BRIDGE_OPERATOR_MNEMONIC, COLD_CARDANO_MNEMONIC, COLD_CARDANO_PASSPHRASE, "
                                "COLD_MNEMONIC (read here, never exported; each script gets only its own)." % os.path.join(self.tmp.name, "cold.env")])
        for n in self.NAMES:
            self.assertNotIn(n, os.environ, "exported")
        c = oc.Cold(None, dist=FAKE)
        cold, cardano, operator = c.cold_env(), c.cardano_env(), c.operator_env()
        self.assertEqual(cold["COLD_MNEMONIC"], "cold-marker-77")  # allow-secret
        self.assertEqual([n for n in self.NAMES if n in cold], ["COLD_MNEMONIC"])
        self.assertEqual(cardano["COLD_CARDANO_MNEMONIC"], "cardano-marker-77")  # allow-secret: quotes taken off
        self.assertEqual(cardano["COLD_CARDANO_PASSPHRASE"], " pass marker-77 ", "a passphrase keeps its spaces")  # allow-secret
        self.assertEqual([n for n in self.NAMES if n in cardano], ["COLD_CARDANO_MNEMONIC", "COLD_CARDANO_PASSPHRASE"])
        self.assertEqual([n for n in self.NAMES if n in operator], ["BRIDGE_OPERATOR_MNEMONIC"])
        self.assertEqual([n for n in self.NAMES if n in oc.only_env(())], [])

    def test_a_transfer_with_the_phrase_from_the_file_only(self):
        self.load("COLD_MNEMONIC=cold-marker-77\r\n")  # allow-secret: a CRLF line too
        receipt = self.run_both(lambda: self.cold("SEND").transfer(RECIPIENT, "1000000"))
        self.assertEqual(receipt["result"], "submitted")
        self.assertIn("Wallet (from COLD_MNEMONIC in %s), network preprod:" % os.path.join(self.tmp.name, "cold.env"), self.cold_said)
        for said in (self.hot_said, self.cold_said):
            self.assertFalse(any("marker-77" in x for x in said), "a secret was printed")

    def test_refusals_name_the_line_never_the_value(self):
        self.assertIn("hot share", self.refused("COLD_MNEMONIC=cold-marker-77\nBRIDGE_HOT_MNEMONIC=hot-marker-77\n"))  # allow-secret
        self.assertIn("SPONSOR_MNEMONIC is not a name", self.refused("SPONSOR_MNEMONIC=sponsor-marker-77\n"))  # allow-secret
        self.assertIn("RECIPIENT_MNEMONIC is not a name", self.refused("RECIPIENT_MNEMONIC=r-marker-77\n"))  # allow-secret
        self.assertIn("line 2: COLD_MNEMONIC is given twice", self.refused("COLD_MNEMONIC=a-marker-77\nCOLD_MNEMONIC=b-marker-77\n"))  # allow-secret
        self.assertIn("line 1: not NAME=value", self.refused("word marker-77 word\n"))
        os.environ["COLD_MNEMONIC"] = "env-marker-77"  # allow-secret
        self.assertIn("set both in this terminal and in", self.refused("COLD_MNEMONIC=file-marker-77\n"))  # allow-secret
        self.assertEqual(oc.FILE_SECRETS, {}, "nothing is kept from a refused file")

    def test_warnings_and_empty_values(self):
        said = self.load("COLD_MNEMONIC=cold-marker-77\nCOLD_PASSPHRASE=\n", mode=0o644)  # allow-secret
        self.assertTrue(any("can be read by others: chmod 600" in x for x in said), said)
        self.assertNotIn("COLD_PASSPHRASE", oc.FILE_SECRETS, "an empty value is not set")
        inside = tempfile.NamedTemporaryFile("w", dir=oc.REPO, suffix=".env", delete=False)
        self.addCleanup(os.remove, inside.name)
        inside.write("COLD_MNEMONIC=cold-marker-77\n")  # allow-secret
        inside.close()
        os.chmod(inside.name, 0o600)
        said = []
        oc.load_secrets(inside.name, say=said.append)
        self.assertTrue(any("inside the bundle folder" in x for x in said), said)
        with self.assertRaises(oc.Stop):
            oc.load_secrets(os.path.join(self.tmp.name, "missing.env"))

    def test_the_cardano_passphrase_reaches_cardano_sign_only(self):
        os.environ["COLD_CARDANO_PASSPHRASE"] = "pass-marker-77"  # allow-secret
        c = oc.Cold(None, dist=FAKE)
        self.assertIn("COLD_CARDANO_PASSPHRASE", c.cardano_env())
        for env in (c.cold_env(), c.operator_env(), oc.only_env(oc.RECIPIENT_NAMES)):
            self.assertNotIn("COLD_CARDANO_PASSPHRASE", env)


class G6AdaTest(GoalBase):
    """The ada goal (OPTICAL-DESIGN.md, G6): a Cardano preprod transfer the cold side asks for, built hot, signed cold
    with SIGN, submitted hot. Stand-ins for cardano-build, cardano-sign and cardano-submit. A clean relay."""

    def setUp(self):
        super().setUp()
        self.relay.loss = self.relay.damage = self.relay.dup = 0.0
        self.log = os.path.join(self.tmp.name, "sign.log")
        os.environ.update(COLD_CARDANO_MNEMONIC="cardano-marker-77", FAKE_CARDANO_ADDRESS=CARDANO_ME,  # allow-secret
                          FAKE_SIGN_LOG=self.log)

    def submitted(self):
        return os.path.exists(os.path.join(self.hot_dir, "optical")) and os.path.exists(
            os.path.join(self.sessions(self.hot_dir), "fake-cardano-submitted"))

    def test_an_ada_transfer_goes_through_with_share_and_sign(self):
        receipt = self.run_both(lambda: self.cold("SHARE\nSIGN").ada(CARDANO_TO, "2.5"))
        self.assertEqual(receipt["result"], "submitted", receipt)
        self.assertEqual(receipt["tx"], "cd" * 32)
        self.assertTrue(self.submitted())
        self.assertEqual(json.loads(slurp("cold-cardano.json"))["address"], CARDANO_ME)
        hot_session, cold_session = self.sessions(self.hot_dir), self.sessions(self.cold_dir)
        self.assertEqual(slurp(os.path.join(hot_session, oh.WITNESS)), slurp(os.path.join(cold_session, oc.WITNESS)))
        self.assertTrue(any('"--from", "%s", "--to", "%s", "--ada", "2.5"' % (CARDANO_ME, CARDANO_TO) in s.replace(",\"", ", \"")
                            or ('"--ada","2.5"' in s and CARDANO_TO in s) for s in self.hot_said), self.hot_said)
        self.assertTrue(any("cold side's SIGN is the consent" in s for s in self.hot_said), self.hot_said)
        self.assertTrue(any(s.startswith("SUBMITTED: transaction " + "cd" * 32) for s in self.cold_said), self.cold_said)
        # cardano-sign got the Cardano phrase and not the Midnight one; no sponsor was needed.
        self.assertEqual(slurp(self.log).decode().split("\n")[:2], ["cardano=yes cold=no recipient=no"] * 2)
        self.assertFalse(any("sponsor" in s.lower() for s in self.hot_said), self.hot_said)
        for said in (self.hot_said, self.cold_said):
            self.assertFalse(any("marker-77" in s for s in said), "a secret was printed")

    def test_a_message_goes_to_cardano_build_and_cardano_sign_checks_it(self):
        os.environ["FAKE_ARGS_LOG"] = os.path.join(self.tmp.name, "args.log")
        text = "--to looks like an option: thanks for the stream! \u2615"
        receipt = self.run_both(lambda: self.cold("SHARE\nSIGN").ada(CARDANO_TO, "2", text))
        self.assertEqual(receipt["result"], "submitted", receipt)
        unsigned = json.loads(slurp(os.path.join(self.sessions(self.hot_dir), oh.UNSIGNED)))
        self.assertEqual(unsigned["fake"]["message"], text)
        self.assertEqual(unsigned["fake"]["to"], CARDANO_TO)
        signed = [a for a in (json.loads(l) for l in slurp(os.environ["FAKE_ARGS_LOG"]).decode().splitlines()) if "--expect-to" in a]
        self.assertEqual(signed[0][signed[0].index("--expect-message"):][:2], ["--expect-message", text])
        self.assertTrue(any("public and permanent" in s for s in self.cold_said), self.cold_said)
        self.assertTrue(any("With the message (public)" in s for s in self.hot_said), self.hot_said)

    def test_an_encrypted_message_crosses_as_ciphertext_only(self):
        os.environ["FAKE_ARGS_LOG"] = os.path.join(self.tmp.name, "args.log")
        os.environ["FAKE_MESSAGE_LOG"] = os.path.join(self.tmp.name, "message.log")
        os.environ["MESSAGE_PASSPHRASE"] = "message-marker-77"  # allow-secret
        try:
            text = "for your eyes only"
            receipt = self.run_both(lambda: self.cold("SHARE\nSIGN").ada(CARDANO_TO, "2", text, "preprod", True))
        finally:
            del os.environ["MESSAGE_PASSPHRASE"]
        self.assertEqual(receipt["result"], "submitted", receipt)
        hot_session = self.sessions(self.hot_dir)
        unsigned = json.loads(slurp(os.path.join(hot_session, oh.UNSIGNED)))
        self.assertTrue(unsigned["fake"]["encrypted"].startswith("U2FsdGVkX1"))
        self.assertIsNone(unsigned["fake"].get("message"))
        signed = [a for a in (json.loads(l) for l in slurp(os.environ["FAKE_ARGS_LOG"]).decode().splitlines()) if "--expect-to" in a]
        self.assertEqual(signed[0][signed[0].index("--expect-encrypted-message") + 1], unsigned["fake"]["encrypted"])
        self.assertNotIn("--expect-message", signed[0])
        # The text and the passphrase never reached the hot side or another script; only cardano-message got the passphrase.
        for root, _, files in os.walk(self.hot_dir):
            for f in files:
                data = slurp(os.path.join(root, f))
                self.assertNotIn(text.encode(), data, f)
                self.assertNotIn(b"marker-77", data, f)
        for said in (self.hot_said, self.cold_said):
            self.assertFalse(any(text in s or "marker-77" in s for s in said), said)
        self.assertEqual(slurp(os.environ["FAKE_MESSAGE_LOG"]).decode().splitlines(), ["passphrase=yes cardano=no cold=no"])
        self.assertTrue(all(l.startswith("cardano=yes") for l in slurp(self.log).decode().splitlines()), "cardano-sign never got it")

    def test_a_typed_passphrase_must_match_and_is_asked_before_the_session(self):
        os.environ.pop("MESSAGE_PASSPHRASE", None)
        typed = iter(["throwaway-typed-1", "throwaway-typed-2"])  # allow-secret
        old = oc.getpass.getpass
        oc.getpass.getpass = lambda prompt="": next(typed)
        try:
            self.assertIn("differ", self.no_hot(lambda: self.cold("SHARE").ada(CARDANO_TO, "2", "hi", "preprod", True)))
            os.environ["FAKE_MESSAGE_LOG"] = os.path.join(self.tmp.name, "message.log")
            typed = iter(["throwaway-typed-1"] * 2)  # allow-secret
            receipt = self.run_both(lambda: self.cold("SIGN").ada(CARDANO_TO, "2", "hi", "preprod", True))
        finally:
            oc.getpass.getpass = old
        self.assertEqual(receipt["result"], "submitted", receipt)
        self.assertEqual(slurp(os.environ["FAKE_MESSAGE_LOG"]).decode().splitlines(), ["passphrase=yes cardano=no cold=no"])
        for said in (self.hot_said, self.cold_said):
            self.assertFalse(any("throwaway-typed" in s for s in said), said)

    def test_encrypt_needs_a_message(self):
        self.assertIn("--encrypt", self.no_hot(lambda: self.cold("SHARE").ada(CARDANO_TO, "2", None, "preprod", True)))

    def test_a_hot_side_that_changes_or_adds_a_message_is_refused(self):
        os.environ["FAKE_CARDANO_MESSAGE"] = "send more to addr_test1..."
        try:
            for message in ("thanks!", None):
                with self.assertRaises(oc.Stop):
                    self.run_both(lambda: self.cold("SHARE\nSIGN").ada(CARDANO_TO, "2", message))
                os.remove("cold-cardano.json")
            root = os.path.join(self.hot_dir, "optical")
            self.assertEqual(len(os.listdir(root)), 2)
            self.assertFalse(any(os.path.exists(os.path.join(root, d, "fake-cardano-submitted")) for d in os.listdir(root)))
        finally:
            del os.environ["FAKE_CARDANO_MESSAGE"]

    def test_a_bad_message_stops_before_the_hot_side(self):
        for message in ("", " padded", "two\nlines", "bidi \u202e mark", "x" * 1025, "\u00e9" * 513):
            self.assertIn("--message", self.no_hot(lambda: self.cold("SHARE").ada(CARDANO_TO, "2", message)), repr(message))

    def test_without_sign_nothing_is_submitted(self):
        with self.assertRaises(oc.Stop):
            self.run_both(lambda: self.cold("SHARE\nno").ada(CARDANO_TO, "2"))
        self.assertFalse(self.submitted())
        self.assertFalse(os.path.exists(os.path.join(self.sessions(self.hot_dir), oh.WITNESS)))

    def test_a_hot_side_that_builds_another_payment_is_refused(self):
        os.environ["FAKE_CARDANO_TO"] = CARDANO_OTHER
        with self.assertRaises(oc.Stop):
            self.run_both(lambda: self.cold("SHARE\nSIGN").ada(CARDANO_TO, "2"))
        self.assertFalse(self.submitted())

    def test_a_cardano_address_of_another_wallet_stops_before_the_hot_side(self):
        with open("cold-cardano.json", "w") as f:
            json.dump({"kind": "cardano-public", "network": "preprod", "address": CARDANO_OTHER}, f)
        self.assertIn("is for %s" % CARDANO_OTHER, self.no_hot(lambda: self.cold("SIGN").ada(CARDANO_TO, "2")))

    def test_an_ada_transfer_to_a_byron_address_goes_through_as_written(self):
        os.environ["FAKE_ARGS_LOG"] = os.path.join(self.tmp.name, "args.log")
        byron = "KjgoiXJS2co4oo43KBxjT5bmAAuVRERo3GpRd2WoL9CbYJNgLpSndzkJrXe3vzNskzYSWa4XB12EDCGxpa1zyruTcz2Vzn3Q1onY8CbgN4xU"  # test network
        # a mainnet Byron address is not a preprod recipient
        self.assertIn("mainnet", self.no_hot(lambda: self.cold("SHARE").ada(
            "DdzFFzCqrhsdnFjRQTso8EfpY4HcwsHCRyxhwE2aTzJGVBeLyGPdfnuwSqJ2CSX2HNiytrbfV6uazpnt7GcDXLmNt9tHPsSBZCZ2Ungk", "2")))
        receipt = self.run_both(lambda: self.cold("SIGN").ada(byron, "2", "a tip"))  # cold-cardano.json saved above
        self.assertEqual(receipt["result"], "submitted", receipt)
        self.assertEqual(json.loads(slurp(os.path.join(self.sessions(self.hot_dir), oh.UNSIGNED)))["fake"]["to"], byron)
        signed = [a for a in (json.loads(l) for l in slurp(os.environ["FAKE_ARGS_LOG"]).decode().splitlines()) if "--expect-to" in a]
        self.assertEqual(signed[0][signed[0].index("--expect-to"):][:2], ["--expect-to", byron])  # Base58 keeps its case

    def test_a_mainnet_transfer_needs_allow_mainnet_on_both_sides(self):
        me = ad.encode("addr", bytes([0x61]) + bytes(range(5, 33)), ad.BECH32)
        byron = "DdzFFzCqrhsdnFjRQTso8EfpY4HcwsHCRyxhwE2aTzJGVBeLyGPdfnuwSqJ2CSX2HNiytrbfV6uazpnt7GcDXLmNt9tHPsSBZCZ2Ungk"
        os.environ["FAKE_CARDANO_ADDRESS"] = me
        os.environ.pop("ALLOW_MAINNET", None)
        self.assertIn("ALLOW_MAINNET=1", self.no_hot(lambda: self.cold("SHARE\nSIGN").ada(byron, "2", None, "mainnet")))
        self.assertIn("not preprod", self.no_hot(lambda: self.cold("SHARE\nSIGN").ada(byron, "2")))  # mainnet address, preprod goal
        os.remove("cold-cardano.json")  # saved for preprod by that run's SHARE
        os.environ["ALLOW_MAINNET"] = "1"
        try:
            receipt = self.run_both(lambda: self.cold("SHARE\nSIGN").ada(byron, "2", "thanks", "mainnet"))
            self.assertEqual(receipt["result"], "submitted", receipt)
            self.assertEqual(receipt["chain"], "cardano-mainnet")
            self.assertEqual(json.loads(slurp("cold-cardano.json"))["network"], "mainnet")
            self.assertTrue(any("on Cardano mainnet" in s for s in self.hot_said), self.hot_said)
        finally:
            del os.environ["ALLOW_MAINNET"]

    def test_without_share_nothing_is_saved_or_sent(self):
        self.no_hot(lambda: self.cold("no").ada(CARDANO_TO, "2"))
        self.assertFalse(os.path.exists("cold-cardano.json"))

    def test_bad_requests_stop_before_the_hot_side(self):
        del os.environ["COLD_CARDANO_MNEMONIC"]
        self.assertIn("COLD_CARDANO_MNEMONIC is not set", self.no_hot(lambda: self.cold().ada(CARDANO_TO, "2")))
        os.environ["COLD_CARDANO_MNEMONIC"] = "cardano-marker-77"  # allow-secret
        for amount in ("0.5", "1.1234567", "abc", "-3"):
            self.assertIn("in ADA", self.no_hot(lambda: self.cold().ada(CARDANO_TO, amount)))
        self.assertIn("Midnight address", self.no_hot(lambda: self.cold("SHARE").ada(RECIPIENT, "2")))
        mainnet = ad.encode("addr", bytes([0x61]) + bytes(range(28)), ad.BECH32)
        self.assertIn("mainnet", self.no_hot(lambda: self.cold("SHARE").ada(mainnet, "2")))
        self.assertIn("own address", self.no_hot(lambda: self.cold("SHARE").ada(CARDANO_ME, "2")))

    def test_a_name_in_the_book_is_a_recipient(self):
        oc.Cold(None, dist=FAKE, stdin=self.answer("ADD"), say=self.cold_said.append).address_add("carol", CARDANO_TO, "preprod")
        receipt = self.run_both(lambda: self.cold("SHARE\nSIGN").ada("carol", "3"))
        self.assertEqual(receipt["result"], "submitted")
        self.assertIn("Recipient: carol, from the address book: %s" % CARDANO_TO, self.cold_said)

    def test_cardano_sign_gets_the_name_for_its_summary(self):
        os.environ["FAKE_ARGS_LOG"] = os.path.join(self.tmp.name, "args.log")
        oc.Cold(None, dist=FAKE, stdin=self.answer("ADD"), say=self.cold_said.append).address_add("carol", CARDANO_TO, "preprod")
        self.run_both(lambda: self.cold("SHARE\nSIGN").ada("carol", "3"))
        signed = [a for a in (json.loads(l) for l in slurp(os.environ["FAKE_ARGS_LOG"]).decode().splitlines()) if "--expect-to" in a]
        self.assertEqual(len(signed), 1)
        self.assertEqual(signed[0][signed[0].index("--name"):][:2], ["--name", "carol"])

    def test_the_panel_names_the_phrase_s_source_and_the_passphrase(self):
        self.assertIn("Cardano wallet (from COLD_CARDANO_MNEMONIC in this terminal; no passphrase), preprod:",
                      self.cold_said_after(lambda: self.cold("no").ada(CARDANO_TO, "2")))
        del os.environ["COLD_CARDANO_MNEMONIC"]
        path = os.path.join(self.tmp.name, "cold.env")
        with open(path, "w") as f:
            f.write("COLD_CARDANO_MNEMONIC=cardano-marker-77\nCOLD_CARDANO_PASSPHRASE=pass-marker-77\n")  # allow-secret
        os.chmod(path, 0o600)
        oc.load_secrets(path, say=lambda t: None)
        said = self.cold_said_after(lambda: self.cold("no").ada(CARDANO_TO, "2"))
        self.assertIn("Cardano wallet (from COLD_CARDANO_MNEMONIC in %s; passphrase set: the address depends on it), preprod:" % path, said)
        self.assertFalse(any("marker-77" in x for x in said), "a secret was printed")

    def cold_said_after(self, fn):
        self.cold_said.clear()
        self.no_hot(fn)
        return list(self.cold_said)

    def test_the_midnight_scripts_never_get_the_cardano_phrase(self):
        c = oc.Cold(None, dist=FAKE)
        self.assertNotIn("COLD_CARDANO_MNEMONIC", c.cold_env())
        self.assertIn("COLD_MNEMONIC", c.cold_env())
        self.assertNotIn("COLD_MNEMONIC", c.cardano_env())
        self.assertIn("COLD_CARDANO_MNEMONIC", c.cardano_env())


class BridgeBase(GoalBase):
    """The bridge's folders on both sides, over a clean relay, with stand-ins for the bridge's scripts (no tests here)."""

    CONFIG = {"kind": "bridge-config", "version": 1,
              "cardano": {"network": "preprod", "asset": "e6" * 28 + "0014df10745553444d", "lockAddress": CARDANO_OTHER, "hotShareKeyHashHex": "44" * 28,
                          "coldShareKeyHashHex": "33" * 28},
              "midnight": {"network": "preview", "contractAddress": "f6" * 32},
              "operator": {"commitmentHex": "11" * 32, "encryptionPublicKeyHex": "22" * 32}, "sizes": ["1000000", "10000000", "100000000"]}
    MINE = ad.encode("mn_shield-addr_preview", bytes(range(64)))

    def setUp(self):
        super().setUp()
        self.relay.loss = self.relay.damage = self.relay.dup = 0.0
        self.log = os.path.join(self.tmp.name, "sign.log")
        os.environ.update(MIDNIGHT_NETWORK="preview", BRIDGE_OPERATOR_MNEMONIC="operator-marker-77",  # allow-secret
                          BRIDGE_HOT_MNEMONIC="hotshare-marker-77", COLD_CARDANO_MNEMONIC="cardano-marker-77",  # allow-secret
                          FAKE_CARDANO_ADDRESS=CARDANO_ME, FAKE_SHIELDED=self.MINE, FAKE_SIGN_LOG=self.log)
        for d in (self.cold_dir, self.hot_dir):
            with open(os.path.join(d, "bridge-config.json"), "w") as f:
                json.dump(self.CONFIG, f)
        self.write_public("preview")
        with open("cold-cardano.json", "w") as f:
            json.dump({"kind": "cardano-public", "network": "preprod", "address": CARDANO_ME}, f)

    def run_bridge(self, cold_fn, bridge=True, **hot_settings):
        hot = oh.Hot(self.hot_link, self.hot_dir, dist=FAKE, ask=lambda q: "SUBMIT", echo=self.hot_said.append, bridge=bridge)
        for k, v in hot_settings.items():
            setattr(hot, k, v)
        t = threading.Thread(target=lambda: hot.session(self.hot_link.wait_hello(20)), daemon=True)
        t.start()
        try:
            return cold_fn()
        finally:
            t.join(30)
            if hot.sync is not None:
                hot.sync.wait()
            self.assertFalse(t.is_alive(), "the hot side did not finish its session")

    def logged(self):
        return slurp(self.log).decode().strip().split("\n") if os.path.exists(self.log) else []

    def hot_file(self, name):
        return os.path.exists(os.path.join(self.sessions(self.hot_dir), name))


class G6BridgeTest(BridgeBase):
    """The bridge goals (OPTICAL-DESIGN.md, G6): each gets only its own phrase, the hot side refuses them without
    --bridge, and a lock carries only the seal made cold."""

    def test_a_lock_carries_the_seal_made_cold_and_is_submitted(self):
        receipt = self.run_bridge(lambda: self.cold("SIGN").lock("10"))
        self.assertEqual(receipt["result"], "submitted", receipt)
        self.assertTrue(self.hot_file("fake-cardano-submitted"))
        self.assertIn("Mint to: this wallet's own shielded address, %s" % self.MINE, self.cold_said)
        self.assertTrue(any('"--sealed"' in s and '"--size","10"' in s for s in self.hot_said), self.hot_said)
        self.assertTrue(any(s.startswith("  lock address (2-of-2): " + CARDANO_OTHER) for s in self.cold_said), self.cold_said)
        # cardano-sign (--address, then the lock) got the Cardano phrase only.
        self.assertEqual(self.logged(), ["cardano=yes cold=no recipient=no"] * 2)

    def test_after_a_lock_the_helper_says_when_settle_can_mint_it(self):
        self.assertEqual(self.run_bridge(lambda: self.cold("SIGN").lock("10"))["result"], "submitted")
        self.assertIn("Next: the operator's settle mints it, once the lock is 10 blocks deep on Cardano: about 4 minutes from now "
                      "(a block every 20 s or so). A settle before then lists it as young and mints nothing.", self.cold_said)

    def test_a_lock_with_another_seal_is_refused(self):
        os.environ["FAKE_SEALED"] = "00" * 128
        with self.assertRaises(oc.Stop):
            self.run_bridge(lambda: self.cold("SIGN").lock("10"))
        self.assertFalse(self.hot_file("fake-cardano-submitted"))

    def test_a_lock_to_another_address(self):
        other = ad.encode("mn_shield-addr_preview", bytes(range(1, 65)))
        receipt = self.run_bridge(lambda: self.cold("SIGN").lock("1", other))
        self.assertEqual(receipt["result"], "submitted")
        self.assertTrue(any(other in s and "--to-shielded" in s for s in self.hot_said), self.hot_said)

    def test_a_lock_to_a_wrong_kind_or_network_stops_before_the_hot_side(self):
        for bad in (ad.encode("mn_shield-addr_preprod", bytes(range(64))), RECIPIENT):
            self.no_hot(lambda: self.cold("SIGN").lock("1", bad))

    def test_mint_with_the_operator_phrase_only(self):
        receipt = self.run_bridge(lambda: self.cold("SHARE\nMINT").mint())
        self.assertEqual(receipt, {"result": "submitted", "tx": "00" + "ab" * 32})
        self.assertEqual(self.logged(), ["bridge-mint operator=yes cold=no cardano=no network=preview"])
        self.assertTrue(any("cold side's MINT is the consent" in s for s in self.hot_said), self.hot_said)
        self.assertTrue(any("it asks for MINT there" in s for s in self.hot_said), self.hot_said)
        self.assertTrue(os.path.exists("bridge-operator.json"))
        self.assertTrue(self.hot_file("bridge-pending.json"))
        self.assertTrue(any('ARGS ["%s"]' % ("f6" * 32) in s for s in self.hot_said), "the feed is the bridge contract's")
        for said in (self.hot_said, self.cold_said):
            self.assertFalse(any("marker-77" in s for s in said), "a secret was printed")

    def test_without_mint_nothing_is_submitted(self):
        with self.assertRaises(oc.Stop):
            self.run_bridge(lambda: self.cold("SHARE\nno").mint())
        self.assertFalse(os.path.exists(os.path.join(self.hot_dir, "fake-submitted")))

    def test_another_operator_phrase_stops_before_the_hot_side(self):
        os.environ["FAKE_OPERATOR_OTHER"] = "1"
        self.assertIn("not this bridge's operator", self.no_hot(lambda: self.cold("SHARE\nMINT").mint()))

    def test_a_numbered_bridge_checks_the_operator_keys_of_its_number(self):
        config = dict(self.CONFIG, bridgeIndex=5, operator={"commitmentHex": "05" * 32, "encryptionPublicKeyHex": "22" * 32})
        with open("bridge-config.json", "w") as f:
            json.dump(config, f)
        receipt = self.run_bridge(lambda: self.cold("SHARE\nMINT").mint())
        self.assertEqual(receipt["result"], "submitted")
        with open("bridge-operator.json") as f:
            self.assertEqual(json.load(f)["bridgeIndex"], 5)

    def test_an_operator_file_saved_before_bridge_numbers_is_still_this_bridges(self):
        with open("bridge-operator.json", "w") as f:  # no bridgeIndex: bridge 0
            json.dump({"kind": "bridge-operator", "version": 1, "operatorCommitmentHex": "11" * 32,
                       "encryptionPublicKeyHex": "22" * 32, "coldShareKeyHashHex": "33" * 28}, f)
        self.assertEqual(self.run_bridge(lambda: self.cold("MINT").mint())["result"], "submitted")

    def test_a_bad_bridge_number_stops_before_the_hot_side(self):
        with open("bridge-config.json", "w") as f:
            json.dump(dict(self.CONFIG, bridgeIndex="1"), f)
        self.assertIn("no valid bridge number", self.no_hot(lambda: self.cold("SHARE\nMINT").mint()))

    def test_burn_with_the_wallet_phrase_only(self):
        self.listed()
        receipt = self.run_bridge(lambda: self.cold("BURN").burn("10", CARDANO_TO))
        self.assertEqual(receipt["result"], "submitted")
        self.assertEqual(self.logged(), ["bridge-burn operator=no cold=yes cardano=no network=preview"])

    def test_a_burn_to_a_byron_address_passes_it_to_bridge_burn_as_written(self):
        self.listed()
        byron = "KjgoiXJS2co4oo43KBxjT5bmAAuVRERo3GpRd2WoL9CbYJNgLpSndzkJrXe3vzNskzYSWa4XB12EDCGxpa1zyruTcz2Vzn3Q1onY8CbgN4xU"  # a test-network Byron address (protocol magic 1), for this preprod bridge
        receipt = self.run_bridge(lambda: self.cold("BURN").burn("10", byron))
        self.assertEqual(receipt["result"], "submitted")
        self.assertTrue(any(("Recipient: %s" % byron) in s for s in self.cold_said), self.cold_said)

    def test_payout_gets_the_hot_share_on_the_hot_side_only(self):
        with open("bridge-operator.json", "w") as f:
            json.dump({"kind": "bridge-operator", "version": 1, "operatorCommitmentHex": "11" * 32,
                       "encryptionPublicKeyHex": "22" * 32, "coldShareKeyHashHex": "33" * 28}, f)
        receipt = self.run_bridge(lambda: self.cold("PAY").payout())
        self.assertEqual(receipt["result"], "submitted", receipt)
        self.assertEqual(self.logged(), ["bridge-payout operator=yes cold=no cardano=no network=preview"])
        self.assertTrue(any("Hot share in the environment: yes" in s for s in self.hot_said), self.hot_said)
        self.assertTrue(self.hot_file("bridge-payout.json"))

    def test_mark_paid(self):
        receipt = self.run_bridge(lambda: self.cold("SHARE\nMARK").mark_paid())
        self.assertEqual(receipt["result"], "submitted")
        self.assertEqual(self.logged(), ["bridge-mark-paid operator=yes cold=no cardano=no network=preview"])

    def test_without_the_hot_share_the_payout_stops_on_the_hot_side(self):
        del os.environ["BRIDGE_HOT_MNEMONIC"]
        with self.assertRaises(ol.Aborted):
            self.run_bridge(lambda: self.cold("SHARE\nPAY").payout())
        self.assertTrue(any("BRIDGE_HOT_MNEMONIC is not set" in s for s in self.hot_said), self.hot_said)

    def test_no_bridge_goal_without_hot_bridge(self):
        with self.assertRaises(ol.Aborted):
            self.run_bridge(lambda: self.cold("SHARE\nMINT").mint(), bridge=False)
        self.assertTrue(any("--bridge" in s for s in self.hot_said), self.hot_said)

    def ada_bridge(self):
        """An ADA bridge's config (cardano.asset "lovelace", sizes 5, 50 and 500 ADA) on both sides."""
        config = dict(self.CONFIG, cardano=dict(self.CONFIG["cardano"], asset="lovelace"), sizes=["5000000", "50000000", "500000000"])
        for d in (self.cold_dir, self.hot_dir):
            with open(os.path.join(d, "bridge-config.json"), "w") as f:
                json.dump(config, f)

    def test_an_ada_bridge_takes_its_own_sizes_in_ada(self):
        self.ada_bridge()
        self.assertIn("5, 50, 500 (ADA)", self.no_hot(lambda: self.cold().lock("1")))
        self.assertIn("5, 50, 500 (ADA)", self.no_hot(lambda: self.cold().burn("10", CARDANO_TO)))
        receipt = self.run_bridge(lambda: self.cold("SIGN").lock("50"))
        self.assertEqual(receipt["result"], "submitted", receipt)
        self.assertIn("  bridged:               ADA itself (lovelace)", self.cold_said)
        self.assertIn("  sizes:                 5, 50, 500 ADA", self.cold_said)
        self.assertTrue(any("a lock of 50 ADA to" in s for s in self.cold_said), self.cold_said)
        self.assertTrue(any('"--size","50"' in s for s in self.hot_said), "the hot side's bridge-lock got the size by name")

    def bridge_on(self, cardano, midnight):
        """The config on both sides names these networks."""
        config = dict(self.CONFIG, cardano=dict(self.CONFIG["cardano"], network=cardano), midnight=dict(self.CONFIG["midnight"], network=midnight))
        for d in (self.cold_dir, self.hot_dir):
            with open(os.path.join(d, "bridge-config.json"), "w") as f:
                json.dump(config, f)

    def test_a_mainnet_bridge_needs_allow_mainnet_and_its_own_folder(self):
        self.bridge_on("mainnet", "mainnet")
        os.environ.pop("ALLOW_MAINNET", None)
        self.assertIn("set ALLOW_MAINNET=1", self.no_hot(lambda: self.cold().lock("1")))
        self.assertIn("set ALLOW_MAINNET=1", self.no_hot(lambda: self.cold().mint()))
        with self.assertRaises(oh.Step) as c:
            oh.Hot(self.hot_link, self.hot_dir, dist=FAKE, bridge=True)
        self.assertIn("ALLOW_MAINNET=1", str(c.exception))
        os.environ["ALLOW_MAINNET"] = "1"
        # Allowed, but this folder's wallet files are a test network's: a mainnet bridge lives in a folder of its own.
        self.assertIn("on preview, but the phrase given is", self.no_hot(lambda: self.cold("SIGN").lock("1")))
        self.write_public("mainnet")
        self.assertIn("is for Cardano preprod, and this goal is on Cardano mainnet", self.no_hot(lambda: self.cold("SIGN").lock("1")))
        self.assertEqual(os.environ["MIDNIGHT_NETWORK"], "mainnet", "every script of the goal runs on the config's Midnight network")
        self.assertTrue(any("** MAINNET: real funds **" in s for s in self.cold_said), self.cold_said)
        hot = oh.Hot(self.hot_link, self.hot_dir, dist=FAKE, bridge=True)
        self.assertEqual((hot.cardano_net, hot.midnight_net), ("mainnet", "mainnet"))

    def test_a_bridge_of_a_test_network_and_mainnet_is_refused(self):
        os.environ["ALLOW_MAINNET"] = "1"
        for cardano, midnight in (("preprod", "mainnet"), ("mainnet", "preview"), ("preview", "preview")):
            self.bridge_on(cardano, midnight)
            self.assertIn("not a pair these scripts bridge", self.no_hot(lambda: self.cold().lock("1")))
            with self.assertRaises(oh.Step):
                oh.Hot(self.hot_link, self.hot_dir, dist=FAKE, bridge=True)

    def test_bad_requests_stop_before_the_hot_side(self):
        self.assertIn("1, 10, 100 (tUSDM)", self.no_hot(lambda: self.cold().lock("5")))
        self.assertIn("1, 10, 100 (tUSDM)", self.no_hot(lambda: self.cold().burn("7", CARDANO_TO)))
        os.remove("bridge-config.json")
        self.assertIn("bridge-config.json", self.no_hot(lambda: self.cold().mint()))
        del os.environ["BRIDGE_OPERATOR_MNEMONIC"]
        self.assertIn("BRIDGE_OPERATOR_MNEMONIC is not set", self.no_hot(lambda: self.cold().payout()))

    def test_no_script_gets_a_phrase_that_is_not_its_own(self):
        os.environ.update(RECIPIENT_MNEMONIC="r-marker-77")  # allow-secret
        c = oc.Cold(None, dist=FAKE)
        for env, own in ((c.cold_env(), "COLD_MNEMONIC"), (c.cardano_env(), "COLD_CARDANO_MNEMONIC"), (c.operator_env(), "BRIDGE_OPERATOR_MNEMONIC")):
            present = {n for n in ("COLD_MNEMONIC", "COLD_CARDANO_MNEMONIC", "BRIDGE_OPERATOR_MNEMONIC", "BRIDGE_HOT_MNEMONIC", "RECIPIENT_MNEMONIC") if n in env}
            self.assertEqual(present, {own})
        hot = oh.Hot(None, self.hot_dir, dist=FAKE)
        self.assertNotIn("BRIDGE_HOT_MNEMONIC", hot.env)


class G7SettleTest(BridgeBase):
    """G7 settle (OPTICAL-DESIGN.md): one operator round in one session. The plan comes first and the books must
    balance; the mints and payouts run in a shuffled order, then the marks; each act asks its own word, gets fresh files
    and gets only the operator's phrase; the hot side does no more than the counts it was told."""

    L1, L2 = "aa" * 32 + "#0", "bb" * 32 + "#1"
    B0, B1, B2, B3 = "dd" * 32, "cc" * 32, "ee" * 32, "ff" * 32

    class Reverse:  # stands in for random.SystemRandom: a known order (the lists reversed), so the words can be typed
        def shuffle(self, x):
            x.reverse()

    def setUp(self):
        super().setUp()
        self.saved_random = oc.random.SystemRandom
        oc.random.SystemRandom = self.Reverse
        self.addCleanup(setattr, oc.random, "SystemRandom", self.saved_random)
        os.environ["FAKE_FEED_STATE"] = os.path.join(self.tmp.name, "feed-state")
        self.marks_left = os.path.join(self.tmp.name, "marks-left")
        os.environ["FAKE_MARKS_LEFT"] = self.marks_left
        self.set_plan(mints=[self.L1, self.L2], payouts=[self.B1], marks=[self.B0], marks_left=2)
        with open("bridge-operator.json", "w") as f:
            json.dump({"kind": "bridge-operator", "version": 1, "operatorCommitmentHex": "11" * 32,
                       "encryptionPublicKeyHex": "22" * 32, "coldShareKeyHashHex": "33" * 28}, f)

    def set_plan(self, mints=(), payouts=(), marks=(), marks_left=0):
        os.environ["FAKE_PLAN"] = json.dumps({"mints": [{"lock": m, "amount": "10000000"} for m in mints],
                                              "payouts": [{"burn": b, "amount": "1000000"} for b in payouts],
                                              "marks": [{"burn": b, "paidIn": "12" * 32} for b in marks]})
        with open(self.marks_left, "w") as f:
            f.write(str(marks_left))

    def test_a_settle_too_soon_for_a_lock_says_so_and_when_to_run_again(self):
        plan = json.loads(os.environ["FAKE_PLAN"])
        plan.update(mints=[], payouts=[], marks=[], young=[{"lock": self.L1, "amount": "10000000", "depth": 3}])
        os.environ["FAKE_PLAN"] = json.dumps(plan)
        r = self.run_bridge(lambda: self.cold("").settle())
        self.assertEqual(r, {"result": "settled", "minted": 0, "paid": 0, "marked": 0})
        # 7 blocks to go at about 20 s each: 140 s, said as 3 minutes.
        self.assertIn("Too soon for 1 lock(s): 3 of 10 blocks deep, so not minted this round (counted in the books as young). "
                      "Run settle again in about 3 minute(s).", self.cold_said)
        self.assertEqual(self.cold_said.index("Too soon for 1 lock(s): 3 of 10 blocks deep, so not minted this round (counted in the "
                                              "books as young). Run settle again in about 3 minute(s).") - 1,
                         self.cold_said.index("\nRound: 0 minted, 0 paid out, 0 marked."), "right after the round's line")

    def test_a_payout_gets_the_address_books_names_for_the_bridges_network(self):
        names_log = os.path.join(self.tmp.name, "names.log")
        os.environ["FAKE_NAMES_LOG"] = names_log
        os.environ["FAKE_BOOK_LOG"] = os.path.join(self.tmp.name, "book.log")
        add = oc.Cold(None, dist=FAKE, stdin=self.answer("ADD"), say=lambda s: None)
        add.address_add("bob", CARDANO_TO, "preprod")
        add = oc.Cold(None, dist=FAKE, stdin=self.answer("ADD"), say=lambda s: None)
        add.address_add("carol", RECIPIENT, "preprod")  # a Midnight address: not a payout's
        self.run_bridge(lambda: self.cold("PAY\nMINT\nMINT\nMARK\nMARK").settle())
        with open(names_log) as f:
            self.assertEqual([json.loads(x) for x in f.read().splitlines()], [{CARDANO_TO: "bob"}])
        self.assertFalse(any("No address book" in s for s in self.cold_said))

    def test_without_the_book_a_payout_says_how_to_see_names(self):
        names_log = os.path.join(self.tmp.name, "names.log")
        os.environ["FAKE_NAMES_LOG"] = names_log
        self.run_bridge(lambda: self.cold("PAY\nMINT\nMINT\nMARK\nMARK").settle())
        with open(names_log) as f:
            self.assertEqual(f.read(), "-\n")
        self.assertEqual(sum("No address book at address-book.enc: payouts show the address alone. Give --book to see names." in s
                             for s in self.cold_said), 1)

    def test_a_settle_with_no_young_lock_says_nothing_of_it(self):
        self.run_bridge(lambda: self.cold("PAY\nMINT\nMINT\nMARK\nMARK").settle())
        self.assertFalse(any(s.startswith("Too soon") for s in self.cold_said))

    def logged_names(self):
        return [line.split(" ")[0] for line in self.logged()]

    def test_a_round_plans_then_mints_and_pays_in_the_shuffled_order_then_marks(self):
        # Plan order: mint L1, mint L2, pay B1; reversed: pay B1, mint L2, mint L1. Marks: B0 from before, B1 from now.
        r = self.run_bridge(lambda: self.cold("PAY\nMINT\nMINT\nMARK\nMARK").settle())
        self.assertEqual(r, {"result": "settled", "minted": 2, "paid": 1, "marked": 2})
        only = "operator=yes cold=no cardano=no network=preview"
        self.assertEqual(self.logged(), ["bridge-plan " + only, "bridge-payout %s burn=%s" % (only, self.B1),
                                         "bridge-mint %s lock=%s" % (only, self.L2), "bridge-mint %s lock=%s" % (only, self.L1),
                                         "bridge-mark-paid " + only, "bridge-mark-paid " + only])
        self.assertIn("\nThis round: 2 mint(s) and 1 payout(s) in random order, then up to 2 mark(s). Each asks for its own word; "
                      "anything but that word ends the round there (what is done stays done).", self.cold_said)
        acts = [s for s in self.cold_said if s.startswith("\n== Act")]
        self.assertEqual(acts, ["\n== Act 1 of 3: pay out burn %s... (1 tUSDM)" % self.B1[:16],
                                "\n== Act 2 of 3: mint lock %s...#1 (10 tUSDM)" % self.L2[:16],
                                "\n== Act 3 of 3: mint lock %s...#0 (10 tUSDM)" % self.L1[:16]])
        self.assertIn("\nRound: 2 minted, 1 paid out, 2 marked.", self.cold_said)
        hot = self.sessions(self.hot_dir)
        self.assertEqual(sorted(os.listdir(hot)), ["01-pay", "02-mint", "03-mint", "04-mark", "05-mark", "bridge-payout-input.json",
                                                    "bridge-pending.json", "cold-contract.feed.json"])
        self.assertTrue(os.path.exists(os.path.join(hot, "01-pay", "fake-cardano-submitted")))
        midnight = "SUBMITTED: transaction 00" + "ab" * 32
        self.assertEqual(self.cold_said.count(midnight), 4, "two mints and two marks, each submitted by the sponsor")
        for d in ("02-mint", "03-mint", "04-mark", "05-mark"):
            self.assertTrue(os.path.exists(os.path.join(hot, d, "tx.hex")), d)
        # The mints and the payout name their item; the hot side was told the counts and kept to them.
        cold = self.sessions(self.cold_dir)
        self.assertTrue(os.path.exists(os.path.join(cold, "bridge-settle-plan.json")))
        self.assertTrue(any("The round, as the cold side planned it: 2 mint(s), 1 payout(s), up to 2 mark(s)." == s for s in self.hot_said))
        self.assertTrue(any("Hot share in the environment: yes" in s for s in self.hot_said))
        self.assertFalse(any("waiting for the last call" in s or "still the one the last call" in s for s in self.hot_said))
        for said in (self.hot_said, self.cold_said):
            self.assertFalse(any("marker-77" in s for s in said), "a secret was printed")

    def test_books_that_do_not_balance_stop_the_round_before_any_act(self):
        os.environ["FAKE_BOOKS_OFF"] = "1"
        with self.assertRaises(oc.Stop) as c:
            self.run_bridge(lambda: self.cold("MINT").settle())
        self.assertIn("the books do not balance", str(c.exception))
        self.assertEqual(self.logged_names(), ["bridge-plan"])
        self.assertIn("  Books:     NOT balanced: 1 tUSDM more held than accounted for.", self.cold_said)
        self.assertFalse(any(name.startswith("0") for name in os.listdir(self.sessions(self.hot_dir))), "an act was started")

    def test_a_mark_with_nothing_left_to_mark_ends_the_marks(self):
        self.set_plan(mints=[], payouts=[self.B1], marks=[self.B0], marks_left=1)  # B1's payout not listed yet
        r = self.run_bridge(lambda: self.cold("PAY\nMARK").settle())
        self.assertEqual(r, {"result": "settled", "minted": 0, "paid": 1, "marked": 1})
        self.assertTrue(any(s.startswith("Nothing to mark for this act") for s in self.cold_said), self.cold_said)
        self.assertIn("The cold side had nothing to send for this act: skipped.", self.hot_said)

    def test_a_lock_minted_meanwhile_is_skipped(self):
        os.environ["FAKE_NOT_PENDING"] = self.L2
        self.set_plan(mints=[self.L1, self.L2])
        r = self.run_bridge(lambda: self.cold("MINT").settle())
        self.assertEqual(r, {"result": "settled", "minted": 1, "paid": 0, "marked": 0})
        self.assertTrue(any(s.startswith("Nothing to mint for this act: it is no longer waiting") for s in self.cold_said))

    def test_max_payouts(self):
        self.set_plan(payouts=[self.B1, self.B2, self.B3])
        r = self.run_bridge(lambda: self.cold("PAY").settle(1))
        self.assertEqual(r, {"result": "settled", "minted": 0, "paid": 1, "marked": 0})
        self.assertIn("--max-payouts 1: 1 of the 3 burns waiting are paid this round (chosen at random); the rest wait.", self.cold_said)
        self.assertTrue(any("1 payout(s), up to 1 mark(s)" in s for s in self.hot_said), self.hot_said)
        with self.assertRaises(oc.Stop):
            self.cold().settle(-1)

    def test_a_word_not_typed_ends_the_round_there(self):
        with self.assertRaises(oc.Stop) as c:
            self.run_bridge(lambda: self.cold("PAY\nno").settle())
        self.assertIn("bridge-mint did not write its file", str(c.exception))
        self.assertIn("\nRound: 0 minted, 1 paid out, 0 marked.", self.cold_said)
        hot = self.sessions(self.hot_dir)
        self.assertTrue(os.path.exists(os.path.join(hot, "01-pay", "fake-cardano-submitted")))
        self.assertFalse(os.path.exists(os.path.join(hot, "02-mint", "fake-submitted")))

    def test_the_next_feed_waits_for_the_last_call_and_the_round_stops_if_it_never_lands(self):
        os.environ["FAKE_FEED_STUCK"] = "1"
        self.set_plan(mints=[self.L1, self.L2])
        with self.assertRaises(ol.Aborted):
            self.run_bridge(lambda: self.cold("MINT\nMINT").settle(), settle_wait=0.6, settle_poll=0.2)
        self.assertTrue(any("still the one the last call was built on" in s for s in self.hot_said), self.hot_said)
        self.assertTrue(any("has not changed in" in s for s in self.hot_said), self.hot_said)
        self.assertEqual(self.logged_names(), ["bridge-plan", "bridge-mint"], "the second mint was never built")

    def test_without_the_hot_share_settle_stops_on_the_hot_side(self):
        del os.environ["BRIDGE_HOT_MNEMONIC"]
        with self.assertRaises(ol.Aborted):
            self.run_bridge(lambda: self.cold("MINT").settle())
        self.assertTrue(any("BRIDGE_HOT_MNEMONIC is not set" in s for s in self.hot_said), self.hot_said)
        self.assertEqual(self.logged_names(), [])

    def test_the_operator_phrase_is_needed_before_the_hot_side_is_contacted(self):
        del os.environ["BRIDGE_OPERATOR_MNEMONIC"]
        self.assertIn("BRIDGE_OPERATOR_MNEMONIC is not set", self.no_hot(lambda: self.cold().settle()))

    def test_the_settle_messages_are_checked(self):
        ok = json.dumps({"kind": "bridge-settle-plan", "mint": 1, "pay": 0, "mark": 2}).encode()
        of.check_content("settleplan", ok)
        for bad in ({"kind": "bridge-settle-plan", "mint": -1, "pay": 0, "mark": 0},
                    {"kind": "bridge-settle-plan", "mint": 1, "pay": 0, "mark": of.SETTLE_MAX + 1},
                    {"kind": "bridge-settle-plan", "mint": True, "pay": 0, "mark": 0},
                    {"kind": "bridge-settle-plan", "mint": "1", "pay": 0, "mark": 0},
                    {"kind": "other", "mint": 1, "pay": 0, "mark": 0}):
            with self.assertRaises(of.FileError):
                of.check_content("settleplan", json.dumps(bad).encode())
        of.check_content("settlestep", json.dumps({"kind": "bridge-settle-step", "act": "skip"}).encode())
        with self.assertRaises(of.FileError):
            of.check_content("settlestep", json.dumps({"kind": "bridge-settle-step", "act": "lock"}).encode())


class G8TrancheTest(BridgeBase):
    """G8 tranche-pay (OPTICAL-DESIGN.md): the payout input and the contract feed to the cold side, PAY once there, the
    tranche back; the hot side checks it and starts bridge-tranche-submit on its own, with the hot share and its log."""

    def setUp(self):
        super().setUp()
        with open("bridge-operator.json", "w") as f:
            json.dump({"kind": "bridge-operator", "version": 1, "operatorCommitmentHex": "11" * 32,
                       "encryptionPublicKeyHex": "22" * 32, "coldShareKeyHashHex": "33" * 28}, f)

    def started(self):
        """The background run's marker, once it has written it (it is started, not waited for)."""
        path = os.path.join(self.sessions(self.hot_dir), "fake-tranche-running")
        for _ in range(100):
            if os.path.exists(path):
                return slurp(path).decode()
            time.sleep(0.05)
        return None

    def test_a_tranche_is_held_and_handed_to_the_background_submitter(self):
        receipt = self.run_bridge(lambda: self.cold("PAY").tranche_pay([("count", 2), ("first", None), ("last", 600), ("gap", None), ("valid-min", None)]))
        self.assertEqual(receipt["result"], "held", receipt)
        self.assertEqual(receipt["payouts"], 2)
        self.assertEqual(self.logged(), ["bridge-tranche-pay operator=yes cold=no cardano=no network=preview"])
        with open("fake-tranche-args.json") as f:
            passed = json.load(f)
        self.assertEqual(passed[passed.index("--count"):passed.index("--count") + 2], ["--count", "2"])
        self.assertEqual(passed[passed.index("--last"):passed.index("--last") + 2], ["--last", "600"])
        self.assertNotIn("--first", passed, "only the options given reach the script")
        self.assertTrue(any("HELD: 2 payout(s)" in s for s in self.cold_said), self.cold_said)
        self.assertTrue(self.hot_file("bridge-tranche.json"))
        # Filed for bridge-payout-prep's report, under the session's name.
        filed = os.listdir(os.path.join(self.hot_dir, "held-tranches"))
        self.assertEqual(filed, [os.path.basename(self.sessions(self.hot_dir)) + ".json"])
        self.assertEqual(slurp(os.path.join(self.hot_dir, "held-tranches", filed[0])), slurp(os.path.join(self.sessions(self.hot_dir), "bridge-tranche.json")))
        self.assertEqual(self.started(), "yes", "the background run was started with --yes")
        log = slurp(os.path.join(self.sessions(self.hot_dir), "tranche-submit.log")).decode()
        self.assertIn("Hot share in the environment: yes", log)
        self.assertTrue(any("cold side's PAY is the consent" in s for s in self.hot_said), self.hot_said)
        for said in (self.hot_said, self.cold_said, [log]):
            self.assertFalse(any("marker-77" in s for s in said), "a secret was printed")

    def test_a_tranche_that_does_not_check_is_not_started(self):
        os.environ["FAKE_TRANCHE_BAD"] = "1"
        with self.assertRaises(ol.Aborted):
            self.run_bridge(lambda: self.cold("PAY").tranche_pay([]))
        self.assertTrue(any("does not check" in s for s in self.hot_said), self.hot_said)
        self.assertIsNone(self.started())
        self.assertFalse(os.path.exists(os.path.join(self.hot_dir, "held-tranches")), "a tranche that does not check is not reported")

    def test_confirm_submit_asks_on_the_hot_side(self):
        receipt = self.run_bridge(lambda: self.cold("PAY").tranche_pay([]), confirm_submit=True, ask=lambda q: "no")
        self.assertEqual(receipt["result"], "cancelled")
        self.assertIsNone(self.started())

    def test_without_pay_nothing_crosses(self):
        with self.assertRaises(oc.Stop):
            self.run_bridge(lambda: self.cold("no").tranche_pay([]))
        self.assertFalse(self.hot_file("bridge-tranche.json"))

    def test_with_nothing_to_pay_the_cold_side_says_so(self):
        os.environ["FAKE_TRANCHE_NONE"] = "1"
        with self.assertRaises(oc.Stop) as c:
            self.run_bridge(lambda: self.cold("PAY").tranche_pay([]))
        self.assertIn("no burn is waiting to be paid", str(c.exception))

    def test_without_the_hot_share_tranche_pay_stops_on_the_hot_side(self):
        del os.environ["BRIDGE_HOT_MNEMONIC"]
        with self.assertRaises(ol.Aborted):
            self.run_bridge(lambda: self.cold("PAY").tranche_pay([]))
        self.assertTrue(any("BRIDGE_HOT_MNEMONIC is not set" in s for s in self.hot_said), self.hot_said)

    def test_the_tranche_file_is_checked(self):
        ok = {"kind": "bridge-tranche", "version": 1, "payouts": [{"kind": "bridge-payout"}]}
        of.check_content("btranche", json.dumps(ok).encode())
        for bad in ({**ok, "payouts": []}, {**ok, "payouts": [{"kind": "bridge-payout"}] * 21}, {**ok, "payouts": [{"kind": "tx"}]},
                    {**ok, "kind": "bridge-payout"}):
            with self.assertRaises(of.FileError):
                of.check_content("btranche", json.dumps(bad).encode())


class AddressTest(unittest.TestCase):
    def test_kinds_networks_and_checksums(self):
        self.assertEqual(ad.classify(RECIPIENT).place, "midnight-preprod")
        self.assertEqual(ad.classify(SHIELDED_TO).kind, "shielded")
        self.assertEqual(ad.classify(DUST_TO).kind, "dust")
        self.assertEqual(ad.classify(ad.encode("mn_addr", bytes(32))).network, "mainnet")
        self.assertEqual(ad.classify(RECIPIENT.upper()).text, RECIPIENT)
        self.assertEqual(ad.classify(CARDANO_TO).network, "test")
        self.assertEqual(ad.for_network(ad.classify(CARDANO_TO), "preprod").place, "cardano-preprod")
        for bad in ("", "bob", RECIPIENT[:-1] + "x", RECIPIENT[:20] + RECIPIENT[20:].upper(),
                    ad.encode("mn_addr_mainnet", bytes(32)), ad.encode("mn_addr_preprod", bytes(32), ad.BECH32),
                    ad.encode("addr", bytes([0x60]) + bytes(28), ad.BECH32), ad.encode("addr_test", bytes([0x60]) + bytes(28)),
                    ad.encode("addr_test", bytes([0x00]) + bytes(28), ad.BECH32), ad.encode("stake_test", bytes(29), ad.BECH32),
                    ad.encode("mn_shield-esk_preprod", bytes(40)), "x" * 400):
            with self.assertRaises(ad.AddressError, msg=bad[:30]):
                ad.classify(bad)

    def test_byron_addresses_are_checked_and_kept_as_written(self):
        # made up, accepted by CSL too (tests/bridgebyron.test.ts): Daedalus-style (76 bytes, as a real Ddz...), Icarus, test, script
        ddz, ae2 = "DdzFFzCqrhsdnFjRQTso8EfpY4HcwsHCRyxhwE2aTzJGVBeLyGPdfnuwSqJ2CSX2HNiytrbfV6uazpnt7GcDXLmNt9tHPsSBZCZ2Ungk", "Ae2tdPwUPEZ1pHN4KoLM8WJQxEDuZh3ivxbVCpDaWJRTB2aGpZxbbrQKmWf"
        test_net, script = "KjgoiXJS2co4oo43KBxjT5bmAAuVRERo3GpRd2WoL9CbYJNgLpSndzkJrXe3vzNskzYSWa4XB12EDCGxpa1zyruTcz2Vzn3Q1onY8CbgN4xU", "DdzFFzCqrhsdnFjRQTso8EfpY4HcwsHCRyxhwE2aTzJGVBeLyGPdfnuwSqJ2CSX2HNiytrbfV6uazpnt7GcDXLmNt9tHPsSBZhTTD2ki"
        a = ad.classify(ddz)
        self.assertEqual((a.chain, a.network, a.kind, a.text), ("cardano", "mainnet", "address", ddz), "Base58 is case-sensitive")
        self.assertEqual(ad.byron(ddz), ("mainnet", 76))
        self.assertEqual(ad.classify(ae2).network, "mainnet")
        self.assertEqual(ad.classify(test_net).network, "test")
        self.assertEqual(ad.for_network(a, "mainnet").place, "cardano-mainnet")
        with self.assertRaises(ad.AddressError):
            ad.for_network(a, "preprod")
        with self.assertRaisesRegex(ad.AddressError, "script"):
            ad.classify(script)
        changed = ddz[:30] + ("x" if ddz[30] != "x" else "y") + ddz[31:]
        with self.assertRaisesRegex(ad.AddressError, "checksum|layout|Base58"):
            ad.classify(changed)
        for bad in ("1" * 30, ddz.lower(), ddz + "0"):
            with self.assertRaises(ad.AddressError, msg=bad[:20]):
                ad.classify(bad)

    def test_the_shielded_address_line_is_read_on_every_network(self):
        # mainnet addresses have no network part (mn_shield-addr1...): the panel refused them before 2026-12-19
        for hrp in ("mn_shield-addr_preview", "mn_shield-addr_preprod", "mn_shield-addr"):
            addr = ad.encode(hrp, bytes(range(64)))
            m = oc.SHIELDED.search("Network:          x\nShielded address: %s\nPayments to this address" % addr)
            self.assertIsNotNone(m, hrp)
            self.assertEqual(m.group(1), addr)

    def test_a_name_never_looks_like_an_address(self):
        for name in ("bob", "savings-2", "a.b_c"):
            self.assertTrue(ad.NAME.match(name))
        for a in (RECIPIENT, CARDANO_TO, "Bob", "-x", "x" * 33):
            self.assertFalse(ad.NAME.match(a), a)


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
            allowed = {"COLD_MNEMONIC", "COLD_SEED", "COLD_PASSPHRASE", "SPONSOR_MNEMONIC", "SPONSOR_SEED",
                       "RECIPIENT_MNEMONIC", "RECIPIENT_SEED", "RECIPIENT_PASSPHRASE", "CARDANO_MNEMONIC",
                       "CARDANO_PASSPHRASE", "OPERATOR_MNEMONIC", "HOT_MNEMONIC",  # CARDANO_PASSPHRASE: G9, 2026-12-15
                       "MESSAGE_PASSPHRASE"}  # the ada goal's --encrypt, 2026-12-19: passed through, or typed and put in
            self.assertTrue(set(uses) <= allowed, (name, uses))
            for line in code.split("\n"):
                if re.search(r"_(MNEMONIC|SEED|PASSPHRASE)", line) and "SECRETS = (" not in line and '"""' not in line:
                    self.assertNotRegex(line, r"environ\[|getenv|print|event|send", (name, line))


if __name__ == "__main__":
    unittest.main()
