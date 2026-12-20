"""Tests for tools/optical_file.py (one file across the optical link). No hardware: pseudo-terminals stand in."""
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "tools"))
import optical_file as of  # noqa: E402
import optical_link as ol  # noqa: E402
from optical_file import slurp  # noqa: E402


class ContentTest(unittest.TestCase):
    def test_each_kind_gets_its_check(self):
        of.check_content("tx", b"abcd01\n")
        of.check_content("snapshot", b'{"a": 1}')
        of.check_content("zswapfeed", b'{"kind": "midnight-zswap-feed"}')
        of.check_content("contractfeed", b'{"kind": "wnight-contract-feed"}')
        for kind, bad in (("tx", b"abc"), ("tx", b"zz"), ("tx", b""), ("snapshot", b"[1]"), ("snapshot", b"not json"),
                          ("pubkey", b"\xff\xfe"), ("zswapfeed", b'{"kind": "wnight-contract-feed"}'), ("contractfeed", b"{}")):
            with self.assertRaises(of.FileError, msg="%s %r" % (kind, bad)):
                of.check_content(kind, bad)

    def test_a_cardano_request_s_message_is_checked(self):
        req = {"kind": "cardano-request", "from": "addr_test1a", "to": "addr_test1b", "ada": "2"}
        of.check_content("cardanoreq", json.dumps(req).encode())
        of.check_content("cardanoreq", json.dumps(dict(req, message="thanks for the stream! \u2615")).encode())
        of.check_content("cardanoreq", json.dumps(dict(req, encryptedMessage="U2FsdGVkX1" + "A" * 54)).encode())
        for bad in ({"encryptedMessage": "notbase64!"}, {"encryptedMessage": "QUJD"}, {"encryptedMessage": "U2FsdGVkX1" + "A" * 3000},
                    {"encryptedMessage": "U2FsdGVkX1AAAA", "message": "both"}, {"encryptedMessage": 7}):
            with self.assertRaises(of.FileError, msg=repr(bad)):
                of.check_content("cardanoreq", json.dumps(dict(req, **bad)).encode())
        for bad in ("", " x", "a\nb", "x\u200by", "y" * 1025, 5):
            with self.assertRaises(of.FileError, msg=repr(bad)):
                of.check_content("cardanoreq", json.dumps(dict(req, message=bad)).encode())

    def test_an_output_is_written_whole_and_never_over_a_file_without_force(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "out.json")
            of.write_whole(p, b"{}", False)
            with self.assertRaises(of.FileError):
                of.write_whole(p, b'{"b": 2}', False)
            self.assertEqual(slurp(p), b"{}")
            of.write_whole(p, b'{"b": 2}', True)
            self.assertEqual(slurp(p), b'{"b": 2}')
            self.assertEqual(sorted(os.listdir(d)), ["out.json"], "no temporary file left behind")
            with self.assertRaises(of.FileError):
                of.check_output(os.path.join(d, "no-such-folder", "x"), False)

    def test_the_commands_refuse_before_opening_the_port(self):
        with tempfile.TemporaryDirectory() as d:
            tx = os.path.join(d, "tx.hex")
            with open(tx, "w") as f:
                f.write("abcd")
            bad = os.path.join(d, "bad.hex")
            with open(bad, "w") as f:
                f.write("not hex")
            port = os.path.join(d, "no-port")  # opening it would fail differently
            for argv, words in ((["put", "--port", port, "snapshot", tx], "does not go that way"),
                                (["get", "--port", port, "tx", os.path.join(d, "o")], "does not go that way"),
                                (["put", "--port", port, "tx", bad], "hex"),
                                (["take", "--port", port, "tx", tx], "exists"),
                                (["serve", "--port", port, "snapshot", os.path.join(d, "missing.json")], "cannot read")):
                with self.assertRaises(SystemExit) as c:
                    of.main(argv)
                self.assertIn("Refused", str(c.exception), argv)
                self.assertIn(words, str(c.exception), argv)


class TransferTest(unittest.TestCase):
    def setUp(self):
        self.m1, self.s1 = ol._pty()
        self.m2, self.s2 = ol._pty()
        self.relay = ol.Relay(self.m1, self.m2, 0.05, 0.05, 0.0, seed=9)
        self.dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.relay.stop.set()
        for link in getattr(self, "links", []):
            link.stop()
        for fd in (self.m1, self.s1, self.m2, self.s2):
            os.close(fd)
        self.dir.cleanup()

    def links(self, goal):
        cold = ol.Link(self.s1, 9600, "cold", idle_timeout=20, pace=None)
        hot = ol.Link(self.s2, 9600, "hot", goals={goal}, idle_timeout=20, pace=None)
        for x in (cold, hot):
            x.reply_timeout, x.retries = 0.3, 30
        self.links = [cold, hot]
        return cold, hot

    def in_thread(self, fn):
        res = {}

        def run():
            try:
                res["value"] = fn()
            except Exception as e:
                res["error"] = e
        t = threading.Thread(target=run, daemon=True)
        t.start()
        return t, res

    def test_a_feed_crosses_hot_to_cold(self):
        cold, hot = self.links("get-zswapfeed")
        feed = json.dumps({"kind": "midnight-zswap-feed", "txs": ["00" * 500] * 40}).encode()
        src, out = os.path.join(self.dir.name, "feed.json"), os.path.join(self.dir.name, "got.json")
        with open(src, "wb") as f:
            f.write(feed)
        t, res = self.in_thread(lambda: of.hot_serve(hot, "zswapfeed", src, say=lambda s: None))
        said = io.StringIO()
        with redirect_stdout(said):
            of.cold_get(cold, "zswapfeed", out)
        t.join(20)
        self.assertEqual(slurp(out), feed)
        self.assertEqual(res.get("value"), feed)
        self.assertIn(of.short_sha(feed), said.getvalue())

    def test_content_that_fails_its_check_is_not_written(self):
        cold, hot = self.links("get-snapshot")
        out = os.path.join(self.dir.name, "snap.json")

        def hostile_hot():  # a hot side that skips its own check and sends a JSON list as a snapshot
            hot.wait_hello(10)
            hot.send("snapshot", b"[1, 2, 3]")
        t, _ = self.in_thread(hostile_hot)
        with self.assertRaises(of.FileError):
            of.cold_get(cold, "snapshot", out, say=lambda s: None)
        t.join(20)
        self.assertFalse(os.path.exists(out))
        self.assertEqual(os.listdir(self.dir.name), [], "no temporary file either")


if __name__ == "__main__":
    unittest.main()
