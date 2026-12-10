#!/usr/bin/env python3
"""Error-rate test for a serial link between two USB-UART adapters: a wire first, then the optical link.

Python standard library only (termios), so it runs on Tails as it is. It sends lines of printable text with a sequence
number and a CRC-32, like the MQR1 frames the link will carry, and the receiver counts the packets that arrive good,
damaged or not at all, and the throughput.

    python3 tools/serial_test.py list
    python3 tools/serial_test.py loopback /dev/ttyUSB0 [--baud 9600] [--seconds 10] [--size 200]
        one adapter, its TX wired (or lit) to its own RX
    python3 tools/serial_test.py pair /dev/ttyUSB0 /dev/ttyUSB1 [--baud 9600] [--seconds 10] [--size 200]
        two adapters on ONE machine: TX of the first to RX of the second
    python3 tools/serial_test.py send /dev/ttyUSB0 [--baud 9600] [--seconds 30] [--size 200]
    python3 tools/serial_test.py recv /dev/ttyUSB0 [--baud 9600] [--seconds 0]
        the two ends on two machines (optical only: never wire two machines together). recv opens the port
        READ-ONLY and never writes, so the receiving side stays one-way even while testing. --seconds 0 runs until Ctrl-C.
    python3 tools/serial_test.py selftest
        the whole test over a pseudo-terminal, with damaged packets mixed in: no hardware needed

The port is opened exclusively (no other program can open it meanwhile), raw 8N1, no flow control. If ModemManager is
running it may probe a new adapter with AT commands: the tool says so.
"""
import argparse
import errno
import fcntl
import glob
import grp
import os
import random
import select
import string
import struct
import sys
import termios
import threading
import time
import zlib

BAUDS = {r: getattr(termios, "B%d" % r) for r in (1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 500000, 921600,
                                                     1000000, 1500000, 2000000, 3000000)
         if hasattr(termios, "B%d" % r)}
ALPHABET = (string.ascii_letters + string.digits + "-_").encode()  # base64url, as the MQR1 frames use
PREFIX = b"ST1:"


def packet(seq, size, rng):
    """b'ST1:<seq 8 digits>:<crc32 8 hex>:<payload>\\n', the CRC over '<seq>:<payload>'."""
    payload = bytes(rng.choice(ALPHABET) for _ in range(size))
    body = b"%08d:" % seq + payload
    return PREFIX + b"%08d:%08x:" % (seq, zlib.crc32(body)) + payload + b"\n"


def parse(line):
    """(seq, ok) for a test line, or None for anything that is not one."""
    if not line.startswith(PREFIX) or len(line) < 23:
        return None
    try:
        seq = int(line[4:12])
        crc = int(line[13:21], 16)
    except ValueError:
        return None
    if line[12:13] != b":" or line[21:22] != b":":
        return None
    payload = line[22:]
    return seq, zlib.crc32(b"%08d:" % seq + payload) == crc


class Stats:
    def __init__(self):
        self.good = self.damaged = self.garbage = self.missing = self.duplicates = 0
        self.bytes = 0
        self.next = None  # the sequence number expected next
        self.first_at = self.last_at = None
        self.lock = threading.Lock()

    def line(self, line):
        with self.lock:
            now = time.monotonic()
            if self.first_at is None:
                self.first_at = now  # the clock starts as this line ends, so its own bytes are not counted
            else:
                self.bytes += len(line) + 1
            self.last_at = now
            p = parse(line)
            if p is None:
                self.garbage += 1
                return
            seq, ok = p
            if not ok:
                self.damaged += 1
                # The sequence number may itself be damaged; when it is where the next one should be, it was this
                # packet's slot, which is then counted as damaged, not also as missing.
                if self.next is not None and self.next <= seq <= self.next + 1000:
                    self.missing += seq - self.next
                    self.next = seq + 1
                return
            if self.next is not None and seq < self.next:
                self.duplicates += 1
                return
            if self.next is not None and seq > self.next:
                self.missing += seq - self.next
            self.good += 1
            self.next = seq + 1

    def report(self, baud, sent=None, out=None):
        out = out or sys.stdout  # looked up at call time, so a redirect reaches it
        with self.lock:
            if sent is not None and self.next is not None and sent > self.next:
                self.missing += sent - self.next  # lost at the end
                self.next = sent
            secs = (self.last_at - self.first_at) if self.first_at and self.last_at else 0
            total = self.good + self.damaged + self.missing
            print("Received:  %d good, %d damaged (CRC), %d missing, %d unreadable line(s), %d repeated"
                  % (self.good, self.damaged, self.missing, self.garbage, self.duplicates), file=out)
            if sent is not None:
                print("Sent:      %d packet(s)" % sent, file=out)
            if secs > 0:
                rate = self.bytes / secs
                if rate > 1.2 * baud / 10:
                    print("Speed:     faster than %d baud can carry: not a real serial line (a pseudo-terminal)" % baud, file=out)
                else:
                    print("Speed:     %.0f bytes/s over %.1f s (%d baud carries at most %d bytes/s: %.0f%% of it)"
                          % (rate, secs, baud, baud // 10, 100 * rate / (baud / 10)), file=out)
            bad = self.damaged + self.missing + self.garbage
            if total == 0 and self.garbage:
                verdict = ("ONLY GARBLED LINES: the signal reaches RX but no packet could be read. Usually the speed is too high "
                           "for the light path (slow edges); also check that the signal is not inverted, and the light level.")
            elif total == 0:
                verdict = "NOTHING ARRIVED: check the wiring (TX to RX, ground) or the light path, the port and the speed."
            elif bad == 0:
                verdict = "CLEAN: every packet arrived intact."
            else:
                # Unreadable lines are not packets (one may hold parts of several), so the share is of what was sent when
                # that is known; otherwise of the packets that could be counted.
                lost = 100 * (sent - self.good) / sent if sent else 100 * bad / max(total + self.garbage, 1)
                verdict = "ERRORS: %.2f%% of packets lost or damaged. Try a lower speed, a shorter or better shielded light path, or another load resistor." % min(lost, 100)
            print("Verdict:   " + verdict, file=out)
            return bad == 0 and total > 0


def configure(fd, baud):
    """Raw 8N1, no flow control, no echo, no line editing, reads return what is there."""
    if baud not in BAUDS:
        raise SystemExit("--baud must be one of %s." % ", ".join(map(str, sorted(BAUDS))))
    attrs = termios.tcgetattr(fd)
    attrs[0] = 0  # iflag: no XON/XOFF, no CR/NL translation, no parity checks
    attrs[1] = 0  # oflag: no output processing
    attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL  # 8 bits, receiver on, ignore modem lines; no HUPCL
    attrs[3] = 0  # lflag: raw, no echo, no signals
    attrs[4] = attrs[5] = BAUDS[baud]
    attrs[6][termios.VMIN] = 0
    attrs[6][termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSANOW, attrs)
    termios.tcflush(fd, termios.TCIOFLUSH)


def open_port(path, baud, write):
    try:
        fd = os.open(path, (os.O_RDWR if write else os.O_RDONLY) | os.O_NOCTTY)
    except PermissionError:
        try:
            group = grp.getgrgid(os.stat(path).st_gid).gr_name  # dialout on Debian/Ubuntu/Tails, uucp on Arch
        except (KeyError, OSError):
            group = "dialout"
        raise SystemExit("%s: permission denied. The port belongs to the %s group: `sudo usermod -aG %s $USER` and log in "
                         "again (on Tails, set an administrator password at the greeter and run `sudo chmod a+rw %s` each session)."
                         % (path, group, group, path))
    except FileNotFoundError:
        raise SystemExit("%s does not exist. `python3 tools/serial_test.py list` shows the adapters." % path)
    except OSError as e:
        if e.errno != errno.EBUSY:
            raise
        raise SystemExit("%s is in use by another program: another test (the `pair` commands open both ports "
                         "themselves, so run them in one terminal only), optical_hot.py, or ModemManager. "
                         "Stop it and try again." % path)
    try:
        fcntl.ioctl(fd, termios.TIOCEXCL)  # no other program may open it while we have it
    except OSError:
        pass
    configure(fd, baud)
    return fd


def modemmanager_running():
    for comm in glob.glob("/proc/[0-9]*/comm"):
        try:
            with open(comm) as f:
                if f.read().strip() == "ModemManager":
                    return True
        except OSError:
            pass
    return False


def reader(fd, stats, stop):
    buf = b""
    while not stop.is_set():
        r, _, _ = select.select([fd], [], [], 0.2)
        if not r:
            continue
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            continue
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            stats.line(line.rstrip(b"\r"))
        if len(buf) > 65536:  # no newline in a long stretch: noise
            stats.line(buf)
            buf = b""


def queued(fd):
    """Bytes the kernel still holds for sending, or None where it cannot say."""
    try:
        return struct.unpack("i", fcntl.ioctl(fd, termios.TIOCOUTQ, b"\0\0\0\0"))[0]
    except OSError:
        return None


def drain(fd, baud):
    """Wait until what was written has been sent, like tcdrain, but bounded: tcdrain waits forever if the adapter stops
    sending. Returns None when drained, else the number of bytes stuck."""
    last, changed = None, time.monotonic()
    while True:
        n = queued(fd)
        if n is None:
            try:
                termios.tcdrain(fd)
            except termios.error:
                pass
            return None
        if n == 0:
            break
        now = time.monotonic()
        if n != last:
            last, changed = n, now
        elif now - changed > max(5.0, 4 * 256 * 10 / baud):
            return n
        time.sleep(0.05)
    time.sleep(min(0.5, 300 * 10 / baud))  # the adapter's own buffer (a few hundred bytes) empties after the kernel's
    return None


def sender(fd, seconds, size, rng, count=None, mangle=None, pace=None, baud=9600, out=None, kernel_drain=False):
    """Write packets until `seconds` pass (or `count` are sent). Without `pace` the writes block, so the speed is the
    line's own; with pace (0.1 to 1) no faster than that share of what the baud carries, so the adapter never fills."""
    sent, written = 0, 0
    start = time.monotonic()
    end = start + seconds
    while time.monotonic() < end and (count is None or sent < count):
        p = packet(sent, size, rng)
        if mangle:
            p = mangle(sent, p)
        if pace:
            ahead = start + written / (pace * baud / 10) - time.monotonic()
            if ahead > 0:
                time.sleep(ahead)
        view = memoryview(p)
        while view:
            n = os.write(fd, view)
            view = view[n:]
        written += len(p)
        sent += 1
    if kernel_drain:
        # The way the first versions waited (--drain kernel): the kernel's tcdrain, which for an FTDI adapter keeps
        # asking the chip whether it has finished, and waits without limit. Kept to compare the two.
        try:
            termios.tcdrain(fd)
        except termios.error:
            pass
        stuck = None
    else:
        stuck = drain(fd, baud)
    if stuck:
        print("WARNING:   the adapter stopped sending with %d bytes still queued in the kernel (try another USB port, "
              "or --pace 0.9)." % stuck, file=out or sys.stdout)
        termios.tcflush(fd, termios.TCOFLUSH)  # so that closing the port does not wait for them
    return sent


def run_link(tx_fd, rx_fd, baud, seconds, size, mangle=None, out=None, count=None, pace=None, kernel_drain=False):
    stats, stop = Stats(), threading.Event()
    t = threading.Thread(target=reader, args=(rx_fd, stats, stop), daemon=True)
    t.start()
    sent = sender(tx_fd, seconds, size, random.Random(), count=count, mangle=mangle, pace=pace, baud=baud, out=out,
                  kernel_drain=kernel_drain)
    # The adapter and the kernel may still hold seconds of data after the sender returns (some kernels report the
    # buffer empty early, and at 9600 baud a few packets take a second): wait until the last packet has been seen,
    # or nothing has arrived for a while, not for a fixed time.
    quiet = max(2.0, 4 * (size + 25) * 10 / baud)
    since, give_up = time.monotonic(), time.monotonic() + 60
    while time.monotonic() < give_up:
        with stats.lock:
            if stats.next is not None and stats.next >= sent:
                break
            heard = stats.last_at or since
        if time.monotonic() - max(heard, since) > quiet:
            break
        time.sleep(0.1)
    stop.set()
    t.join(2)
    return stats.report(baud, sent, out)


CHIPS = {"0403": "FTDI", "1a86": "WCH (CH340/CH341)", "10c4": "Silicon Labs (CP210x)", "067b": "Prolific (PL2303)"}


def adapters():
    """The USB serial adapters plugged in: [(port, description)], from /sys (nothing is opened)."""
    found = []
    for p in sorted(glob.glob("/dev/ttyUSB*") + glob.glob("/dev/ttyACM*")):
        dev = os.path.realpath("/sys/class/tty/%s/device" % os.path.basename(p))
        info = {}
        d = dev
        while d not in ("/", "") and not os.path.exists(os.path.join(d, "idVendor")):
            d = os.path.dirname(d)
        for k in ("idVendor", "idProduct", "manufacturer", "product", "serial"):
            try:
                with open(os.path.join(d, k)) as f:
                    info[k] = f.read().strip()
            except OSError:
                pass
        chip = CHIPS.get(info.get("idVendor", ""), "unknown vendor")
        found.append((p, " ".join(x for x in ("%s:%s " % (info.get("idVendor", "?"), info.get("idProduct", "?")), chip, info.get("manufacturer", ""),
                                                info.get("product", ""), ("serial " + info["serial"]) if "serial" in info else "") if x)))
    return found


def choose_port(port, found=None):
    """The port named, or the only adapter plugged in. With none or several, stop and say which there are: guessing
    among several could open the other side's adapter."""
    if port:
        return port
    found = adapters() if found is None else found
    if len(found) == 1:
        print("Port: %s (%s)" % found[0])
        return found[0][0]
    if not found:
        raise SystemExit("No USB serial adapter found (/dev/ttyUSB*, /dev/ttyACM*). Plug one in; `dmesg | tail` shows what the kernel saw.")
    raise SystemExit("%d USB serial adapters are plugged in; say which with --port:\n%s"
                     % (len(found), "\n".join("  %-14s %s" % f for f in found)))


def cmd_list(_args):
    found = adapters()
    if not found:
        print("No USB serial adapters found (/dev/ttyUSB*, /dev/ttyACM*). Plug one in; `dmesg | tail` shows what the kernel saw.")
    for p, desc in found:
        print("%-14s %s" % (p, desc))
    if modemmanager_running():
        print("\nModemManager is running: it may probe new serial adapters with AT commands. Stop it during tests "
              "(`sudo systemctl stop ModemManager`) or tell it to ignore the adapter with a udev rule (ENV{ID_MM_DEVICE_IGNORE}=\"1\").")


def warn_mm():
    if modemmanager_running():
        print("Note: ModemManager is running and may probe the adapter (see `list`).", file=sys.stderr)


def mode(a):
    return "%s, drain %s" % ("paced at %.0f%%" % (100 * a.pace) if a.pace else "unpaced", a.drain)


def cmd_loopback(a):
    warn_mm()
    fd = open_port(a.port, a.baud, write=True)
    print("Loopback on %s at %d baud for %d s, %d-character packets, %s: TX must reach RX of the same adapter."
          % (a.port, a.baud, a.seconds, a.size, mode(a)))
    try:
        return 0 if run_link(fd, fd, a.baud, a.seconds, a.size, pace=a.pace, kernel_drain=a.drain == "kernel") else 1
    finally:
        termios.tcflush(fd, termios.TCIOFLUSH)
        os.close(fd)


def cmd_pair(a):
    if a.port == a.rx:
        raise SystemExit("pair needs two different ports; for one adapter use loopback.")
    warn_mm()
    tx = open_port(a.port, a.baud, write=True)
    rx = open_port(a.rx, a.baud, write=False)
    print("Pair: %s sends, %s receives, %d baud for %d s, %d-character packets, %s." % (a.port, a.rx, a.baud, a.seconds, a.size, mode(a)))
    try:
        return 0 if run_link(tx, rx, a.baud, a.seconds, a.size, pace=a.pace, kernel_drain=a.drain == "kernel") else 1
    finally:
        termios.tcflush(tx, termios.TCIOFLUSH)
        os.close(tx)
        os.close(rx)


def cmd_send(a):
    warn_mm()
    fd = open_port(a.port, a.baud, write=True)
    print("Sending on %s at %d baud for %d s (%d-character packets). Start recv on the other side first." % (a.port, a.baud, a.seconds, a.size))
    try:
        sent = sender(fd, a.seconds, a.size, random.Random(), pace=a.pace, baud=a.baud, kernel_drain=a.drain == "kernel")
        print("Sent %d packet(s). recv on the other side reports what arrived." % sent)
        return 0
    finally:
        termios.tcflush(fd, termios.TCIOFLUSH)
        os.close(fd)


def cmd_recv(a):
    warn_mm()
    fd = open_port(a.port, a.baud, write=False)  # read-only: this side never transmits
    print("Receiving on %s at %d baud%s. Opened read-only: nothing is ever sent from here. Ctrl-C to stop."
          % (a.port, a.baud, " for %d s" % a.seconds if a.seconds else ""))
    stats, stop = Stats(), threading.Event()
    t = threading.Thread(target=reader, args=(fd, stats, stop), daemon=True)
    t.start()
    try:
        end = time.monotonic() + a.seconds if a.seconds else None
        while end is None or time.monotonic() < end:
            time.sleep(1)
            with stats.lock:
                print("\r  %d good, %d damaged, %d missing" % (stats.good, stats.damaged, stats.missing), end="", flush=True)
    except KeyboardInterrupt:
        pass
    print()
    stop.set()
    t.join(2)
    os.close(fd)
    return 0 if stats.report(a.baud) else 1


def cmd_selftest(_a):
    """Over a pseudo-terminal: a clean run must be CLEAN; a run with packets damaged and dropped must count exactly those."""
    def pty_pair():
        master, slave = os.openpty()
        configure(slave, 9600)
        attrs = termios.tcgetattr(master)
        attrs[3] = 0
        termios.tcsetattr(master, termios.TCSANOW, attrs)
        return master, slave

    ok = True
    master, slave = pty_pair()
    print("1. clean run over a pseudo-terminal:")
    clean = run_link(master, slave, 9600, 30, 120, count=60)
    ok = ok and clean
    os.close(master)
    os.close(slave)

    master, slave = pty_pair()
    damaged, dropped = {5, 17, 40}, {9, 30, 31}

    def mangle(seq, p):
        if seq in dropped:
            return b""
        if seq in damaged:
            b = bytearray(p)
            b[30] ^= 0x01  # one bit, inside the payload
            return bytes(b)
        return p

    print("2. run with 3 damaged and 3 dropped packets:")
    from io import StringIO
    buf = StringIO()
    run_link(master, slave, 9600, 30, 120, mangle=mangle, out=buf, count=60)
    text = buf.getvalue()
    print(text, end="")
    counted = "54 good, 3 damaged (CRC), 3 missing" in text
    ok = ok and counted
    os.close(master)
    os.close(slave)
    print("SELFTEST " + ("PASSED" if ok else "FAILED"))
    return 0 if ok else 1


def main(argv=None):
    ap = argparse.ArgumentParser(description="Error-rate test for a serial link (wire or optical).")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list", help="the USB serial adapters, their chips, and whether ModemManager is running")
    sub.add_parser("selftest", help="the test itself, over a pseudo-terminal: no hardware")
    for name in ("loopback", "pair", "send", "recv"):
        p = sub.add_parser(name)
        p.add_argument("port")
        if name == "pair":
            p.add_argument("rx")
        p.add_argument("--baud", type=int, default=9600)
        p.add_argument("--seconds", type=int, default=0 if name == "recv" else (30 if name == "send" else 10))
        if name != "recv":
            p.add_argument("--size", type=int, default=200, help="characters per packet (the MQR1 frames are about 500)")
            p.add_argument("--pace", type=float, default=None,
                           help="send no faster than this share of what the baud carries (0.1 to 1), so the adapter never fills")
            p.add_argument("--drain", choices=("poll", "kernel"), default="poll",
                           help="how to wait for the last bytes to leave: poll the queue (default, bounded) or the "
                                "kernel's tcdrain (the first versions' way, unbounded; for comparison)")
    a = ap.parse_args(argv)
    if getattr(a, "pace", None) is not None and not 0.1 <= a.pace <= 1:
        raise SystemExit("--pace is from 0.1 to 1.")
    if getattr(a, "size", 200) < 1 or getattr(a, "size", 200) > 4000:
        raise SystemExit("--size is from 1 to 4000.")
    try:
        return {"list": cmd_list, "selftest": cmd_selftest, "loopback": cmd_loopback, "pair": cmd_pair,
                "send": cmd_send, "recv": cmd_recv}[a.cmd](a)
    except KeyboardInterrupt:
        print("\nCancelled.")
        return 130


if __name__ == "__main__":
    sys.exit(main())
