"""Tests for tools/serial_test.py (the serial link's error-rate tool). No hardware: a pseudo-terminal stands in."""
import io
import os
import random
import sys
import unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "tools"))
import serial_test  # noqa: E402


class PacketTest(unittest.TestCase):
    def test_a_packet_reads_back_and_any_change_is_caught(self):
        p = serial_test.packet(42, 100, random.Random(1)).rstrip(b"\n")
        self.assertEqual(serial_test.parse(p), (42, True))
        self.assertTrue(all(32 < c < 127 for c in p), "printable, like the MQR1 frames")
        for i in (25, 60, len(p) - 1):
            b = bytearray(p)
            b[i] ^= 0x01
            self.assertEqual(serial_test.parse(bytes(b)), (42, False))
        self.assertIsNone(serial_test.parse(b"noise"))
        self.assertIsNone(serial_test.parse(b"ST1:xxxxxxxx:00000000:abc"))

    def test_counts_good_damaged_missing_and_repeated(self):
        s, rng = serial_test.Stats(), random.Random(2)
        lines = [serial_test.packet(i, 50, rng).rstrip(b"\n") for i in range(10)]
        bad = bytearray(lines[3])
        bad[30] ^= 0x01
        for i in (0, 1, 2):
            s.line(lines[i])
        s.line(bytes(bad))  # 3 damaged
        s.line(lines[6])  # 4 and 5 missing
        s.line(lines[6])  # repeated
        s.line(b"\x00\xff junk")
        self.assertEqual((s.good, s.damaged, s.missing, s.duplicates, s.garbage), (4, 1, 2, 1, 1))
        with redirect_stdout(io.StringIO()):
            s.report(9600, sent=10)
        self.assertEqual(s.missing, 5)  # 7, 8 and 9 never came

    def test_selftest_over_a_pseudo_terminal(self):
        out = io.StringIO()
        with redirect_stdout(out):
            rc = serial_test.main(["selftest"])
        self.assertEqual(rc, 0, out.getvalue())
        self.assertIn("54 good, 3 damaged (CRC), 3 missing", out.getvalue())


if __name__ == "__main__":
    unittest.main()
