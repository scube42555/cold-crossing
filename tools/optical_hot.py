#!/usr/bin/env python3
"""Optical link, hot side of the goals (OPTICAL-DESIGN.md section 6, phase L4). Waits for the cold machine to start a
session and answers it by running the hot scripts, the same ones the hot page runs, with fixed arguments:

  status    receive cold-public.json; hot-watch; send the snapshot
  transfer  as status; then receive tx.hex; sponsor-submit; send a receipt (submitted with its id, or why not)
  shielded  hot-zswap-feed over cold-shielded-txs.txt (in --dir); send the feed; then as transfer (sponsor-submit
            adds the spend to that list, so the next feed has the change)
  wrap      as status, then hot-contract-feed (the pinned wnight contract) and send it; then as transfer
  redeem    as shielded for the feed, then hot-contract-feed; then as transfer
  ada       G6, Cardano preprod: receive the payment asked for; cardano-build; send the unsigned transfer; receive
            the signature; cardano-submit (its SUBMIT answered as sponsor-submit's); send a receipt. No sponsor
  with the cold side's --to-from-hot (transfer, shielded, redeem): first the recipient, from --recipient when it is
            of the kind asked for, or asked on this terminal; the cold side checks it and has the person compare a new
            one with the recipient's own wallet (OPTICAL-DESIGN.md, G5)

    read -rs SPONSOR_MNEMONIC; export SPONSOR_MNEMONIC          (for transfer; the scripts read it, this never does)
    python3 tools/optical_hot.py [--port /dev/ttyUSB0] [--baud 9600] [--dir .] [--confirm-submit] [--recipient <addr>] [--node node] [--dist dist]

The cold side's typed word (SEND) is the consent; sponsor-submit's own "Type SUBMIT" question is answered here,
after its checks have passed, unless --confirm-submit asks you instead. sponsor-submit still checks everything it
always checks and refuses on a mismatch. Every session gets a folder of its own, <dir>/optical/<time>-<session>/, so
nothing from one session is mistaken for another's; the sponsor's saved state stays in <dir> as before.

For a goal that submits, sponsor-sync starts in the background as the session opens, so the sponsor catches up while
the cold side proves; sponsor-submit waits for it to end (they share the state file). With no saved sponsor state (a
first sync, hours) the session stops at once and the sync keeps running. The hot time goes to the cold side, which
compares it with its own clock (OPTICAL-DESIGN.md, G4). Stop with Ctrl-C.
"""
import argparse
import codecs
import json
import os
import re
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import addresses as ad  # noqa: E402
import optical_file as of  # noqa: E402
import optical_link as ol  # noqa: E402

REPO = os.path.dirname(HERE)
ASK = "-to-from-hot"  # the cold side asks this side for the recipient (G5)
BASE_GOALS = {"status", "transfer", "shielded", "wrap", "redeem", "ada"}
SPONSORED = {"transfer", "shielded", "wrap", "redeem"}  # the goals sponsor-submit ends
GOALS = BASE_GOALS | {g + ASK for g in ("transfer", "shielded", "redeem")}
PROMPT = "Type SUBMIT to continue:"  # the end of sponsor-submit's question (as hot_server.py)
CARDANO_PROMPT = "Type SUBMIT:"  # the end of cardano-submit's
CARDANO_SUBMITTED = re.compile(r"Submitted ([0-9a-f]{64})\.")
UNSIGNED, WITNESS = "cardano-unsigned.json", "cardano-witness.json"
SUBMITTED = re.compile(r"Submitted transaction ([0-9a-f]{64})")
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07")
PUBLIC, SNAPSHOT, TX, FEED = "cold-public.json", "cold-unshielded.snapshot.json", "tx.hex", "cold-zswap.feed.json"
CONTRACT = "cold-contract.feed.json"  # hot-contract-feed's default name; it runs in the session folder to write there
TX_LIST = "cold-shielded-txs.txt"  # the cold wallet's shielded transactions, in --dir (sponsor-submit appends to it)
SPONSOR_SECRETS = ("SPONSOR_MNEMONIC", "SPONSOR_SEED")  # only whether one is set is looked at, never the value


class Step(Exception):
    """A hot step failed; the message goes to the cold side in the receipt or an event."""


class Runner:
    """One hot script, its output echoed here and its latest line sent to the cold side as progress."""

    def __init__(self, link, argv, cwd, env, echo, code="hot", prefix="  | "):
        self.link, self.echo, self.code, self.prefix = link, echo, code, prefix  # code None: no progress events
        self.text, self.lock = "", threading.Lock()
        self.proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, bufsize=0)
        self.thread = threading.Thread(target=self._read, daemon=True)
        self.thread.start()

    def _read(self):
        dec = codecs.getincrementaldecoder("utf-8")("replace")
        last_event, pending = 0.0, ""
        while True:
            chunk = os.read(self.proc.stdout.fileno(), 4096)
            if not chunk:
                break
            text = ANSI.sub("", dec.decode(chunk)).replace("\r\n", "\n").replace("\r", "\n")
            with self.lock:
                self.text += text
            pending += text
            *lines, pending = pending.split("\n")
            for line in lines:
                self.echo(self.prefix + ol.printable(line))
            last = next((x for x in reversed(lines) if x.strip()), None)
            if self.code and last and time.monotonic() - last_event > 5:
                self.link.event(self.code, last.strip()[:160])
                last_event = time.monotonic()
        if pending:
            self.echo(self.prefix + ol.printable(pending))

    def output(self):
        with self.lock:
            return self.text

    def at_prompt(self, prompt=PROMPT):
        with self.lock:
            return self.text[-300:].rstrip().endswith(prompt)

    def answer(self, line):
        self.proc.stdin.write(line.encode())
        self.proc.stdin.close()

    def wait(self):
        rc = self.proc.wait()
        self.thread.join(5)
        for pipe in (self.proc.stdin, self.proc.stdout):
            if not pipe.closed:
                pipe.close()
        return rc

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()


class Hot:
    def __init__(self, link, directory, node="node", dist=None, confirm_submit=False, ask=input, echo=print, recipient=None):
        self.link, self.dir, self.node = link, os.path.abspath(directory), node
        self.dist = dist or os.path.join(REPO, "dist")
        self.confirm_submit, self.ask, self.echo = confirm_submit, ask, echo
        self.network = os.environ.get("MIDNIGHT_NETWORK", "preprod")
        # The scripts get this environment unchanged (the secrets they need are in it), apart from the settings that
        # would point them at other files than this session's.
        self.env = dict(os.environ)
        for name in ("COLD_PUBLIC_FILE", "SNAPSHOT_FILE", "COLD_TX_LIST", "npm_config_dry_run"):
            self.env.pop(name, None)
        self.recipient = recipient  # --recipient: proposed to a cold side that asks, when its kind fits
        self.sync = None  # the background sponsor-sync, kept across sessions: one at a time
        self.sync_started = None

    def script(self, name):
        p = os.path.join(self.dist, name + ".js")
        if not os.path.isfile(p):
            raise Step("%s is missing on the hot machine (npm run build)" % name)
        return p

    def run(self, argv, extra_env=None, cwd=None, **kw):
        env = dict(self.env, **(extra_env or {}))
        return Runner(self.link, [self.node] + argv, cwd or self.dir, env, self.echo, **kw)

    # -- the sponsor, ahead of the last step --

    def sponsor_ahead(self, wait=120.0):
        """Start sponsor-sync (unless one is still running) and see where it resumes from. No saved state means a
        first sync, hours: stop the session now, before the cold side builds and proves, and let the sync run on."""
        if self.sync is None or self.sync.proc.poll() is not None:
            if self.sync is not None:
                self.sync.wait()
            self.echo("Starting sponsor-sync in the background (the sponsor catches up while the cold side works)...")
            self.sync = self.run([self.script("sponsor-sync")], code=None, prefix="  sync | ")
            self.sync_started = time.strftime("%H:%M")
        end = time.monotonic() + wait
        while time.monotonic() < end:
            out = self.sync.output()
            if "No saved state" in out:
                raise Step("the sponsor has no saved state: a first sync takes hours. It has been running on the hot machine "
                           "since %s (sponsor-sync); start the goal again when it has finished" % self.sync_started)
            if "Resuming from" in out:
                self.link.event("sponsor", "syncing in the background (resumes from its saved state)")
                return
            if self.sync.proc.poll() is not None:
                if self.sync.wait() != 0:
                    raise Step("sponsor-sync failed: %s" % last_line(out))
                return
            time.sleep(0.2)
        self.echo("sponsor-sync has not said yet where it resumes from; going on.")

    def sponsor_done(self):
        """Before sponsor-submit: let the background sync finish, so the two never share the state file."""
        if self.sync is None:
            return
        if self.sync.proc.poll() is None:
            self.echo("Waiting for the background sponsor-sync to finish...")
            self.link.event("step", "waiting for the sponsor's sync to finish")
        rc = self.sync.wait()
        if rc == 0:
            self.echo("sponsor-sync finished.")
            self.link.event("sponsor", "synced (%s UTC)" % time.strftime("%H:%M:%S", time.gmtime()))
        else:
            self.echo("sponsor-sync ended with exit %s: %s. sponsor-submit syncs by itself." % (rc, last_line(self.sync.output())))
        self.sync = None

    def clock(self):
        self.link.event("clock", clock_text())

    def session_folder(self):
        folder = os.path.join(self.dir, "optical", time.strftime("%Y%m%d-%H%M%S") + "-" + self.link.sid)
        os.makedirs(folder, mode=0o700)
        return folder

    # -- the steps --

    def take_public(self, folder):
        _, data = self.link.receive({"pubkey"})
        of.check_content("pubkey", data)
        pub = json.loads(data)
        if pub.get("network") != self.network:
            self.link.event("refused", "cold-public.json is for %s; the hot machine is on %s" % (pub.get("network"), self.network))
            raise Step("cold-public.json is for network %r, this machine runs %r" % (pub.get("network"), self.network))
        of.write_whole(os.path.join(folder, PUBLIC), data, False)
        self.echo("Received cold-public.json for %s" % ol.printable(str(pub.get("address", "?"))))

    def watch(self, folder):
        self.link.event("step", "hot-watch: reading the cold wallet's coins")
        self.echo("Running hot-watch...")
        r = self.run([self.script("hot-watch"), os.path.join(folder, PUBLIC), os.path.join(folder, SNAPSHOT)])
        if r.wait() != 0 or not os.path.isfile(os.path.join(folder, SNAPSHOT)):
            raise Step("hot-watch failed: %s" % last_line(r.output()))
        data = of.slurp(os.path.join(folder, SNAPSHOT))
        of.check_content("snapshot", data)
        self.link.event("step", "sending the snapshot")
        self.link.send("snapshot", data)
        self.echo("Snapshot sent.")

    def feed(self, folder):
        listed = os.path.join(self.dir, TX_LIST)
        if not os.path.isfile(listed):
            raise Step("no %s on the hot machine: list the transactions that paid the cold shielded address in it" % TX_LIST)
        self.link.event("step", "hot-zswap-feed: the cold wallet's shielded coins")
        self.echo("Running hot-zswap-feed...")
        out = os.path.join(folder, FEED)
        r = self.run([self.script("hot-zswap-feed"), "--list", listed, "--out", out])
        if r.wait() != 0 or not os.path.isfile(out):
            raise Step("hot-zswap-feed failed: %s" % last_line(r.output()))
        data = of.slurp(out)
        of.check_content("zswapfeed", data)
        self.link.event("step", "sending the feed")
        self.link.send("zswapfeed", data)
        self.echo("Feed sent.")

    def contract(self, folder):
        """Last before the cold side builds: any wrap or redeem on chain makes a contract feed stale."""
        self.link.event("step", "hot-contract-feed: the wnight contract's state")
        self.echo("Running hot-contract-feed...")
        r = self.run([self.script("hot-contract-feed")], cwd=folder)
        out = os.path.join(folder, CONTRACT)
        if r.wait() != 0 or not os.path.isfile(out):
            raise Step("hot-contract-feed failed: %s" % last_line(r.output()))
        data = of.slurp(out)
        of.check_content("contractfeed", data)
        self.link.event("step", "sending the contract feed")
        self.link.send("contractfeed", data)
        self.echo("Contract feed sent.")

    def send_recipient(self, kind):
        """G5: the cold side asked for the recipient. --recipient if it fits, else asked here. The cold side checks it
        again, and has the person compare a new one with the recipient's own wallet before using it."""
        given, tries = self.recipient, 0
        while True:
            if given:
                try:
                    addr = ad.classify(given)
                    if addr.chain != "midnight" or addr.kind != kind or addr.network != self.network:
                        raise ad.AddressError("this is a %s %s address; the cold side asked for a %s one on midnight-%s"
                                              % (addr.place, addr.kind, kind, self.network))
                    break
                except ad.AddressError as e:
                    self.echo("Recipient refused: %s" % e)
            tries += 1
            if tries > 3:
                raise Step("no usable recipient given on the hot machine")
            self.link.event("step", "the hot machine is asking for the recipient")
            given = self.ask("The cold side asks for the recipient: paste a %s %s address (empty stops): " % (kind, self.network)).strip()
            if not given:
                raise Step("no recipient given on the hot machine")
        self.echo("Proposing to the cold side: %s" % addr.text)
        self.link.send("recipient", json.dumps({"kind": kind, "address": addr.text}).encode())

    def submit(self, folder):
        self.echo("Waiting for the cold side to build and sign (it asks for SEND there)...")
        self.clock()  # again, just before the cold side builds: what it checks expiries against
        self.link.event("step", "waiting for tx.hex")
        _, data = self.link.receive({"tx"})
        of.check_content("tx", data)
        tx = os.path.join(folder, TX)
        of.write_whole(tx, data, False)
        self.echo("Received tx.hex: %d bytes, SHA-256 %s..." % (len(data), of.short_sha(data)))
        self.sponsor_done()
        self.link.event("step", "sponsor-submit: sync, checks, fee, submit")
        r = self.run([self.script("sponsor-submit"), tx],
                     {"SNAPSHOT_FILE": os.path.join(folder, SNAPSHOT), "COLD_PUBLIC_FILE": os.path.join(folder, PUBLIC)})
        answered = self.answer_submit(r, PROMPT, "SEND")
        rc = r.wait()
        m = SUBMITTED.search(r.output())
        if rc == 0 and m:
            return {"result": "submitted", "tx": m.group(1)}
        if answered and self.confirm_submit and "Cancelled" in r.output():
            return {"result": "cancelled", "reason": "not confirmed on the hot machine"}
        return {"result": "failed", "reason": last_line(r.output())}

    def answer_submit(self, r, prompt, word):
        """A submit script's SUBMIT question: answered here (the cold side's typed word is the consent), or asked on
        this terminal with --confirm-submit. True once it was answered."""
        answered = False
        while r.proc.poll() is None:
            if not answered and r.at_prompt(prompt):
                answered = True
                if self.confirm_submit:
                    typed = self.ask("Type SUBMIT to submit (anything else cancels): ").strip()
                else:
                    typed = "SUBMIT"
                    self.echo("  (answered SUBMIT: the cold side's %s is the consent; --confirm-submit asks here)" % word)
                r.answer(("SUBMIT" if typed == "SUBMIT" else "") + "\n")
            time.sleep(0.2)
        return answered

    def ada(self, folder):
        """G6: the cold side asks for an ADA payment; cardano-build makes it, the cold side signs it, cardano-submit
        puts the signature on and submits it."""
        self.link.event("step", "waiting for the payment asked for")
        _, data = self.link.receive({"cardanoreq"})
        of.check_content("cardanoreq", data)
        req = json.loads(data)
        for which in ("from", "to"):
            try:
                addr = ad.classify(req[which])
                if addr.chain != "cardano" or addr.network == "mainnet":
                    raise ad.AddressError("not a Cardano test-network address")
            except ad.AddressError as e:
                self.link.event("refused", "the %s address: %s" % (which, e))
                raise Step("the cold side's %s address: %s" % (which, e))
        self.echo("Asked for: %s ADA from %s to %s" % (req["ada"], req["from"], req["to"]))
        unsigned = os.path.join(folder, UNSIGNED)
        self.link.event("step", "cardano-build: the sender's coins and the parameters, through Demeter")
        self.echo("Running cardano-build...")
        r = self.run([self.script("cardano-build"), "--from", req["from"], "--to", req["to"], "--ada", req["ada"], "--out", unsigned])
        if r.wait() != 0 or not os.path.isfile(unsigned):
            raise Step("cardano-build failed: %s" % last_line(r.output()))
        data = of.read_for_sending("cunsigned", unsigned)
        self.link.event("step", "sending the unsigned transfer")
        self.link.send("cunsigned", data)
        self.echo("Unsigned transfer sent (%d bytes, SHA-256 %s...). Waiting for the cold side to sign (it asks for SIGN there)..."
                  % (len(data), of.short_sha(data)))
        self.link.event("step", "waiting for the signature")
        _, data = self.link.receive({"cwitness"})
        of.check_content("cwitness", data)
        witness = os.path.join(folder, WITNESS)
        of.write_whole(witness, data, False)
        self.echo("Received the signature: %d bytes, SHA-256 %s..." % (len(data), of.short_sha(data)))
        self.link.event("step", "cardano-submit: check the signature, submit, wait for the chain")
        r = self.run([self.script("cardano-submit"), unsigned, witness], cwd=folder)
        answered = self.answer_submit(r, CARDANO_PROMPT, "SIGN")
        rc = r.wait()
        m = CARDANO_SUBMITTED.search(r.output())
        if m:
            on_chain = "On chain:" in r.output()
            return {"result": "submitted", "tx": m.group(1), "chain": "cardano-preprod",
                    **({} if on_chain else {"note": last_line(r.output())})}
        if answered and self.confirm_submit and "Cancelled" in r.output():
            return {"result": "cancelled", "reason": "not confirmed on the hot machine"}
        return {"result": "failed", "reason": last_line(r.output()) if rc else "no transaction id in cardano-submit's output"}

    def session(self, goal):
        asked = goal.endswith(ASK)
        goal = goal[:-len(ASK)] if asked else goal
        folder = self.session_folder()
        sid = self.link.sid  # the link forgets it once the session ends
        self.echo("Session %s: %s%s  (files in %s)" % (sid, goal, ", the cold side asks for the recipient" if asked else "", folder))
        try:
            self.clock()
            if goal == "ada":
                receipt = self.ada(folder)
                self.echo("Result: %s" % json.dumps(receipt))
                self.link.send("receipt", json.dumps(receipt).encode())
                self.link.end()
                self.echo("Session %s done." % sid)
                return
            if goal in SPONSORED and not any(os.environ.get(n) for n in SPONSOR_SECRETS):
                raise Step("SPONSOR_MNEMONIC is not set on the hot machine")
            if goal in SPONSORED:
                self.sponsor_ahead()
            if asked:
                self.send_recipient("shielded" if goal == "shielded" else "unshielded")
            if goal in ("status", "transfer", "wrap"):
                self.take_public(folder)
                self.watch(folder)
            else:
                self.feed(folder)
            if goal in ("wrap", "redeem"):
                self.contract(folder)
            if goal != "status":
                receipt = self.submit(folder)
                self.echo("Result: %s" % json.dumps(receipt))
                self.link.send("receipt", json.dumps(receipt).encode())
            self.link.end()
            self.echo("Session %s done." % sid)
        except (Step, of.FileError) as e:
            self.echo("Session %s stopped: %s" % (sid, e))
            self.link.event("failed", str(e)[:180])
            self.link.abort("hot-failed")
            self.link.end()
        except ol.LinkError as e:
            self.echo("Session %s ended: %s" % (sid, e))
            self.link.end()


def clock_text(now=None):
    """This machine's time for the cold side: UTC to the millisecond, and local with its zone, e.g.
    2026-12-07T14:31:05.123Z local 2026-12-07 06:31:05 PST."""
    now = time.time() if now is None else now
    return "%s.%03dZ local %s" % (time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)), int(now * 1000) % 1000,
                                  time.strftime("%Y-%m-%d %H:%M:%S %Z", time.localtime(now)))


def last_line(text):
    lines = [x.strip() for x in text.split("\n") if x.strip()]
    return ol.printable(lines[-1][:200]) if lines else "no output"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Hot side of the optical link: answers the cold machine's sessions.")
    ap.add_argument("--port", help="the USB serial adapter (default: the only one plugged in)")
    ap.add_argument("--baud", type=int, default=9600)
    ap.add_argument("--dir", default=".", help="the hot working folder (the sponsor's saved state is here)")
    ap.add_argument("--confirm-submit", action="store_true", help="ask here before submitting (default: the cold side's SEND is the consent)")
    ap.add_argument("--node", default="node", help="path to Node 22")
    ap.add_argument("--dist", default=None, help="folder with the built scripts (default: dist/ of this repository)")
    ap.add_argument("--recipient", help="an address to propose when the cold side asks (--to-from-hot); asked here otherwise")
    a = ap.parse_args(argv)
    if a.baud not in ol.BAUDS:
        raise SystemExit("--baud must be one of %s." % ", ".join(map(str, sorted(ol.BAUDS))))
    if not os.path.isdir(a.dir):
        raise SystemExit("No folder %s." % a.dir)
    a.port = ol.choose_port(a.port)
    fd = ol.open_port(a.port, a.baud, True)
    link = ol.Link(fd, a.baud, "hot", goals=GOALS, log=lambda t: print("  link: " + t))
    if a.recipient:
        try:
            ad.classify(a.recipient)
        except ad.AddressError as e:
            raise SystemExit("--recipient: %s" % e)
    hot = Hot(link, a.dir, a.node, a.dist, a.confirm_submit, recipient=a.recipient)
    print("Hot side on %s at %d baud, network %s, goals: %s. SUBMIT: %s. Waiting for the cold machine (Ctrl-C stops)."
          % (a.port, a.baud, hot.network, ", ".join(sorted(BASE_GOALS)), "asked here" if a.confirm_submit else "answered by the cold side's SEND"))
    try:
        while True:
            goal = link.wait_hello()
            hot.session(goal)
    except KeyboardInterrupt:
        link.abort("hot-stopped")
        link.flush()
        print("\nStopped.")
        return 0
    finally:
        link.stop()
        os.close(fd)


if __name__ == "__main__":
    sys.exit(main())
