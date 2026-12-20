#!/usr/bin/env python3
"""Optical link, layer 2 (OPTICAL-DESIGN.md phase L2): one file across the light link, by command, in place of QR codes.

Python standard library only, so it runs on Tails as it is. The cold side starts every session (layer 1's rule); the
command says which side you are, and the kind says which way the file goes:

  on the COLD machine                                        on the HOT machine (start it first)
  get [--port <p>] <kind> <out>    fetch a file the hot side offers   serve [--port <p>] <kind> <file>
  put [--port <p>] <kind> <file>   send a file to the hot side        take  [--port <p>] <kind> <out>

  hot to cold:  snapshot, zswapfeed, contractfeed, receipt
  cold to hot:  pubkey, tx

    python3 tools/optical_file.py serve --port /dev/ttyUSB0 snapshot cold-unshielded.snapshot.json     (hot)
    python3 tools/optical_file.py get   --port /dev/ttyUSB0 snapshot cold-unshielded.snapshot.json     (cold)
    python3 tools/optical_file.py take  --port /dev/ttyUSB0 tx tx.hex                                  (hot)
    python3 tools/optical_file.py put   --port /dev/ttyUSB0 tx tx.hex                                  (cold)
    options: --baud 38400 (the default; both sides the same), --force (replace an existing output file)
    python3 tools/optical_file.py selftest       all four over pseudo-terminals, with lines lost and damaged

What a received file must pass before it is written (the receiver checks, whatever the sender did):
  its kind is the one the command named, within the kind's cap (layer 1), with the right length and SHA-256;
  tx: hex only; the JSON kinds: one JSON object (the feeds also carry their own "kind").
The output name comes from the command line, never from the other side. The file is written whole or not at all, and
an existing file is not replaced without --force. Both sides print the first 16 hex of the SHA-256: compare them.
"""
import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import threading

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import optical_link as ol  # noqa: E402

HOT_TO_COLD = {"snapshot", "zswapfeed", "contractfeed", "receipt"}
COLD_TO_HOT = {"pubkey", "tx"}
FEED_KINDS = {"zswapfeed": "midnight-zswap-feed", "contractfeed": "wnight-contract-feed",  # the files' own "kind"
              "cardanoreq": "cardano-request", "cunsigned": "cardano-unsigned", "cwitness": "cardano-witness",
              "lockreq": "bridge-lock-request", "bpending": "bridge-pending", "bpayin": "bridge-payout-input",
              "bpayout": "bridge-payout", "settleplan": "bridge-settle-plan", "settlestep": "bridge-settle-step",
              "btranche": "bridge-tranche"}
TRANCHE_MAX = 20  # payouts in one tranche (core/bridgetranche.ts)
SETTLE_MAX = 100  # acts of one kind in one settle round: far more than a round needs, few enough to bound a session


# A Cardano transfer's CIP-20 message (the ada goal's --message): the same rules as messageLines in core/cardano.ts;
# encrypted (--encrypt), CIP-83 ciphertext in base64, as encryptedMessageMetadata takes it.
MAX_MESSAGE_BYTES = 1024
MAX_ENCRYPTED_CHARS = 2048
ENCRYPTED_MESSAGE = re.compile(r"U2FsdGVkX1[A-Za-z0-9+/]+={0,2}")
HIDDEN = re.compile("[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]")


def message_problem(text):
    """Why `text` cannot be a transaction message, or None if it can."""
    if not isinstance(text, str) or not text.strip() or text != text.strip():
        return "a message must have text, with no space at its start or end"
    if HIDDEN.search(text):
        return "a message may not hold control characters, line breaks, zero-width or direction marks"
    if len(text.encode("utf-8")) > MAX_MESSAGE_BYTES:
        return "a message is at most %d bytes (UTF-8); this one is %d" % (MAX_MESSAGE_BYTES, len(text.encode("utf-8")))
    return None


class FileError(Exception):
    """The file is not what its kind must be, or cannot be written."""


def check_content(kind, data):
    """Raise FileError unless `data` is what a file of `kind` must be (the same checks as qr-decode, and a little more)."""
    if kind == "tx":
        if not re.fullmatch(rb"(?:[0-9a-fA-F]{2})+\s*", data):
            raise FileError("a tx file must hold one hex string")
        return
    try:
        value = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise FileError("a %s file must be JSON" % kind)
    if not isinstance(value, dict):
        raise FileError("a %s file must be one JSON object" % kind)
    if kind in FEED_KINDS and value.get("kind") != FEED_KINDS[kind]:
        raise FileError('a %s file must have "kind": "%s"' % (kind, FEED_KINDS[kind]))
    if kind == "recipient" and not (isinstance(value.get("address"), str) and value.get("kind") in ("unshielded", "shielded")):
        raise FileError('a recipient must be {"kind": "unshielded" or "shielded", "address": "..."}')
    if kind == "cardanoreq" and not (all(isinstance(value.get(k), str) for k in ("from", "to", "ada"))
                                     and re.fullmatch(r"\d{1,12}(\.\d{1,6})?", value["ada"])):
        raise FileError('a cardanoreq must be {"kind": "cardano-request", "from", "to", "ada": "<amount>"}')
    if kind == "cardanoreq" and "message" in value and message_problem(value["message"]):
        raise FileError("a cardanoreq's message: %s" % message_problem(value["message"]))
    if kind == "cardanoreq" and "encryptedMessage" in value and not (
            "message" not in value and isinstance(value["encryptedMessage"], str)
            and ENCRYPTED_MESSAGE.fullmatch(value["encryptedMessage"]) and len(value["encryptedMessage"]) <= MAX_ENCRYPTED_CHARS):
        raise FileError("a cardanoreq's encryptedMessage must be CIP-83 base64 (U2FsdGVkX1..., at most %d characters), "
                        "without a message beside it" % MAX_ENCRYPTED_CHARS)
    if kind == "lockreq" and not (all(isinstance(value.get(k), str) for k in ("from", "toShielded", "sealed"))
                                  and isinstance(value.get("size"), str) and SIZE_NAME.fullmatch(value["size"])
                                  and re.fullmatch(r"(?:[0-9a-f]{2}){128}", value["sealed"])):
        raise FileError('a lockreq must be {"kind": "bridge-lock-request", "from", "size": "<one of the bridge sizes>", "toShielded", "sealed"}')
    if kind == "settleplan" and not all(type(value.get(k)) is int and 0 <= value[k] <= SETTLE_MAX for k in ("mint", "pay", "mark")):
        raise FileError('a settleplan must be {"kind": "bridge-settle-plan", "mint", "pay", "mark": whole numbers 0 to %d}' % SETTLE_MAX)
    if kind == "settlestep" and value.get("act") not in ("mint", "pay", "mark", "skip", "done"):
        raise FileError('a settlestep must be {"kind": "bridge-settle-step", "act": "mint"|"pay"|"mark"|"skip"|"done"}')
    if kind == "btranche" and not (isinstance(value.get("payouts"), list) and 1 <= len(value["payouts"]) <= TRANCHE_MAX
                                   and all(isinstance(p, dict) and p.get("kind") == "bridge-payout" for p in value["payouts"])):
        raise FileError('a btranche must be {"kind": "bridge-tranche", "payouts": 1 to %d bridge-payouts}' % TRANCHE_MAX)
    if kind in ("cunsigned", "cwitness") and value.get("network") not in ("preprod", "mainnet"):
        raise FileError("a %s file must be for Cardano preprod or mainnet" % kind)


# A bridge size by name, in whole units ("1", "50", "2.5"); bridge-lock checks it against the bridge's own sizes.
SIZE_NAME = re.compile(r"[1-9][0-9]{0,12}(\.[0-9]{1,6})?")
CIP68 = ("000643b0", "000de140", "0014df10", "001bc280")


def size_labels(sizes):
    """The size names the goals take, as bridgeunit.ts sizeLabels: each size in whole units, without trailing zeros."""
    out = []
    for s in sizes:
        q = int(s)
        frac = ("%06d" % (q % 1000000)).rstrip("0")
        out.append("%d%s" % (q // 1000000, "." + frac if frac else ""))
    return out


def unit_name(asset):
    """What the bridge moves, as bridgeunit.ts unitName: ADA, or the token's printable name."""
    if asset == "lovelace":
        return "ADA"
    name = asset[56:]
    if name[:8] in CIP68:
        name = name[8:]
    try:
        text = bytes.fromhex(name).decode("ascii")
        if text and text.isprintable():
            return text
    except ValueError:
        pass
    return "units of %s..." % asset[:16]


def slurp(path):
    with open(path, "rb") as f:
        return f.read()


def short_sha(data):
    return hashlib.sha256(data).hexdigest()[:16]


def read_for_sending(kind, path):
    try:
        with open(path, "rb") as f:
            data = f.read(ol.KINDS[kind] + 1)
    except OSError as e:
        raise FileError("cannot read %s: %s" % (path, e.strerror))
    if len(data) > ol.KINDS[kind]:
        raise FileError("%s is larger than a %s may be (%d bytes)" % (path, kind, ol.KINDS[kind]))
    check_content(kind, data)
    return data


def check_output(path, force):
    """Before waiting for anything: the output can be written, and is not an existing file unless --force."""
    folder = os.path.dirname(os.path.abspath(path))
    if not os.path.isdir(folder):
        raise FileError("no folder %s" % folder)
    if os.path.isdir(path):
        raise FileError("%s is a folder" % path)
    if os.path.exists(path) and not force:
        raise FileError("%s exists: move it away, or add --force to replace it" % path)


def write_whole(path, data, force):
    """Into a new file next to it, then renamed: the output is whole or absent."""
    check_output(path, force)
    folder = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(prefix=".optical-", dir=folder)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if force:
            os.replace(tmp, path)
        else:
            os.link(tmp, path)  # fails if the name appeared meanwhile, rather than replacing it
            os.unlink(tmp)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def eta(nbytes, baud):
    """A rough time for `nbytes` of data: base64 and framing add about 45 %; 10 bits a byte; the link writes at 90 % of
    the line rate. Compression only helps."""
    return nbytes * 1.45 * 10 / (baud * ol.PACE)


# ---- the four steps, on a Link (the commands open the port; the tests pass pseudo-terminals) -------------------------

def cold_get(link, kind, out, force=False, say=print):
    if kind not in HOT_TO_COLD:
        raise FileError("%s goes from the cold side to the hot side: use put" % kind)
    check_output(out, force)
    link.start("get-" + kind)
    say("Session open; waiting for the %s." % kind)
    got_kind, data = link.receive({kind})
    try:
        check_content(kind, data)
    except FileError:
        link.abort("bad-content")
        raise
    write_whole(out, data, force)
    link.end()
    say("Wrote %s: %d bytes, SHA-256 %s...  (compare with what the hot side printed)" % (out, len(data), short_sha(data)))
    return data


def cold_put(link, kind, path, say=print):
    if kind not in COLD_TO_HOT:
        raise FileError("%s goes from the hot side to the cold side: use get" % kind)
    data = read_for_sending(kind, path)
    say("Sending %s (%s): %d bytes, SHA-256 %s..., about %.0f s or less at %d baud."
        % (path, kind, len(data), short_sha(data), eta(len(data), link.baud), link.baud))
    link.start("put-" + kind)
    link.send(kind, data)
    link.end(linger=0)
    say("Delivered whole (the hot side checked its length and SHA-256; it checks the content before writing it).")
    return data


def hot_serve(link, kind, path, say=print):
    """`link` must have been made with goals={"get-" + kind}."""
    if kind not in HOT_TO_COLD:
        raise FileError("%s goes from the cold side to the hot side: use take" % kind)
    data = read_for_sending(kind, path)
    say("Offering %s (%s): %d bytes, SHA-256 %s..., about %.0f s or less at %d baud once the cold side asks."
        % (path, kind, len(data), short_sha(data), eta(len(data), link.baud), link.baud))
    link.wait_hello()
    say("The cold side asked; sending.")
    link.send(kind, data)
    link.end(linger=0)
    say("Delivered whole (the cold side checked its length and SHA-256; it checks the content before writing it).")
    return data


def hot_take(link, kind, out, force=False, say=print):
    """`link` must have been made with goals={"put-" + kind}."""
    if kind not in COLD_TO_HOT:
        raise FileError("%s goes from the hot side to the cold side: use serve" % kind)
    check_output(out, force)
    say("Waiting for the cold side to send a %s." % kind)
    link.wait_hello()
    _, data = link.receive({kind})
    try:
        check_content(kind, data)
    except FileError:
        link.abort("bad-content")
        raise
    write_whole(out, data, force)
    link.end()
    say("Wrote %s: %d bytes, SHA-256 %s...  (compare with what the cold side printed)" % (out, len(data), short_sha(data)))
    return data


# ---- commands ----------------------------------------------------------------------------------------------------

def run(a):
    if a.kind not in ol.KINDS:
        raise SystemExit("kind is one of: %s" % ", ".join(sorted(ol.KINDS)))
    if a.baud not in ol.BAUDS:
        raise SystemExit("--baud must be one of %s." % ", ".join(map(str, sorted(ol.BAUDS))))
    role = "cold" if a.cmd in ("get", "put") else "hot"
    goals = {("get-" if a.cmd == "serve" else "put-") + a.kind} if role == "hot" else set()
    # Check the files before opening the port, so a mistake costs nothing.
    try:
        if a.cmd in ("put", "serve"):
            if a.kind not in (COLD_TO_HOT if a.cmd == "put" else HOT_TO_COLD):
                raise FileError("%s does not go that way: %s" % (a.kind, "use get/serve" if a.cmd == "put" else "use put/take"))
            read_for_sending(a.kind, a.file)
        else:
            if a.kind not in (HOT_TO_COLD if a.cmd == "get" else COLD_TO_HOT):
                raise FileError("%s does not go that way: %s" % (a.kind, "use put/take" if a.cmd == "get" else "use get/serve"))
            check_output(a.file, a.force)
    except FileError as e:
        raise SystemExit("Refused: %s." % e)
    fd = ol.open_port(ol.choose_port(a.port), a.baud, True)
    link = ol.Link(fd, a.baud, role, goals=goals, log=lambda t: print("  link: " + t),
                   on_event=lambda c, t: print("  %s: %s" % (c, t)))
    try:
        if a.cmd == "get":
            cold_get(link, a.kind, a.file, a.force)
        elif a.cmd == "put":
            cold_put(link, a.kind, a.file)
        elif a.cmd == "serve":
            hot_serve(link, a.kind, a.file)
        else:
            hot_take(link, a.kind, a.file, a.force)
        return 0
    except (ol.LinkError, FileError) as e:
        print("FAILED: %s" % e)
        return 1
    except KeyboardInterrupt:
        link.abort("cancelled")
        link.flush()
        print("Cancelled.")
        return 130
    finally:
        link.stop()
        os.close(fd)


def selftest(_a):
    """get and put over pseudo-terminals with lines lost and damaged, and the refusals."""
    ok = True
    with tempfile.TemporaryDirectory() as d:
        snap = json.dumps({"coins": ["%064x" % i for i in range(800)]}).encode()
        tx = ("ab" * 30000).encode()
        with open(os.path.join(d, "hot-snapshot.json"), "wb") as f:
            f.write(snap)
        with open(os.path.join(d, "cold-tx.hex"), "wb") as f:
            f.write(tx)

        def pair(goal):
            m1, s1 = ol._pty()
            m2, s2 = ol._pty()
            relay = ol.Relay(m1, m2, 0.10, 0.05, 0.05, seed=5)
            cold = ol.Link(s1, 9600, "cold", idle_timeout=30, pace=None)
            hot = ol.Link(s2, 9600, "hot", goals={goal}, idle_timeout=30, pace=None)
            for x in (cold, hot):
                x.reply_timeout, x.retries = 0.3, 30

            def close():
                relay.stop.set()
                cold.stop()
                hot.stop()
                for fd in (m1, s1, m2, s2):
                    os.close(fd)
            return cold, hot, close

        def both(hot_fn, cold_fn):
            res = {}

            def h():
                try:
                    res["hot"] = hot_fn()
                except Exception as e:
                    res["hot"] = e
            t = threading.Thread(target=h, daemon=True)
            t.start()
            try:
                res["cold"] = cold_fn()
            except Exception as e:
                res["cold"] = e
            t.join(30)
            return res

        quiet = lambda t: None  # noqa: E731
        print("1. hot serve, cold get: a snapshot, hot to cold (10 % of lines lost, 5 % damaged):")
        cold, hot, close = pair("get-snapshot")
        out = os.path.join(d, "cold-snapshot.json")
        r = both(lambda: hot_serve(hot, "snapshot", os.path.join(d, "hot-snapshot.json"), say=quiet),
                 lambda: cold_get(cold, "snapshot", out, say=quiet))
        close()
        good = r.get("cold") == snap and r.get("hot") == snap and slurp(out) == snap
        print("   %s" % ("ok: the file arrived whole" if good else "FAILED: %r" % r))
        ok = ok and good

        print("2. cold put, hot take: a tx, cold to hot:")
        cold, hot, close = pair("put-tx")
        out = os.path.join(d, "hot-tx.hex")
        r = both(lambda: hot_take(hot, "tx", out, say=quiet), lambda: cold_put(cold, "tx", os.path.join(d, "cold-tx.hex"), say=quiet))
        close()
        good = r.get("cold") == tx and r.get("hot") == tx and slurp(out) == tx
        print("   %s" % ("ok: the file arrived whole" if good else "FAILED: %r" % r))
        ok = ok and good

        print("3. the cold side asks for a kind the hot side is not serving:")
        cold, hot, close = pair("get-snapshot")
        out = os.path.join(d, "never.json")
        r = both(lambda: hot.wait_hello(3), lambda: cold_get(cold, "zswapfeed", out, say=quiet))
        close()
        good = isinstance(r.get("cold"), ol.Aborted) and not os.path.exists(out)
        print("   %s" % ("ok: refused, nothing written" if good else "FAILED: %r" % r))
        ok = ok and good

        print("4. an existing output file is not replaced:")
        try:
            check_output(os.path.join(d, "hot-tx.hex"), False)
            good = False
        except FileError:
            good = True
        print("   %s" % ("ok: refused" if good else "FAILED"))
        ok = ok and good
    print("SELFTEST " + ("PASSED" if ok else "FAILED"))
    return 0 if ok else 1


def main(argv=None):
    ap = argparse.ArgumentParser(description="One file across the optical link (the cold side starts; the hot side waits).")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name, what in (("get", "cold: fetch a file the hot side serves"), ("put", "cold: send a file to the hot side"),
                       ("serve", "hot: offer a file to the cold side"), ("take", "hot: accept a file from the cold side")):
        p = sub.add_parser(name, help=what)
        p.add_argument("--port", help="the USB serial adapter (default: the only one plugged in)")
        p.add_argument("kind")
        p.add_argument("file")
        p.add_argument("--baud", type=int, default=38400, help="the same on both sides (default 38400, the speed every run over light used)")
        if name in ("get", "take"):
            p.add_argument("--force", action="store_true", help="replace an existing output file")
    sub.add_parser("selftest", help="all of it over pseudo-terminals: no hardware")
    a = ap.parse_args(argv)
    if a.cmd == "selftest":
        return selftest(a)
    if not hasattr(a, "force"):
        a.force = False
    return run(a)


if __name__ == "__main__":
    sys.exit(main())
