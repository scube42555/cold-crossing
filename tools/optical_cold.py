#!/usr/bin/env python3
"""Optical link, cold side of the goals (OPTICAL-DESIGN.md section 6, phase L4). Starts a session with the hot machine
and runs the cold scripts with fixed arguments; it never touches a key and never answers a script's question.

    python3 tools/optical_cold.py status   [--port <p>] [--baud 9600] [--public cold-public.json]
        the hot side reads the wallet's coins (hot-watch); the balances are shown here
    read -rs COLD_MNEMONIC; export COLD_MNEMONIC                 (for transfer; the cold script reads it, this never does)
    python3 tools/optical_cold.py transfer [--port <p>] <recipient> <amount in STAR> [--token <64 hex>] [--baud 9600]
        snapshot from the hot side, then cold-transfer here: it shows its summary and asks for SEND on this terminal;
        only then is tx.hex sent; the hot side submits it and sends back a receipt
    python3 tools/optical_cold.py shielded [--port <p>] <recipient mn_shield-addr_...> <amount> --token <64 hex> [--baud 9600]
        the zswap feed from the hot side (its cold-shielded-txs.txt), then cold-shielded-transfer here (SEND, then it
        proves for minutes, from prover-keys/ in this folder); then as transfer
    python3 tools/optical_cold.py wrap   [--port <p>] <amount in STAR>
        snapshot and the wnight contract feed from the hot side, then cold-deposit here (SEND; proves about 3 min)
    python3 tools/optical_cold.py redeem [--port <p>] <amount> [--to <mn_addr_...>]
        the zswap feed and the contract feed, then cold-redeem here (SEND; proves about 10 min); NIGHT goes to this
        wallet's own unshielded address unless --to
    wrap and redeem use prover-keys/ and wnight/ in this folder, as when run by hand
    common options: --node node, --dist <folder with the built scripts>

Before the hot side is contacted, with COLD_MNEMONIC set, a wallet panel shows the network and this wallet's
addresses (cold-export-public and cold-shielded-transfer --address work them out; this helper never reads the phrase).
With no cold-public.json yet, it is saved only after you type SHARE; an existing one must be this phrase's, or the goal
stops before anything is sent. The hot machine's clock is compared with this one's: a difference above 2 s is shown
with a `sudo date` command to type if you agree (it is never set from here: the hot machine could lie).

Run it in the cold working folder (where cold-public.json is, or is to be made). Every session gets a folder of its own,
optical-sessions/<time>-<session>/, for what arrives and what the script writes. The recipient and the amount stay on
this machine: the hot side learns only the goal, and the transaction once you have typed SEND.
"""
import argparse
import calendar
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import optical_file as of  # noqa: E402
import optical_link as ol  # noqa: E402

REPO = os.path.dirname(HERE)
NIGHT = "0" * 64
SNAPSHOT, TX, RECEIPT, FEED, CONTRACT = "cold-unshielded.snapshot.json", "tx.hex", "receipt.json", "cold-zswap.feed.json", "cold-contract.feed.json"
COLD_SECRETS = ("COLD_MNEMONIC", "COLD_SEED")  # only whether one is set is looked at, never the value
CLOCK = re.compile(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{3})Z local ([0-9A-Za-z :+\-]{1,40})")
SHIELDED = re.compile(r"Shielded address:\s+(mn_shield-addr_[a-z]+1[02-9ac-hj-np-z]+)")
PUBLIC_GOALS = {"status", "transfer", "wrap"}  # the goals that send cold-public.json


class Stop(Exception):
    """The session cannot go on; the message says why."""


def span(seconds):
    s = int(round(abs(seconds)))
    return "%d s" % s if s < 60 else "%d min %d s" % divmod(s, 60) if s < 3600 else "%d h %d min" % (s // 3600, s % 3600 // 60)


def clock_advice(text, now=None):
    """Lines comparing the hot machine's time (an EVENT "clock") with this machine's. Only advice: nothing is set."""
    m = CLOCK.fullmatch(text)
    if not m:
        return ["Clock: the hot side's time was unreadable; not compared."]
    try:
        hot = calendar.timegm(time.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S")) + int(m.group(2)) / 1000
    except ValueError:
        return ["Clock: the hot side's time was unreadable; not compared."]
    now = time.time() if now is None else now
    diff = hot - now  # > 0: this machine is behind
    here = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(now))
    if abs(diff) <= 2:
        return ["Clock: within 2 s of the hot machine (%s UTC here)." % here]
    lines = ["Clock: this machine is %s %s: hot %s UTC (its local %s), here %s UTC."
             % (span(diff), "slow" if diff > 0 else "fast", m.group(1), m.group(3), here),
             "  To match the hot machine (check it first; this machine never sets its clock from the hot side):",
             '    sudo date --utc --set="%+d seconds"' % round(diff),
             '  or, typed straight away:  sudo date --utc --set="%s"' % time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(now + diff + 1))]
    if abs(diff) > 300:
        lines.insert(1, "  WARNING: more than 5 minutes off. Expiry times worked out here are off by as much, and a feed may be "
                        "refused as too old. Check the time on a third device (a phone) before changing it.")
    return lines


def night(star):
    return "%d.%06d" % divmod(star, 10 ** 6)


def balances(snapshot):
    """Totals per token type from a snapshot (the same fields core/snapshot.ts reads), and the counts."""
    root = json.loads(snapshot)
    state = root.get("state") if isinstance(root, dict) else None
    if not isinstance(state, dict) or not isinstance(state.get("availableUtxos"), list):
        raise Stop("the snapshot has no list of coins")
    totals = {}
    for item in state["availableUtxos"]:
        u = item.get("utxo") if isinstance(item, dict) else None
        if not isinstance(u, dict) or not re.fullmatch(r"[0-9]+", str(u.get("value", ""))) or not re.fullmatch(r"[0-9a-fA-F]{64}", str(u.get("type", ""))):
            raise Stop("the snapshot has a malformed coin")
        t = u["type"].lower()
        totals[t] = totals.get(t, 0) + int(u["value"])
    pending = state.get("pendingUtxos")
    return root.get("networkId"), (root.get("publicKey") or {}).get("address"), totals, len(state["availableUtxos"]), len(pending) if isinstance(pending, list) else 0


class Cold:
    def __init__(self, link, public="cold-public.json", node="node", dist=None, stdin=None, say=print):
        self.link, self.public, self.node = link, public, node
        self.dist = dist or os.path.join(REPO, "dist")
        self.stdin, self.say = stdin, say  # stdin: None = this terminal (tests pass their own)
        self.folder = None  # the session folder, once one is open
        self.clocks = 0     # clock events seen
        self.holding = None  # while a cold script has the terminal, events wait here
        self.wallet = None  # the panel's addresses, once worked out

    def on_event(self, code, text):
        """A hot event (the link's reader thread). Shown at once, unless a cold script has the terminal: then it waits,
        so nothing is printed into its summary or its question."""
        lines = clock_advice(text) if code == "clock" else ["  hot %s: %s" % (code, text)]
        if code == "clock":
            self.clocks += 1
        if self.holding is not None:
            self.holding.extend(lines)
        else:
            for line in lines:
                self.say(line)

    def ask(self, prompt):
        """One typed line: from this terminal, or from the stream the tests give (read a byte at a time, so the rest
        is left for the cold script that reads it next)."""
        if self.stdin is None:
            try:
                return input(prompt).strip()
            except EOFError:
                return ""
        self.say(prompt)
        line = b""
        while not line.endswith(b"\n"):
            b = os.read(self.stdin, 1)
            if not b:
                break
            line += b
        return line.decode(errors="replace").strip()

    def have_secret(self):
        return any(os.environ.get(n) for n in COLD_SECRETS)

    def panel(self, goal):
        """Before the hot side is contacted: this wallet's network and addresses, from the phrase (by the cold scripts),
        and cold-public.json made on SHARE or checked against the phrase."""
        if not self.have_secret():
            if not os.path.isfile(self.public):
                raise Stop("No %s here, and COLD_MNEMONIC is not set to make it: read -rs COLD_MNEMONIC; export COLD_MNEMONIC" % self.public)
            return
        export, shielded = self.script("cold-export-public"), self.script("cold-shielded-transfer")
        tmp = tempfile.mkdtemp(prefix="cold-panel-")  # private (0700); holds only the public file it writes
        try:  # both at once: each loads the wallet SDK, which takes a while on a slow machine
            jobs = [subprocess.Popen([self.node] + argv, cwd=tmp, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True) for argv in ([export], [shielded, "--address"])]
            (out1, out2), codes = [j.communicate(timeout=300)[0] for j in jobs], [j.returncode for j in jobs]
            made = os.path.join(tmp, "cold-public.json")
            if codes[0] != 0 or not os.path.isfile(made):
                raise Stop("cold-export-public failed: %s" % last_line(out1))
            data = of.slurp(made)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        pub = json.loads(data)
        if not isinstance(pub.get("address"), str) or not isinstance(pub.get("network"), str):
            raise Stop("cold-export-public wrote no address or network")
        m = SHIELDED.search(out2)
        if codes[1] != 0 or not m:
            raise Stop("cold-shielded-transfer --address failed: %s" % last_line(out2))
        self.wallet = {"network": pub["network"], "unshielded": pub["address"], "shielded": m.group(1)}
        self.say("Wallet (from the phrase in this terminal), network %s:" % pub["network"])
        self.say("  unshielded: %s" % pub["address"])
        self.say("  shielded:   %s" % m.group(1))
        if not os.path.isfile(self.public):
            self.say("No %s here: this is the first time for this wallet in this folder. From now on this wallet uses the "
                     "addresses above. Compare them with the ones you already know for it BEFORE funding it." % self.public)
            what = "save %s and send it to the hot machine" % self.public if goal in PUBLIC_GOALS else "save %s" % self.public
            if self.ask("Type SHARE to %s (anything else stops): " % what) != "SHARE":
                raise Stop("%s not saved; nothing was sent" % self.public)
            of.write_whole(self.public, data, False)
            self.say("Saved %s (public key and address only)." % self.public)
            return
        _, have = self.read_public()
        if (have["address"], have["network"]) != (pub["address"], pub["network"]):
            raise Stop("%s is for %s on %s, but the phrase in this terminal is %s on %s. A mistyped phrase or the wrong folder? "
                       "Move the file aside if you mean to switch wallets. Nothing was sent."
                       % (self.public, have["address"], have["network"], pub["address"], pub["network"]))
        self.say("%s matches this phrase." % self.public)

    def script(self, name):
        p = os.path.join(self.dist, name + ".js")
        if not os.path.isfile(p):
            raise Stop("%s is missing (the cold bundle's dist/)" % name)
        return p

    def read_public(self):
        data = of.read_for_sending("pubkey", self.public)
        pub = json.loads(data)
        if not isinstance(pub.get("address"), str) or not isinstance(pub.get("network"), str):
            raise Stop("%s has no address or network: run cold-export-public" % self.public)
        return data, pub

    def open(self, goal):
        self.link.start(goal)
        folder = os.path.join("optical-sessions", time.strftime("%Y%m%d-%H%M%S") + "-" + self.link.sid)
        os.makedirs(folder, mode=0o700)
        self.folder = folder
        self.say("Session %s with the hot machine: %s  (files in %s)" % (self.link.sid, goal, folder))
        return folder

    def get_snapshot(self, folder, pub):
        self.say("Waiting for the snapshot (the hot side runs hot-watch; its progress shows here)...")
        _, data = self.link.receive({"snapshot"})
        of.check_content("snapshot", data)
        network, address, totals, count, pending = balances(data)
        if network != pub["network"] or address != pub["address"]:
            self.link.abort("wrong-snapshot")
            raise Stop("the snapshot is for %s on %s, not this wallet (%s on %s)" % (address, network, pub["address"], pub["network"]))
        path = os.path.join(folder, SNAPSHOT)
        of.write_whole(path, data, False)
        self.say("Snapshot: %d coin(s)%s, SHA-256 %s..." % (count, ", %d pending" % pending if pending else "", of.short_sha(data)))
        for t, v in sorted(totals.items(), key=lambda x: x[0] != NIGHT):
            self.say("  %s  %s" % ("NIGHT %s" % night(v) if t == NIGHT else "token %s...%s: %d" % (t[:8], t[-8:], v), "" if t == NIGHT else ""))
        if not totals:
            self.say("  no coins")
        return path

    def run_script(self, argv):
        """The cold script on this terminal: its summary, its question, your answer. Ctrl-C reaches it, not this."""
        old = signal.signal(signal.SIGINT, signal.SIG_IGN)
        self.holding = []
        try:
            return subprocess.call([self.node] + argv, stdin=self.stdin)
        finally:
            signal.signal(signal.SIGINT, old)
            held, self.holding = self.holding, None
            if held:
                self.say("While it ran, the hot side said:")
                for line in held:
                    self.say(line)

    def guarded(self, fn, *args):
        """Any refusal here, once a session is open, ends it on both sides at once (the hot side is told, not left
        waiting for its quiet timeout)."""
        try:
            return fn(*args)
        except ol.Aborted:
            raise
        except BaseException:
            self.link.abort("cold-stopped")
            self.link.flush()
            raise

    def status(self):
        self.panel("status")
        data, pub = self.read_public()
        folder = self.open("status")
        self.link.send("pubkey", data)
        self.get_snapshot(folder, pub)
        self.link.end()
        return folder

    def need_secret(self):
        if not any(os.environ.get(n) for n in COLD_SECRETS):
            raise Stop("COLD_MNEMONIC is not set in this terminal: read -rs COLD_MNEMONIC; export COLD_MNEMONIC")

    def transfer(self, recipient, amount, token=None):
        self.need_secret()
        self.panel("transfer")
        script = self.script("cold-transfer")
        data, pub = self.read_public()
        folder = self.open("transfer")
        self.link.send("pubkey", data)
        snap = self.get_snapshot(folder, pub)
        out = os.path.join(folder, TX)
        return self.sign_and_submit("cold-transfer", [script, recipient, amount, snap, out] + (["--token", token] if token else []), folder, out)

    def shielded(self, recipient, amount, token):
        self.need_secret()
        if not re.fullmatch(r"[0-9a-fA-F]{64}", token or ""):
            raise Stop("--token needs the 64-hex token type (for wNIGHT, its color)")
        self.panel("shielded")
        script = self.script("cold-shielded-transfer")
        folder = self.open("shielded")
        feed = self.get_file(folder, "zswapfeed", FEED, "the zswap feed (the hot side runs hot-zswap-feed)")
        out = os.path.join(folder, TX)
        return self.sign_and_submit("cold-shielded-transfer",
                                    [script, recipient, amount, "--token", token, "--feed", feed, "--out", out], folder, out)

    def wrap(self, amount):
        self.need_secret()
        self.panel("wrap")
        script = self.script("cold-deposit")
        data, pub = self.read_public()
        folder = self.open("wrap")
        self.link.send("pubkey", data)
        snap = self.get_snapshot(folder, pub)
        contract = self.get_file(folder, "contractfeed", CONTRACT, "the contract feed (the hot side runs hot-contract-feed)")
        out = os.path.join(folder, TX)
        return self.sign_and_submit("cold-deposit", [script, amount, "--feed", contract, "--snapshot", snap, "--out", out], folder, out)

    def redeem(self, amount, to=None):
        self.need_secret()
        self.panel("redeem")
        script = self.script("cold-redeem")
        folder = self.open("redeem")
        feed = self.get_file(folder, "zswapfeed", FEED, "the zswap feed (the hot side runs hot-zswap-feed)")
        contract = self.get_file(folder, "contractfeed", CONTRACT, "the contract feed (the hot side runs hot-contract-feed)")
        out = os.path.join(folder, TX)
        return self.sign_and_submit("cold-redeem", [script, amount] + ([to] if to else []) +
                                    ["--feed", contract, "--zswap-feed", feed, "--out", out], folder, out)

    def get_file(self, folder, kind, name, what):
        """One file of `kind` from the hot side, checked and saved under this session's fixed name."""
        self.say("Waiting for %s; its progress shows here..." % what)
        _, data = self.link.receive({kind})
        of.check_content(kind, data)
        path = os.path.join(folder, name)
        of.write_whole(path, data, False)
        self.say("%s: %d bytes, SHA-256 %s..." % (name, len(data), of.short_sha(data)))
        return path

    def sign_and_submit(self, name, argv, folder, out):
        """The cold script on this terminal (its summary, its word); then only its fresh tx.hex crosses; the receipt."""
        if not self.clocks:
            self.say("Clock: no clock from the hot side this time; not compared.")
        self.say("\nRunning %s here. Check its summary; it asks for its word (SEND).\n" % name)
        rc = self.run_script(argv)
        if rc != 0 or not os.path.isfile(out):
            self.link.abort("cancelled")
            raise Stop("%s did not write tx.hex (exit %s): nothing was sent" % (name, rc))
        tx = of.read_for_sending("tx", out)
        self.say("\nSending tx.hex: %d bytes, SHA-256 %s..., about %.0f s or less." % (len(tx), of.short_sha(tx), of.eta(len(tx), self.link.baud)))
        self.link.send("tx", tx)
        self.say("Delivered. The hot side submits it (sync, checks, fee); its progress shows here.")
        _, receipt = self.link.receive({"receipt"})
        of.check_content("receipt", receipt)
        of.write_whole(os.path.join(folder, RECEIPT), receipt, False)
        r = json.loads(receipt)
        result = ol.printable(str(r.get("result", "?")))[:40]
        if result == "submitted":
            self.say("SUBMITTED: transaction %s" % ol.printable(str(r.get("tx", "?")))[:80])
        else:
            self.say("NOT SUBMITTED (%s): %s" % (result, ol.printable(str(r.get("reason", "")))[:300]))
        self.link.end()
        return r


def last_line(text):
    lines = [x.strip() for x in text.split("\n") if x.strip()]
    return ol.printable(lines[-1][:200]) if lines else "no output"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Cold side of the optical link: start a goal with the hot machine.")
    sub = ap.add_subparsers(dest="goal", required=True)
    for name in ("status", "transfer", "shielded", "wrap", "redeem"):
        p = sub.add_parser(name)
        p.add_argument("--port", help="the USB serial adapter (default: the only one plugged in)")
        if name in ("wrap", "redeem"):
            p.add_argument("amount", help="wrap: STAR of NIGHT to lock; redeem: wNIGHT's smallest unit (paid out as STAR)")
        if name == "redeem":
            p.add_argument("--to", help="unshielded mn_addr_... for the NIGHT (default: this wallet's own)")
        if name in ("transfer", "shielded"):
            p.add_argument("recipient")
            p.add_argument("amount", help="in STAR (1 NIGHT = 1,000,000 STAR), or the token's smallest unit")
            p.add_argument("--token", required=name == "shielded",
                           help="64-hex token type (transfer: default NIGHT; shielded: required, for wNIGHT its color)")
        p.add_argument("--baud", type=int, default=9600)
        p.add_argument("--public", default="cold-public.json")
        p.add_argument("--node", default="node", help="path to Node 22")
        p.add_argument("--dist", default=None, help="folder with the built scripts (default: dist/ next to tools/)")
    a = ap.parse_args(argv)
    if a.baud not in ol.BAUDS:
        raise SystemExit("--baud must be one of %s." % ", ".join(map(str, sorted(ol.BAUDS))))
    fd = ol.open_port(ol.choose_port(a.port), a.baud, True)
    link = ol.Link(fd, a.baud, "cold", log=lambda t: print("  link: " + t), on_event=lambda c, t: cold.on_event(c, t))
    cold = Cold(link, a.public, a.node, a.dist)
    try:
        if a.goal == "status":
            cold.guarded(cold.status)
        elif a.goal == "transfer":
            cold.guarded(cold.transfer, a.recipient, a.amount, a.token)
        elif a.goal == "shielded":
            cold.guarded(cold.shielded, a.recipient, a.amount, a.token)
        elif a.goal == "wrap":
            cold.guarded(cold.wrap, a.amount)
        else:
            cold.guarded(cold.redeem, a.amount, a.to)
        print("Done. Files in %s" % cold.folder)
        return 0
    except (Stop, of.FileError, ol.LinkError) as e:
        print("STOPPED: %s" % e)
        return 1
    except KeyboardInterrupt:
        link.abort("cancelled")
        link.flush()
        print("\nCancelled. Nothing was sent after this point.")
        return 130
    finally:
        link.stop()
        os.close(fd)


if __name__ == "__main__":
    sys.exit(main())
