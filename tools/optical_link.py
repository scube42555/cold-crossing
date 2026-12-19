#!/usr/bin/env python3
"""Optical link, layer 1 (OPTICAL-DESIGN.md section 4, phase L1): framing, CRC, selective repeat and sessions over a
serial port whose TX and RX each run through a one-way light beam.

Python standard library only, so it runs on Tails as it is. Nothing here reads a secret, writes a file or runs a
program: it moves bytes of a declared kind, within that kind's cap, and hands them to the caller (L2 and L4 do the rest).

    python3 tools/optical_link.py selftest [--loss 0.1] [--damage 0.05] [--dup 0.05] [--size 200000]
        a cold and a hot side over two pseudo-terminals joined by a relay that drops, damages and repeats lines
    python3 tools/optical_link.py pair <cold port> <hot port> [--baud 38400] [--size 20000]
        milestone H2: two adapters on ONE machine, each one's TX shining into the other's RX. A session in both
        directions, with the time and the resends. Never across two machines with a wire.

Lines are printable ASCII:  OL1 <TYPE> <session> <fields...> <crc32 of everything between "OL1 " and " <crc>">
A line that fails the CRC, the format or the session is dropped and counted; nothing in it is used.

Rules kept here (OPTICAL-DESIGN.md section 3):
- the cold side starts a session (HELLO); the hot side only answers, one session at a time;
- a receiver accepts only the kinds the caller is waiting for, each within its cap (decompression capped too), and
  aborts the session on anything else;
- one message at a time in each direction, numbered from 1; stale and repeated lines are ignored;
- event texts from the other side are reduced to printable characters before anyone shows them.
"""
import argparse
import base64
import binascii
import hashlib
import itertools
import os
import queue
import random
import re
import secrets
import select
import sys
import termios
import threading
import time
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from serial_test import BAUDS, choose_port, configure, drain, open_port  # noqa: E402

VERSION = "1"
MAX_LINE = 600           # bytes in a line, newline included
CHUNK = 400              # base64url characters in a DATA line (300 bytes)
MAX_RANGES = 380         # characters of chunk ranges in one STATUS line
KINDS = {                # OPTICAL-DESIGN.md section 5: the kinds and their caps (bytes, before compression)
    "pubkey": 16 * 1024,
    "snapshot": 4 * 1024 * 1024,
    "zswapfeed": 4 * 1024 * 1024,
    "contractfeed": 1024 * 1024,
    "tx": 1024 * 1024,
    "receipt": 4 * 1024,
    "recipient": 1024,   # G5: hot -> cold, one proposed address, only when the cold side asks (goal ...-to-from-hot)
    "cardanoreq": 2 * 1024,     # G6: cold -> hot, the ADA payment asked for (from, to, amount)
    "cunsigned": 256 * 1024,    # G6: hot -> cold, cardano-unsigned.json (cardano-build)
    "cwitness": 4 * 1024,       # G6: cold -> hot, cardano-witness.json (cardano-sign): a signature, public
    "lockreq": 2 * 1024,        # G6 lock: cold -> hot, the lock asked for (from, size, destination and its seal)
    "bpending": 256 * 1024,     # G6 mint: hot -> cold, bridge-pending.json (bridge-scan)
    "bpayin": 1024 * 1024,      # G6 payout, mark-paid: hot -> cold, bridge-payout-input.json (bridge-payout-prep)
    "bpayout": 64 * 1024,       # G6 payout: cold -> hot, bridge-payout.json (the transaction and the cold share's signature)
    "settleplan": 1024,         # G7 settle: cold -> hot, the round's counts (mints, payouts, marks); the hot side does no more
    "settlestep": 1024,         # G7 settle: cold -> hot, the next act (mint, pay, mark), skip (nothing to send for it) or done
    "btranche": 256 * 1024,     # G8 tranche-pay: cold -> hot, bridge-tranche.json (up to 20 held payouts, each signed by the cold share)
}
TYPES = {"HELLO", "READY", "OFFER", "DATA", "PING", "STATUS", "EVENT", "ABORT"}
CONTROL = {"HELLO", "READY", "STATUS", "EVENT", "ABORT"}  # sent ahead of queued data
FIELD = re.compile(r"^[A-Za-z0-9_,\-]{1,%d}$" % CHUNK)
SID = re.compile(r"^[0-9a-f]{8}$")
NUM = re.compile(r"^[0-9]{1,9}$")
WORD = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
KIND = re.compile(r"^[a-z]{1,12}$")
SHA = re.compile(r"^[0-9a-f]{64}$")
B64 = re.compile(r"^[A-Za-z0-9_-]{1,%d}$" % CHUNK)
RANGES = re.compile(r"^[0-9]{1,9}(-[0-9]{1,9})?(,[0-9]{1,9}(-[0-9]{1,9})?)*$")
PACE = 0.9               # share of the line rate the writer uses (see _writer)
KEEPALIVE = 20.0         # seconds without sending anything in a session: send EVENT alive
EVENT_TEXT = 200         # bytes of event text


class LinkError(Exception):
    """The link or the session failed; the message says what to check."""


class Aborted(LinkError):
    """The session was ended by ABORT, from this side or the other."""


# ---- lines -------------------------------------------------------------------------------------------------------

def frame(kind, sid, *fields):
    body = " ".join((kind, sid) + tuple(str(f) for f in fields))
    if kind not in TYPES or not SID.match(sid) or not all(FIELD.match(str(f)) for f in fields):
        raise ValueError("not a valid line: %r" % body[:80])
    line = ("OL1 %s %08x\n" % (body, zlib.crc32(body.encode()))).encode()
    if len(line) > MAX_LINE:
        raise ValueError("line too long")
    return line


def parse_line(line):
    """(TYPE, session, [fields]) for a well-formed line with a good CRC, else None. `line` is without its newline."""
    if len(line) >= MAX_LINE or not line.startswith(b"OL1 ") or len(line) < 4 + 4 + 1 + 8 + 1 + 8:
        return None
    try:
        text = line.decode("ascii")
    except UnicodeDecodeError:
        return None
    body, sep, crc = text[4:].rpartition(" ")
    if not sep or not re.match(r"^[0-9a-f]{8}$", crc) or int(crc, 16) != zlib.crc32(body.encode()):
        return None
    parts = body.split(" ")
    if len(parts) < 2 or parts[0] not in TYPES or not SID.match(parts[1]):
        return None
    if not all(FIELD.match(f) for f in parts[2:]):
        return None
    return parts[0], parts[1], parts[2:]


def b64e(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def b64d(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def encode_ranges(missing):
    """Sorted chunk numbers as '0-4,9', cut at MAX_RANGES characters (the rest is asked for in the next round)."""
    out = []
    for _, group in itertools.groupby(enumerate(sorted(missing)), lambda p: p[1] - p[0]):
        g = [v for _, v in group]
        part = str(g[0]) if len(g) == 1 else "%d-%d" % (g[0], g[-1])
        if len(",".join(out + [part])) > MAX_RANGES:
            break
        out.append(part)
    return ",".join(out)


def decode_ranges(text, n):
    """The chunk numbers in '0-4,9', each below n; None if malformed."""
    if not RANGES.match(text):
        return None
    got = set()
    for part in text.split(","):
        a, _, b = part.partition("-")
        lo, hi = int(a), int(b or a)
        if lo > hi or hi >= n:
            return None
        got.update(range(lo, hi + 1))
    return got


def max_chunks(cap):
    compressed = cap + (cap >> 12) + (cap >> 14) + 64  # zlib's compressBound, with room
    return -(-((compressed * 4 + 2) // 3) // CHUNK)


# Lines of a Node crash that are not its reason: the version line, stack frames, the source line and its caret.
_NOISE = re.compile(r"^(Node\.js v\d|at |\^+$|file:///|throw |\}\)?;?$|\{$)")
_ERROR = re.compile(r"^(?:[A-Za-z]*Error)(?: \[[A-Z_]+\])?: (.+)$")


def reason(text):
    """Why a script stopped, from its output: the message of its last `Error: ...` line (a Node crash prints it above
    the stack and ends with its version line), else the last line that is not part of a stack trace, else "no output"."""
    lines = [x.strip() for x in text.split("\n") if x.strip()]
    for line in reversed(lines):
        m = _ERROR.match(line)
        if m:
            return printable(m.group(1)[:200])
    for line in reversed(lines):
        if not _NOISE.match(line):
            return printable(line[:200])
    return printable(lines[-1][:200]) if lines else "no output"


def printable(text):
    return "".join(c if c.isprintable() else "?" for c in text)


# ---- the link ----------------------------------------------------------------------------------------------------

class _Incoming:
    def __init__(self, msg, kind, nbytes, n, sha):
        self.msg, self.kind, self.nbytes, self.n, self.sha = msg, kind, nbytes, n, sha
        self.chunks = {}
        self.failures = 0


class Link:
    """One end of the link. `role` is "cold" (starts sessions) or "hot" (answers them, for the goals in `goals`).

    Cold:  link.start(goal); link.send(kind, data); kind, data = link.receive({"snapshot"}); link.end()
    Hot:   goal = link.wait_hello(); kind, data = link.receive({"pubkey"}); link.event("sync", "syncing"); link.send(...)
    """

    def __init__(self, fd, baud, role, goals=(), log=None, on_event=None, idle_timeout=120.0, retries=12, pace=PACE):
        if role not in ("cold", "hot"):
            raise ValueError("role is cold or hot")
        self.fd, self.baud, self.role = fd, baud, role
        self.pace = pace          # None: write as fast as the port takes it (pseudo-terminals in the tests)
        self.free_at = 0.0        # when the line is free for the next one, at the paced rate
        self.goals = set(goals)
        self.log = log or (lambda text: None)
        self.on_event = on_event or (lambda code, text: None)
        self.idle_timeout, self.retries = idle_timeout, retries
        self.reply_timeout = 1.0 + 3 * MAX_LINE * 10 / (baud * (pace or 1))  # one PING out, one STATUS back, one line in the way
        self.cv = threading.Condition()
        self.out = queue.PriorityQueue()
        self.order = itertools.count()
        self.pending = 0
        self.stopping = threading.Event()
        self.counts = {"lines": 0, "bad": 0, "stale": 0, "sent": 0, "resent": 0, "pings": 0}
        self._reset(None)
        self.ended = {}  # recent closed sessions -> the next message number they had not taken (to answer late PINGs)
        self.last_sent = time.monotonic()
        self.threads = [threading.Thread(target=self._reader, daemon=True), threading.Thread(target=self._writer, daemon=True)]
        for t in self.threads:
            t.start()

    def _reset(self, sid, goal=None):
        self.sid, self.goal = sid, goal
        self.ready = False
        self.aborted = None
        self.next_out, self.next_in = 1, 1
        self.status = {}          # my message -> (serial, word, ranges)
        self.status_serial = 0
        self.expect = set()       # the kinds receive() is waiting for
        self.incoming = None
        self.inbox = []           # finished messages: (kind, payload)
        self.event_out = 0        # events are numbered, so a repeated line is shown once
        self.event_in = 0
        self.last_heard = time.monotonic()

    def _remember(self, sid, next_in):
        self.ended[sid] = next_in
        while len(self.ended) > 16:
            self.ended.pop(next(iter(self.ended)))

    # -- the threads --

    def _put(self, line, control=False):
        with self.cv:
            self.pending += 1
        self.out.put((0 if control else 1, next(self.order), line))

    def _writer(self):
        while not self.stopping.is_set():
            try:
                _, _, line = self.out.get(timeout=0.5)
            except queue.Empty:
                with self.cv:
                    if not self.sid or self.aborted or time.monotonic() - self.last_sent <= KEEPALIVE:
                        continue
                    self.event_out += 1
                    line = frame("EVENT", self.sid, self.event_out, "alive", b64e(b"-"))
                    self.last_sent = time.monotonic()
                self._put(line, control=True)
                continue
            if self.pace:
                # No faster than `pace` of what the baud carries, so the adapter is never kept full: insurance after
                # an FT232R on Tails once stalled with bytes stuck when it was (OPTICAL-DESIGN.md, "Measured so far").
                now = time.monotonic()
                if self.free_at > now:
                    time.sleep(self.free_at - now)
                self.free_at = max(self.free_at, now) + len(line) * 10 / (self.pace * self.baud)
            view = memoryview(line)
            try:
                while view:
                    n = os.write(self.fd, view)
                    view = view[n:]
            except OSError as e:
                self.log("write failed: %s" % e)
            with self.cv:
                self.pending -= 1
                self.counts["sent"] += 1
                self.last_sent = time.monotonic()
                self.cv.notify_all()

    def _reader(self):
        buf, skipping = b"", False
        while not self.stopping.is_set():
            try:
                r, _, _ = select.select([self.fd], [], [], 0.2)
                if not r:
                    continue
                chunk = os.read(self.fd, 4096)
            except OSError:
                time.sleep(0.2)
                continue
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                if skipping:
                    skipping = False
                    with self.cv:
                        self.counts["bad"] += 1
                    continue
                self._line(line.rstrip(b"\r"))
            if len(buf) >= MAX_LINE:  # no newline where one must be: drop up to the next one
                buf, skipping = b"", True

    def flush(self):
        """Wait until every queued line has been written and has left the adapter."""
        with self.cv:
            self.cv.wait_for(lambda: self.pending == 0 or self.stopping.is_set())
        stuck = drain(self.fd, self.baud)  # bounded: tcdrain waits forever if the adapter stops sending
        if stuck:
            self.log("the adapter stopped sending with %d bytes queued: try another USB port" % stuck)

    def stop(self):
        self.stopping.set()
        for t in self.threads:
            t.join(2)

    # -- what arrives --

    def _line(self, line):
        p = parse_line(line)
        with self.cv:
            if p is None:
                self.counts["bad"] += 1
                return
            kind, sid, f = p
            self.counts["lines"] += 1
            try:
                if kind == "HELLO":
                    self._hello(sid, f)
                elif sid in self.ended:
                    self.counts["stale"] += 1
                    # The other side's last PING may come after we closed (our "done" was lost): answer it, statelessly.
                    if kind == "PING" and len(f) == 1 and NUM.match(f[0]) and int(f[0]) < self.ended[sid]:
                        self._put(frame("STATUS", sid, int(f[0]), "done"), control=True)
                elif sid != self.sid:
                    self.counts["stale"] += 1
                else:
                    self.last_heard = time.monotonic()
                    getattr(self, "_on_" + kind.lower())(f)
            except _Refuse as e:
                self._abort_locked(str(e))
            self.cv.notify_all()

    def _hello(self, sid, f):
        if self.role != "hot" or len(f) != 2 or sid in self.ended:
            self.counts["stale"] += 1
            return
        if self.sid == sid:  # our READY was lost: say it again
            self._put(frame("READY", sid, VERSION), control=True)
            return
        if self.sid is not None:  # one session at a time
            self.counts["stale"] += 1
            return
        version, goal = f
        if version != VERSION or goal not in self.goals:
            self.log("refused a session: version %s, goal %s" % (printable(version), printable(goal)))
            self._put(frame("ABORT", sid, "unknown-goal" if version == VERSION else "version"), control=True)
            self._remember(sid, 1)
            return
        self._reset(sid, goal)
        self._put(frame("READY", sid, VERSION), control=True)
        self.log("session %s: %s" % (sid, goal))

    def _on_ready(self, f):
        if self.role == "cold" and f == [VERSION]:
            self.ready = True

    def _on_abort(self, f):
        self.aborted = "the other side: %s" % printable(f[0] if f else "-")

    def _on_event(self, f):
        if len(f) != 3 or not NUM.match(f[0]) or not WORD.match(f[1]):
            raise _Refuse("bad-event")
        try:
            text = b64d(f[2])[:EVENT_TEXT].decode("utf-8", "replace")
        except (binascii.Error, ValueError):
            raise _Refuse("bad-event")
        n = int(f[0])
        if n <= self.event_in:
            return  # a repeat, or one overtaken by a later event
        self.event_in = n
        if f[1] != "alive":
            self.on_event(f[1], printable(text))

    def _on_offer(self, f):
        if len(f) != 5 or not NUM.match(f[0]) or not KIND.match(f[1]) or not NUM.match(f[2]) or not NUM.match(f[3]) or not SHA.match(f[4]):
            raise _Refuse("bad-offer")
        msg, kind, nbytes, n, sha = int(f[0]), f[1], int(f[2]), int(f[3]), f[4]
        if msg < self.next_in:
            return  # an old one, already taken
        if msg > self.next_in:
            raise _Refuse("out-of-order")
        if self.incoming:
            if (self.incoming.kind, self.incoming.nbytes, self.incoming.n, self.incoming.sha) != (kind, nbytes, n, sha):
                raise _Refuse("offer-changed")
            return
        if kind not in KINDS:
            raise _Refuse("unexpected-kind")
        if not self.expect:
            # Not waiting yet: the other side often starts its next message a moment before this side calls
            # receive(). Hold one message (its kind is checked when receive() asks); a second gets "wait" to a PING.
            if self.inbox:
                return
        elif kind not in self.expect:
            raise _Refuse("unexpected-kind")
        if nbytes > KINDS[kind]:
            raise _Refuse("too-large")
        if not 1 <= n <= max_chunks(KINDS[kind]):
            raise _Refuse("bad-offer")
        self.incoming = _Incoming(msg, kind, nbytes, n, sha)

    def _on_data(self, f):
        if len(f) != 3 or not NUM.match(f[0]) or not NUM.match(f[1]) or not B64.match(f[2]):
            raise _Refuse("bad-data")
        inc = self.incoming
        if inc is None or int(f[0]) != inc.msg:
            return  # no offer seen yet, or an old message
        i = int(f[1])
        if i >= inc.n:
            raise _Refuse("bad-data")
        inc.chunks.setdefault(i, f[2])
        if len(inc.chunks) == inc.n:
            self._finish(inc)

    def _finish(self, inc):
        text = "".join(inc.chunks[i] for i in range(inc.n))
        ok = all(len(inc.chunks[i]) == CHUNK for i in range(inc.n - 1))
        payload = None
        if ok:
            try:
                d = zlib.decompressobj()
                payload = d.decompress(b64d(text), KINDS[inc.kind] + 1)
                if len(payload) > inc.nbytes or d.unconsumed_tail:
                    raise _Refuse("too-large")
                ok = d.eof and len(payload) == inc.nbytes and hashlib.sha256(payload).hexdigest() == inc.sha
            except (binascii.Error, ValueError, zlib.error):
                ok = False
        if not ok:
            inc.failures += 1
            inc.chunks.clear()  # start over: a damaged line that passed its CRC
            if inc.failures >= 3:
                raise _Refuse("hash-mismatch")
            return
        self.inbox.append((inc.kind, payload))
        self.incoming = None
        self.next_in += 1
        self._put(frame("STATUS", self.sid, inc.msg, "done"), control=True)

    def _on_ping(self, f):
        if len(f) != 1 or not NUM.match(f[0]):
            raise _Refuse("bad-ping")
        msg = int(f[0])
        self.counts["pings"] += 1
        if msg < self.next_in:
            self._put(frame("STATUS", self.sid, msg, "done"), control=True)
        elif msg > self.next_in:
            raise _Refuse("out-of-order")
        elif self.incoming:
            missing = [i for i in range(self.incoming.n) if i not in self.incoming.chunks]
            self._put(frame("STATUS", self.sid, msg, "need", encode_ranges(missing)), control=True)
        elif self.expect:
            self._put(frame("STATUS", self.sid, msg, "offer"), control=True)
        else:
            self._put(frame("STATUS", self.sid, msg, "wait"), control=True)

    def _on_status(self, f):
        if len(f) not in (2, 3) or not NUM.match(f[0]) or f[1] not in ("done", "need", "offer", "wait") or (f[1] == "need") != (len(f) == 3):
            raise _Refuse("bad-status")
        self.status_serial += 1
        self.status[int(f[0])] = (self.status_serial, f[1], f[2] if len(f) == 3 else None)

    # -- what the caller does --

    def _check(self):
        """Inside the lock: raise if the session is over or the other side has gone quiet."""
        if self.aborted:
            raise Aborted("session aborted (%s)" % self.aborted)
        if time.monotonic() - self.last_heard > self.idle_timeout:
            self._abort_locked("quiet")
            raise LinkError("nothing heard from the other side for %d s: check the light path and that it is running." % self.idle_timeout)

    def _abort_locked(self, reason):
        if self.sid and not self.aborted:
            for _ in range(3):
                self._put(frame("ABORT", self.sid, reason), control=True)
            self.aborted = "this side: %s" % reason
            self.log("aborted: %s" % reason)

    def abort(self, reason):
        with self.cv:
            self._abort_locked(reason if WORD.match(reason) else "aborted")
            self.cv.notify_all()

    def start(self, goal, timeout=30.0):
        """Cold: open a session for `goal` and wait for the hot side's READY."""
        if self.role != "cold" or not WORD.match(goal):
            raise ValueError("only the cold side starts a session, with a goal of lowercase letters")
        with self.cv:
            self._reset(secrets.token_hex(4), goal)
            sid = self.sid
        end = time.monotonic() + timeout
        while True:
            self._put(frame("HELLO", sid, VERSION, goal), control=True)
            with self.cv:
                self.cv.wait_for(lambda: self.ready or self.aborted, self.reply_timeout)
                if self.aborted:
                    raise Aborted("the hot side refused the session (%s)" % self.aborted)
                if self.ready:
                    self.last_heard = time.monotonic()
                    return sid
            if time.monotonic() > end:
                raise LinkError("no answer from the hot side in %d s: is it running, and is the light path lined up both ways?" % timeout)

    def wait_hello(self, timeout=None):
        """Hot: wait for a cold side to open a session; returns its goal."""
        with self.cv:
            if not self.cv.wait_for(lambda: self.sid is not None, timeout):
                raise LinkError("no session started")
            return self.goal

    def event(self, code, text):
        """A progress line for the other side to show (fire and forget)."""
        if not WORD.match(code):
            raise ValueError("event code: lowercase letters, digits and dashes")
        with self.cv:
            if self.sid and not self.aborted:
                self.event_out += 1
                self._put(frame("EVENT", self.sid, self.event_out, code, b64e(text.encode()[:EVENT_TEXT]) or "-"), control=True)

    def send(self, kind, payload):
        """Send one message and return when the other side has it, whole and checked."""
        if kind not in KINDS or len(payload) > KINDS[kind]:
            raise ValueError("%s: unknown kind or over its cap" % kind)
        with self.cv:
            self._check()
            sid, msg = self.sid, self.next_out
            self.next_out += 1
        text = b64e(zlib.compress(payload, 9))
        chunks = [text[i:i + CHUNK] for i in range(0, len(text), CHUNK)]
        offer = frame("OFFER", sid, msg, kind, len(payload), len(chunks), hashlib.sha256(payload).hexdigest())
        data = [frame("DATA", sid, msg, i, c) for i, c in enumerate(chunks)]
        self._put(offer)
        for line in data:
            self._put(line)
        silent, stalled, best = 0, 0, len(chunks) + 1  # PINGs in a row with no answer; answers in a row with no progress
        while True:
            self.flush()
            with self.cv:
                self._check()
                before = self.status[msg][0] if msg in self.status else 0
                if msg in self.status and self.status[msg][1] == "done":
                    return
            self._put(frame("PING", sid, msg))
            self.flush()
            with self.cv:
                self.cv.wait_for(lambda: self.aborted or (msg in self.status and self.status[msg][0] > before), self.reply_timeout)
                self._check()
                if msg not in self.status or self.status[msg][0] <= before:
                    silent += 1
                    if silent > self.retries:
                        self._abort_locked("no-reply")
                        raise LinkError("the other side stopped answering (%d PINGs): check the light path." % silent)
                    continue
                silent = 0
                _, word, ranges = self.status[msg]
            if word == "done":
                return
            if word == "wait":  # the other side is not ready to receive yet: not a failure
                time.sleep(self.reply_timeout)
                continue
            if word == "offer":
                again = set(range(len(chunks)))
                self._put(offer)
            else:
                again = decode_ranges(ranges, len(chunks))
                if not again:
                    self.abort("bad-status")
                    raise Aborted("the other side asked for chunks that do not exist")
            stalled = 0 if len(again) < best else stalled + 1
            best = min(best, len(again))
            if stalled > self.retries:
                self.abort("no-progress")
                raise LinkError("the same chunks keep getting lost: lower the speed or improve the light path.")
            with self.cv:
                self.counts["resent"] += len(again)
            for i in sorted(again):
                self._put(data[i])

    def receive(self, kinds, timeout=None):
        """Wait for one message of one of `kinds`; returns (kind, payload). Any other kind aborts the session."""
        kinds = set(kinds)
        if not kinds or not kinds <= set(KINDS):
            raise ValueError("unknown kinds: %s" % sorted(kinds - set(KINDS)))
        end = None if timeout is None else time.monotonic() + timeout
        with self.cv:
            self.expect = kinds
            try:
                while True:
                    held = [m.kind for m in [self.incoming] if m] + [k for k, _ in self.inbox]
                    if any(k not in kinds for k in held):  # one that came before this step asked: rule 2 still holds
                        self._abort_locked("unexpected-kind")
                        self.cv.notify_all()
                    self._check()
                    if self.inbox:
                        break
                    if end is not None and time.monotonic() > end:
                        raise LinkError("nothing of kind %s arrived in time" % "/".join(sorted(kinds)))
                    self.cv.wait(0.5)
                return self.inbox.pop(0)
            finally:
                self.expect = set()

    def end(self, linger=None):
        """Close the session. The receiver of the last message lingers, answering PINGs, until the other side is quiet."""
        linger = 3 * self.reply_timeout if linger is None else linger
        while True:
            with self.cv:
                if self.aborted or self.sid is None or time.monotonic() - self.last_heard >= linger:
                    break
            time.sleep(0.1)
        self.flush()
        with self.cv:
            if self.sid:
                self._remember(self.sid, self.next_in)
            self._reset(None)


class _Refuse(Exception):
    """Raised inside the reader: abort the session with this reason."""


# ---- tests without hardware, and milestone H2 --------------------------------------------------------------------

def _pty():
    master, slave = os.openpty()
    configure(slave, 9600)
    attrs = termios.tcgetattr(master)
    attrs[0] = attrs[1] = attrs[3] = 0
    termios.tcsetattr(master, termios.TCSANOW, attrs)
    return master, slave


class Relay:
    """Joins two pseudo-terminal masters and spoils some lines on the way: dropped, one bit flipped, or repeated."""

    def __init__(self, a, b, loss=0.0, damage=0.0, dup=0.0, seed=1):
        self.rng = random.Random(seed)
        self.loss, self.damage, self.dup = loss, damage, dup
        self.spoiled = {"dropped": 0, "damaged": 0, "repeated": 0}
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.threads = [threading.Thread(target=self._run, args=(a, b), daemon=True), threading.Thread(target=self._run, args=(b, a), daemon=True)]
        for t in self.threads:
            t.start()

    def _run(self, src, dst):
        buf = b""
        while not self.stop.is_set():
            r, _, _ = select.select([src], [], [], 0.1)
            if not r:
                continue
            try:
                buf += os.read(src, 4096)
            except OSError:
                return
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                with self.lock:
                    x = self.rng.random()
                    if x < self.loss:
                        self.spoiled["dropped"] += 1
                        continue
                    out = [line]
                    if x < self.loss + self.damage and line:
                        b = bytearray(line)
                        b[self.rng.randrange(len(b))] ^= 1 << self.rng.randrange(7)
                        if b"\n" not in b:
                            out = [bytes(b)]
                            self.spoiled["damaged"] += 1
                    elif x < self.loss + self.damage + self.dup:
                        out = [line, line]
                        self.spoiled["repeated"] += 1
                for o in out:
                    os.write(dst, o + b"\n")


def run_session(cold, hot, size, out=sys.stdout):
    """A test session: cold sends a pubkey-sized message, hot answers with `size` random bytes, cold sends a tx back."""
    rng = random.Random(7)
    pub = bytes(rng.randrange(256) for _ in range(3000))
    big = bytes(rng.randrange(256) for _ in range(size))  # random: does not compress, so every byte crosses
    tx = bytes(rng.randrange(256) for _ in range(20000))
    result = {}

    def hot_side():
        try:
            goal = hot.wait_hello(60)
            kind, data = hot.receive({"pubkey"})
            hot.event("sync", "syncing (a stand-in)")
            hot.send("snapshot", big)
            kind2, data2 = hot.receive({"tx"})
            hot.send("receipt", b'{"tx":"stand-in"}')
            hot.end()
            result["hot"] = (goal, kind, data == pub, kind2, data2 == tx)
        except Exception as e:  # reported below
            result["hot"] = e

    t = threading.Thread(target=hot_side, daemon=True)
    t.start()
    t0 = time.monotonic()
    cold.start("test")
    cold.send("pubkey", pub)
    kind, data = cold.receive({"snapshot"})
    t1 = time.monotonic()
    cold.send("tx", tx)
    kind2, receipt = cold.receive({"receipt"})
    cold.end()
    t.join(30)
    secs = time.monotonic() - t0
    ok = data == big and kind == "snapshot" and kind2 == "receipt" and result.get("hot") == ("test", "pubkey", True, "tx", True)
    print("  hot side: %s" % (result.get("hot"),), file=out)
    print("  %d bytes hot->cold in %.1f s; whole session %.1f s; resent chunks: cold %d, hot %d; bad lines heard: cold %d, hot %d"
          % (size, t1 - t0, secs, cold.counts["resent"], hot.counts["resent"], cold.counts["bad"], hot.counts["bad"]), file=out)
    return ok


def cmd_selftest(a):
    ok = True
    for title, loss, damage, dup in (("clean", 0, 0, 0), ("spoiled", a.loss, a.damage, a.dup)):
        m1, s1 = _pty()
        m2, s2 = _pty()
        relay = Relay(m1, m2, loss, damage, dup)
        events = []
        cold = Link(s1, 9600, "cold", log=lambda t: None, on_event=lambda c, t: events.append((c, t)), idle_timeout=30, pace=None)
        hot = Link(s2, 9600, "hot", goals={"test"}, idle_timeout=30, pace=None)
        cold.reply_timeout = hot.reply_timeout = 0.3  # a pseudo-terminal is fast
        cold.retries = hot.retries = 30               # and with 0.3 s per try, patience is cheap
        print("%s run (lines lost %.0f%%, damaged %.0f%%, repeated %.0f%%):" % (title, 100 * loss, 100 * damage, 100 * dup))
        try:
            good = run_session(cold, hot, a.size)
        except LinkError as e:
            print("  FAILED: %s" % e)
            good = False
        print("  relay: %s; events seen on cold: %s" % (relay.spoiled, events))
        # Events are progress lines, sent once: on a spoiled path one may be lost, never shown twice.
        ok = ok and good and (events == [("sync", "syncing (a stand-in)")] if title == "clean" else len(events) <= 1)
        relay.stop.set()
        cold.stop()
        hot.stop()
        for fd in (m1, s1, m2, s2):
            os.close(fd)
    print("SELFTEST " + ("PASSED" if ok else "FAILED"))
    return 0 if ok else 1


def cmd_pair(a):
    if a.baud not in BAUDS:
        raise SystemExit("--baud must be one of %s." % ", ".join(map(str, sorted(BAUDS))))
    fa, fb = open_port(a.cold, a.baud, True), open_port(a.hot, a.baud, True)
    cold = Link(fa, a.baud, "cold", log=print, on_event=lambda c, t: print("  event: %s %s" % (c, t)))
    hot = Link(fb, a.baud, "hot", goals={"test"}, log=print)
    print("Session over %s (cold) and %s (hot) at %d baud; %d bytes hot->cold. Each TX must shine into the other's RX." % (a.cold, a.hot, a.baud, a.size))
    try:
        ok = run_session(cold, hot, a.size)
    except LinkError as e:
        print("FAILED: %s" % e)
        ok = False
    finally:
        cold.stop()
        hot.stop()
    print("Verdict: " + ("the session completed and every message checked." if ok else "FAILED."))
    return 0 if ok else 1


def main(argv=None):
    ap = argparse.ArgumentParser(description="Optical link layer 1: framing, CRC, resends, sessions.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("selftest", help="cold and hot over pseudo-terminals, with lines lost, damaged and repeated")
    s.add_argument("--loss", type=float, default=0.10)
    s.add_argument("--damage", type=float, default=0.05)
    s.add_argument("--dup", type=float, default=0.05)
    s.add_argument("--size", type=int, default=200000)
    p = sub.add_parser("pair", help="milestone H2: two adapters on one machine, lit both ways")
    p.add_argument("cold")
    p.add_argument("hot")
    p.add_argument("--baud", type=int, default=38400, help="the same on both sides (default 38400, the speed every run over light used)")
    p.add_argument("--size", type=int, default=20000)
    a = ap.parse_args(argv)
    return {"selftest": cmd_selftest, "pair": cmd_pair}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
