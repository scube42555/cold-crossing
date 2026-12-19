"""Tests for tools/optical_link.py (the optical link's layer 1). No hardware: pseudo-terminals stand in for the adapters,
and a test plays the other side by writing lines itself, to check what the link refuses."""
import hashlib
import io
import os
import select
import sys
import threading
import time
import unittest
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "tools"))
import optical_link as ol  # noqa: E402


class LinesTest(unittest.TestCase):
    def test_a_line_reads_back_and_any_change_is_refused(self):
        line = ol.frame("DATA", "0123abcd", 1, 0, "QUJD")
        self.assertEqual(ol.parse_line(line.rstrip(b"\n")), ("DATA", "0123abcd", ["1", "0", "QUJD"]))
        self.assertTrue(all(32 <= c < 127 for c in line[:-1]))
        for i in range(len(line) - 1):
            b = bytearray(line[:-1])
            b[i] ^= 0x04
            self.assertIsNone(ol.parse_line(bytes(b)), "a change at byte %d got through" % i)

    def test_malformed_lines_are_refused(self):
        good = ol.frame("PING", "0123abcd", 1).rstrip(b"\n")
        for bad in (b"", b"OL1", b"OL2" + good[3:], good + b" ", b"x" * 700, "OL1 PING 0123abcd 1 é".encode()):
            self.assertIsNone(ol.parse_line(bad))
        body = "PING 0123ABCD 1"  # session ids are lowercase hex
        self.assertIsNone(ol.parse_line(("OL1 %s %08x" % (body, zlib.crc32(body.encode()))).encode()))
        body = "SHELL 0123abcd 1"  # unknown type, good CRC
        self.assertIsNone(ol.parse_line(("OL1 %s %08x" % (body, zlib.crc32(body.encode()))).encode()))
        with self.assertRaises(ValueError):
            ol.frame("DATA", "0123abcd", "has space")
        with self.assertRaises(ValueError):
            ol.frame("DATA", "0123abcd", "\x1b[2J")

    def test_ranges(self):
        self.assertEqual(ol.encode_ranges([0, 1, 2, 3, 4, 9, 11, 12]), "0-4,9,11-12")
        self.assertEqual(ol.decode_ranges("0-4,9,11-12", 13), {0, 1, 2, 3, 4, 9, 11, 12})
        self.assertIsNone(ol.decode_ranges("0-4,9,11-12", 12), "beyond the message")
        self.assertIsNone(ol.decode_ranges("4-2", 10))
        self.assertIsNone(ol.decode_ranges("1,,2", 10))
        long = ol.encode_ranges(range(0, 100000, 2))
        self.assertLessEqual(len(long), ol.MAX_RANGES)
        self.assertTrue(ol.decode_ranges(long, 100000))

    def test_event_text_is_made_printable(self):
        self.assertEqual(ol.printable("ok\x1b[2J\x07"), "ok?[2J?")


def pty():
    master, slave = ol._pty()
    return master, slave


class Peer:
    """The test's side of a pseudo-terminal: writes lines, reads what the link answers."""

    def __init__(self, fd):
        self.fd, self.buf = fd, b""

    def write(self, line):
        os.write(self.fd, line)

    def read(self, timeout=3.0):
        end = time.monotonic() + timeout
        while b"\n" not in self.buf:
            left = end - time.monotonic()
            if left <= 0:
                return None
            r, _, _ = select.select([self.fd], [], [], left)
            if r:
                self.buf += os.read(self.fd, 4096)
        line, self.buf = self.buf.split(b"\n", 1)
        return ol.parse_line(line)

    def read_type(self, kind, timeout=3.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            p = self.read(end - time.monotonic())
            if p and p[0] == kind:
                return p
        return None


class ReasonTest(unittest.TestCase):
    """Why a script stopped, as the helpers report it: its error, not Node's version line (seen on 2026-12-18)."""

    CRASH = ("Network: preview\n"
             "file:///home/x/dist/zswapfeed.js:31\n"
             "    throw new Error(`Not a valid zswap feed: ${msg}`);\n"
             "          ^\n\n"
             "Error: Not a valid zswap feed: tip root invalid\n"
             "    at fail (file:///home/x/dist/zswapfeed.js:31:11)\n"
             "    at inspectFeed (file:///home/x/dist/zswapfeed.js:115:9)\n\n"
             "Node.js v22.23.4\n")

    def test_a_node_crash_gives_its_error_message(self):
        self.assertEqual(ol.reason(self.CRASH), "Not a valid zswap feed: tip root invalid")
        self.assertEqual(ol.reason("TypeError [ERR_INVALID_ARG_TYPE]: bad argument\n    at x (y)\nNode.js v22.1.0"), "bad argument")

    def test_a_script_that_says_why_keeps_its_last_line(self):
        self.assertEqual(ol.reason("Wrote x.\nCancelled. Nothing was signed.\n"), "Cancelled. Nothing was signed.")
        self.assertEqual(ol.reason("Something went wrong\n    at foo (bar)\nNode.js v22.1.0"), "Something went wrong")
        self.assertEqual(ol.reason(""), "no output")
        self.assertNotIn("\x1b", ol.reason("Error: \x1b[31mred\x1b[0m"), "printable only")


class HotRefusesTest(unittest.TestCase):
    """The test plays a cold side by hand against a real hot Link, and against a real cold Link as a hot side."""

    SID = "a1b2c3d4"

    def setUp(self):
        self.master, self.slave = pty()
        self.peer = Peer(self.master)

    def tearDown(self):
        if getattr(self, "link", None):
            self.link.stop()
        os.close(self.master)
        os.close(self.slave)

    def hot(self):
        self.link = ol.Link(self.slave, 9600, "hot", goals={"test"}, pace=None)
        self.link.reply_timeout = 0.3
        return self.link

    def opened(self):
        hot = self.hot()
        self.peer.write(ol.frame("HELLO", self.SID, ol.VERSION, "test"))
        self.assertEqual(self.peer.read_type("READY"), ("READY", self.SID, [ol.VERSION]))
        self.assertEqual(hot.wait_hello(2), "test")
        return hot

    def receive_in_thread(self, hot, kinds):
        got = {}

        def run():
            try:
                got["value"] = hot.receive(kinds, timeout=5)
            except Exception as e:
                got["error"] = e
        t = threading.Thread(target=run, daemon=True)
        t.start()
        time.sleep(0.2)
        return t, got

    def offer(self, msg, kind, payload, compressed=None, nbytes=None):
        text = ol.b64e(compressed if compressed is not None else zlib.compress(payload))
        chunks = [text[i:i + ol.CHUNK] for i in range(0, len(text), ol.CHUNK)]
        self.peer.write(ol.frame("OFFER", self.SID, msg, kind, len(payload) if nbytes is None else nbytes, len(chunks),
                                 hashlib.sha256(payload).hexdigest()))
        for i, c in enumerate(chunks):
            self.peer.write(ol.frame("DATA", self.SID, msg, i, c))

    def test_unknown_goal_is_refused_and_no_session_opens(self):
        hot = self.hot()
        self.peer.write(ol.frame("HELLO", self.SID, ol.VERSION, "drain"))
        self.assertEqual(self.peer.read_type("ABORT"), ("ABORT", self.SID, ["unknown-goal"]))
        self.assertIsNone(hot.sid)

    def test_one_session_at_a_time_and_a_lost_ready_is_repeated(self):
        hot = self.opened()
        self.peer.write(ol.frame("HELLO", self.SID, ol.VERSION, "test"))
        self.assertEqual(self.peer.read_type("READY")[1], self.SID)
        self.peer.write(ol.frame("HELLO", "ffffffff", ol.VERSION, "test"))
        self.assertIsNone(self.peer.read(0.5), "a second session must get no answer")
        self.assertEqual(hot.sid, self.SID)

    def test_a_message_arrives_whole(self):
        hot = self.opened()
        t, got = self.receive_in_thread(hot, {"pubkey"})
        self.offer(1, "pubkey", b'{"a":1}' * 300)
        self.assertEqual(self.peer.read_type("STATUS"), ("STATUS", self.SID, ["1", "done"]))
        t.join(3)
        self.assertEqual(got["value"], ("pubkey", b'{"a":1}' * 300))

    def test_a_ping_before_anyone_waits_gets_wait(self):
        self.opened()
        self.peer.write(ol.frame("PING", self.SID, 1))
        self.assertEqual(self.peer.read_type("STATUS"), ("STATUS", self.SID, ["1", "wait"]))

    def test_a_message_sent_before_receive_is_held_not_resent(self):
        hot = self.opened()
        self.offer(1, "pubkey", b'{"a":1}' * 300)  # before receive(): the race seen on the wired pair
        self.assertEqual(self.peer.read_type("STATUS"), ("STATUS", self.SID, ["1", "done"]))
        self.assertEqual(hot.receive({"pubkey"}, timeout=2), ("pubkey", b'{"a":1}' * 300))

    def test_only_one_message_is_held_before_receive(self):
        hot = self.opened()
        self.offer(1, "pubkey", b"one")
        self.assertEqual(self.peer.read_type("STATUS"), ("STATUS", self.SID, ["1", "done"]))
        self.offer(2, "pubkey", b"two")
        self.peer.write(ol.frame("PING", self.SID, 2))
        self.assertEqual(self.peer.read_type("STATUS"), ("STATUS", self.SID, ["2", "wait"]))
        self.assertEqual(hot.receive({"pubkey"}, timeout=2), ("pubkey", b"one"))

    def test_a_held_message_of_the_wrong_kind_aborts_at_receive(self):
        hot = self.opened()
        self.offer(1, "tx", b"00")
        self.assertEqual(self.peer.read_type("STATUS"), ("STATUS", self.SID, ["1", "done"]))
        with self.assertRaises(ol.Aborted):
            hot.receive({"pubkey"}, timeout=2)
        self.assertEqual(self.peer.read_type("ABORT"), ("ABORT", self.SID, ["unexpected-kind"]))

    def test_an_unexpected_kind_aborts(self):
        hot = self.opened()
        t, got = self.receive_in_thread(hot, {"pubkey"})
        self.offer(1, "tx", b"00")
        self.assertEqual(self.peer.read_type("ABORT"), ("ABORT", self.SID, ["unexpected-kind"]))
        t.join(3)
        self.assertIsInstance(got["error"], ol.Aborted)

    def test_an_offer_over_the_cap_aborts(self):
        hot = self.opened()
        t, got = self.receive_in_thread(hot, {"pubkey"})
        self.offer(1, "pubkey", b"x", nbytes=ol.KINDS["pubkey"] + 1)
        self.assertEqual(self.peer.read_type("ABORT")[2], ["too-large"])
        t.join(3)
        self.assertIsInstance(got["error"], ol.Aborted)

    def test_a_compressed_bomb_is_stopped_at_the_cap(self):
        hot = self.opened()
        t, got = self.receive_in_thread(hot, {"pubkey"})
        small = b"tiny"
        self.offer(1, "pubkey", small, compressed=zlib.compress(b"\0" * (4 * 1024 * 1024)))  # claims 4 bytes, inflates to 4 MiB
        self.assertEqual(self.peer.read_type("ABORT")[2], ["too-large"])
        t.join(3)
        self.assertIsInstance(got["error"], ol.Aborted)

    def test_lines_of_another_session_are_ignored(self):
        hot = self.opened()
        self.peer.write(ol.frame("ABORT", "ffffffff", "stop"))
        self.peer.write(ol.frame("PING", "ffffffff", 1))
        self.assertIsNone(self.peer.read(0.5))
        self.assertIsNone(hot.aborted)
        self.assertEqual(hot.counts["stale"], 2)

    def test_the_cold_side_shows_only_printable_event_text(self):
        self.link = cold = ol.Link(self.slave, 9600, "cold", on_event=lambda c, t: seen.append((c, t)), pace=None)
        seen = []
        cold.reply_timeout = 0.3
        t = threading.Thread(target=cold.start, args=("test", 5), daemon=True)
        t.start()
        hello = self.peer.read_type("HELLO")
        self.assertEqual(hello[2], [ol.VERSION, "test"])
        sid = hello[1]
        self.peer.write(ol.frame("READY", sid, ol.VERSION))
        t.join(3)
        line = ol.frame("EVENT", sid, 1, "sync", ol.b64e("50%\x1b]0;owned\x07 done".encode()))
        self.peer.write(line)
        self.peer.write(line)  # a repeated line is shown once
        time.sleep(0.3)
        self.assertEqual(seen, [("sync", "50%?]0;owned? done")])

    def test_the_cold_side_gives_up_when_nothing_answers(self):
        self.link = cold = ol.Link(self.slave, 9600, "cold", pace=None)
        cold.reply_timeout = 0.2
        with self.assertRaises(ol.LinkError):
            cold.start("test", timeout=1)

    def test_a_refused_goal_reaches_the_cold_side(self):
        a, b = pty()
        mb, sb = pty()
        relay = ol.Relay(a, mb)
        cold = ol.Link(b, 9600, "cold", pace=None)
        hot = ol.Link(sb, 9600, "hot", goals={"status"}, pace=None)
        try:
            with self.assertRaises(ol.Aborted):
                cold.start("test", timeout=5)
        finally:
            relay.stop.set()
            cold.stop()
            hot.stop()
            for fd in (a, b, mb, sb):
                os.close(fd)


class SessionTest(unittest.TestCase):
    def session(self, loss, damage, dup, size):
        m1, s1 = pty()
        m2, s2 = pty()
        relay = ol.Relay(m1, m2, loss, damage, dup, seed=3)
        cold = ol.Link(s1, 9600, "cold", idle_timeout=30, pace=None)
        hot = ol.Link(s2, 9600, "hot", goals={"test"}, idle_timeout=30, pace=None)
        cold.reply_timeout = hot.reply_timeout = 0.3
        cold.retries = hot.retries = 30
        try:
            out = io.StringIO()
            return ol.run_session(cold, hot, size, out=out), relay.spoiled, out.getvalue()
        finally:
            relay.stop.set()
            cold.stop()
            hot.stop()
            for fd in (m1, s1, m2, s2):
                os.close(fd)

    def test_clean(self):
        ok, _, text = self.session(0, 0, 0, 50000)
        self.assertTrue(ok, text)
        self.assertIn("resent chunks: cold 0, hot 0", text, "a clean link must not resend (a message sent a moment "
                      "before the other side called receive() used to be dropped and sent again whole)")

    def test_a_bad_light_path_still_delivers_every_byte(self):
        ok, spoiled, text = self.session(0.25, 0.10, 0.05, 50000)
        self.assertTrue(ok, text)
        self.assertGreater(spoiled["dropped"], 20)
        self.assertGreater(spoiled["damaged"], 5)


if __name__ == "__main__":
    unittest.main()
