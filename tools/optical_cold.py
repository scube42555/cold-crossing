#!/usr/bin/env python3
"""Optical link, cold side of the goals (OPTICAL-DESIGN.md section 6, phase L4). Starts a session with the hot machine
and runs the cold scripts with fixed arguments; it never touches a key and never answers a script's question.

    python3 tools/optical_cold.py status   <port> [--baud 9600] [--public cold-public.json]
        the hot side reads the wallet's coins (hot-watch); the balances are shown here
    read -rs COLD_MNEMONIC; export COLD_MNEMONIC                 (for transfer; the cold script reads it, this never does)
    python3 tools/optical_cold.py transfer <port> <recipient> <amount in STAR> [--token <64 hex>] [--baud 9600]
        snapshot from the hot side, then cold-transfer here: it shows its summary and asks for SEND on this terminal;
        only then is tx.hex sent; the hot side submits it and sends back a receipt
    python3 tools/optical_cold.py shielded <port> <recipient mn_shield-addr_...> <amount> --token <64 hex> [--baud 9600]
        the zswap feed from the hot side (its cold-shielded-txs.txt), then cold-shielded-transfer here (SEND, then it
        proves for minutes, from prover-keys/ in this folder); then as transfer
    python3 tools/optical_cold.py wrap   <port> <amount in STAR>
        snapshot and the wnight contract feed from the hot side, then cold-deposit here (SEND; proves about 3 min)
    python3 tools/optical_cold.py redeem <port> <amount> [--to <mn_addr_...>]
        the zswap feed and the contract feed, then cold-redeem here (SEND; proves about 10 min); NIGHT goes to this
        wallet's own unshielded address unless --to
    wrap and redeem use prover-keys/ and wnight/ in this folder, as when run by hand
    common options: --node node, --dist <folder with the built scripts>

Run it in the cold working folder (where cold-public.json is). Every session gets a folder of its own,
optical-sessions/<time>-<session>/, for what arrives and what the script writes. The recipient and the amount stay on
this machine: the hot side learns only the goal, and the transaction once you have typed SEND.
"""
import argparse
import json
import os
import re
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import optical_file as of  # noqa: E402
import optical_link as ol  # noqa: E402

REPO = os.path.dirname(HERE)
NIGHT = "0" * 64
SNAPSHOT, TX, RECEIPT, FEED, CONTRACT = "cold-unshielded.snapshot.json", "tx.hex", "receipt.json", "cold-zswap.feed.json", "cold-contract.feed.json"
COLD_SECRETS = ("COLD_MNEMONIC", "COLD_SEED")  # only whether one is set is looked at, never the value


class Stop(Exception):
    """The session cannot go on; the message says why."""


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
        try:
            return subprocess.call([self.node] + argv, stdin=self.stdin)
        finally:
            signal.signal(signal.SIGINT, old)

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
        script = self.script("cold-shielded-transfer")
        folder = self.open("shielded")
        feed = self.get_file(folder, "zswapfeed", FEED, "the zswap feed (the hot side runs hot-zswap-feed)")
        out = os.path.join(folder, TX)
        return self.sign_and_submit("cold-shielded-transfer",
                                    [script, recipient, amount, "--token", token, "--feed", feed, "--out", out], folder, out)

    def wrap(self, amount):
        self.need_secret()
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


def main(argv=None):
    ap = argparse.ArgumentParser(description="Cold side of the optical link: start a goal with the hot machine.")
    sub = ap.add_subparsers(dest="goal", required=True)
    for name in ("status", "transfer", "shielded", "wrap", "redeem"):
        p = sub.add_parser(name)
        p.add_argument("port")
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
    fd = ol.open_port(a.port, a.baud, True)
    link = ol.Link(fd, a.baud, "cold", log=lambda t: print("  link: " + t),
                   on_event=lambda c, t: print("  hot %s: %s" % (c, t)))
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
