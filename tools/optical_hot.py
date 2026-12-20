#!/usr/bin/env python3
"""Optical link, hot side of the goals (OPTICAL-DESIGN.md section 6, phase L4). Waits for the cold machine to start a
session and answers it by running the hot scripts, the same ones the hot page runs, with fixed arguments:

  status    receive cold-public.json; hot-watch; send the snapshot
  transfer  as status; then receive tx.hex; sponsor-submit; send a receipt (submitted with its id, or why not)
  shielded  hot-zswap-feed over cold-shielded-txs.txt (in --dir); send the feed; then as transfer (sponsor-submit
            adds the spend to that list, so the next feed has the change)
  wrap      as status, then hot-contract-feed (the pinned wnight contract) and send it; then as transfer
  redeem    as shielded for the feed, then hot-contract-feed; then as transfer
  ada       G6, Cardano preprod (mainnet with ALLOW_MAINNET=1 here, when the cold side asks for it): receive the
            payment asked for (and its message, if any); cardano-build; send the unsigned transfer; receive
            the signature; cardano-submit (its SUBMIT answered as sponsor-submit's); send a receipt. No sponsor
  with --bridge (in the hot bridge folder, MIDNIGHT_NETWORK=preview; README section 16), the bridge goals:
  lock      receive the lock asked for, with the destination the cold side sealed; bridge-lock --sealed; then as ada
  mint      bridge-scan: send the locks not yet minted; hot-contract-feed (the bridge contract); then as transfer
  burn      hot-zswap-feed (cold-shielded-txs.txt here); the contract feed; then as transfer
  payout    bridge-payout-prep (BRIDGE_HOT_MNEMONIC); the contract feed; receive the payout signed with the cold share;
            bridge-payout-submit adds the hot share and submits (SUBMIT answered as above); a receipt
  mark-paid bridge-payout-prep; the contract feed; then as transfer
  settle    G7, the operator's round: bridge-scan, bridge-payout-prep and the contract feed; the cold side's counts;
            then each act it asks for (never more of a kind than it said), with fresh files: a mint as mint, a payout
            as payout, a mark as mark-paid. After a Midnight call the next contract feed waits until that call shows
            in the contract's state (sponsor-submit does not wait for the block)
  BRIDGE_HOT_MNEMONIC goes only to bridge-payout-prep and bridge-payout-submit; no other script gets it
  with the cold side's --to-from-hot (transfer, shielded, redeem): first the recipient, from --recipient when it is
            of the kind asked for, or asked on this terminal; the cold side checks it and has the person compare a new
            one with the recipient's own wallet (OPTICAL-DESIGN.md, G5)

    read -rs SPONSOR_MNEMONIC; export SPONSOR_MNEMONIC          (for transfer; the scripts read it, this never does)
    python3 tools/optical_hot.py [--port /dev/ttyUSB0] [--baud 38400] [--dir .] [--confirm-submit] [--recipient <addr>] [--node node] [--dist dist]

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
import shutil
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
BRIDGE_GOALS = {"lock", "mint", "burn", "payout", "mark-paid", "settle", "tranche-pay"}  # only with --bridge, in the bridge folder, on preview
BASE_GOALS = {"status", "transfer", "shielded", "wrap", "redeem", "ada"} | BRIDGE_GOALS
SPONSORED = {"transfer", "shielded", "wrap", "redeem", "mint", "burn", "mark-paid", "settle"}  # the goals sponsor-submit ends
HOT_SHARE_SECRETS = ("BRIDGE_HOT_MNEMONIC",)  # the bridge's hot share: only bridge-payout-prep and -submit get it
BRIDGE_CONFIG = "bridge-config.json"
PENDING, PAYIN, PAYOUT = "bridge-pending.json", "bridge-payout-input.json", "bridge-payout.json"
TRANCHE, TRANCHE_LOG = "bridge-tranche.json", "tranche-submit.log"  # G8: in the session folder
HELD_DIR = "held-tranches"  # G8: in the bridge folder; bridge-payout-prep reports every tranche here to the cold side
TRANCHE_CHECKED = re.compile(r"^Tranche: .*, (\d+) payout\(s\) held for later; both shares' signatures verify\.$", re.M)
GOALS = BASE_GOALS | {g + ASK for g in ("transfer", "shielded", "redeem")}
PROMPT = "Type SUBMIT to continue:"  # the end of sponsor-submit's question (as hot_server.py)
CARDANO_PROMPT = "Type SUBMIT:"  # the end of cardano-submit's
CARDANO_SUBMITTED = re.compile(r"Submitted ([0-9a-f]{64})\b")  # cardano-submit's and bridge-payout-submit's
UNSIGNED, WITNESS = "cardano-unsigned.json", "cardano-witness.json"
SUBMITTED = re.compile(r"Submitted transaction ([0-9a-f]{64,66})\b")  # Midnight ids are 66 hex (a 00 prefix)
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07")
PUBLIC, SNAPSHOT, TX, FEED = "cold-public.json", "cold-unshielded.snapshot.json", "tx.hex", "cold-zswap.feed.json"
CONTRACT = "cold-contract.feed.json"  # hot-contract-feed's default name; it runs in the session folder to write there
TX_LIST = "cold-shielded-txs.txt"  # the cold wallet's shielded transactions, in --dir (sponsor-submit appends to it)
SPONSOR_SECRETS = ("SPONSOR_MNEMONIC", "SPONSOR_SEED")  # only whether one is set is looked at, never the value


# A read-only step that fails runs again after these rests (seconds): 3 tries in all. The indexer and Demeter answer
# again within seconds after most of their blips (2026-12-18: one failed tip read in a settle round, fine a minute later).
RETRY_REST = (15, 30)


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


BRIDGE_PAIRS = {"preprod": ("preview", "preprod"), "mainnet": ("mainnet",)}  # as core/bridgenet.ts


def bridge_networks(path):
    """The (Cardano, Midnight) networks a bridge-config.json names: a pair these scripts bridge, mainnet only with
    ALLOW_MAINNET=1. The scripts check the same again."""
    try:
        with open(path) as f:
            c = json.load(f)
        cnet, mnet = c["cardano"]["network"], c["midnight"]["network"]
    except (OSError, ValueError, KeyError, TypeError):
        raise Step("%s names no networks (cardano.network, midnight.network)" % path)
    if mnet not in BRIDGE_PAIRS.get(cnet, ()):
        raise Step("%s names Cardano %s and Midnight %s: not a pair these scripts bridge" % (path, str(cnet)[:12], str(mnet)[:12]))
    if "mainnet" in (cnet, mnet) and os.environ.get("ALLOW_MAINNET") != "1":
        raise Step("this bridge is on MAINNET, which moves real funds: set ALLOW_MAINNET=1 to go on")
    return cnet, mnet


class Hot:
    def __init__(self, link, directory, node="node", dist=None, confirm_submit=False, ask=input, echo=print, recipient=None,
                 bridge=False):
        self.link, self.dir, self.node = link, os.path.abspath(directory), node
        self.dist = dist or os.path.join(REPO, "dist")
        self.confirm_submit, self.ask, self.echo = confirm_submit, ask, echo
        self.network = os.environ.get("MIDNIGHT_NETWORK", "preprod")
        # The scripts get this environment unchanged (the secrets they need are in it), apart from the settings that
        # would point them at other files than this session's.
        self.env = dict(os.environ)
        for name in ("COLD_PUBLIC_FILE", "SNAPSHOT_FILE", "COLD_TX_LIST", "npm_config_dry_run") + HOT_SHARE_SECRETS:
            self.env.pop(name, None)
        self.bridge = bridge  # --bridge: the bridge goals, in the bridge folder (its bridge-config.json), on its networks
        self.cardano_net, self.midnight_net = "preprod", "preview"  # a bridge's, from its config (bridge_networks)
        if bridge:
            self.cardano_net, self.midnight_net = bridge_networks(os.path.join(self.dir, BRIDGE_CONFIG))
        self.recipient = recipient  # --recipient: proposed to a cold side that asks, when its kind fits
        self.sync = None  # the background sponsor-sync, kept across sessions: one at a time
        self.sync_started = None
        self.settle_wait, self.settle_poll = 600.0, 10.0  # settle: how long, and how often, to look for a call on chain
        self.retry_rest = RETRY_REST  # read-only steps: the rests between tries (tests set them to 0)

    def retried(self, name, attempt):
        """A read-only step (it reads public data, or looks up with the hot share, and writes a file; it never signs or
        submits): a failure is often the indexer or Demeter for a moment, so it rests and runs again, len(retry_rest)+1
        tries in all, before the session stops. Never used for a step that submits: a second try could submit twice."""
        tries = len(self.retry_rest) + 1
        for n in range(1, tries + 1):
            try:
                return attempt()
            except Step as e:
                if n == tries:
                    raise Step("after %d tries, %s" % (tries, e))
                rest = self.retry_rest[n - 1]
                self.echo("%s failed (try %d of %d): %s. Trying again in %d s..." % (name, n, tries, e, rest))
                self.link.event("retry", "%s failed (try %d of %d), trying again in %d s: %s" % (name, n, tries, rest, e))
                time.sleep(rest)

    def script(self, name):
        p = os.path.join(self.dist, name + ".js")
        if not os.path.isfile(p):
            raise Step("%s is missing on the hot machine (npm run build)" % name)
        return p

    def run(self, argv, extra_env=None, cwd=None, hot_share=False, **kw):
        env = dict(self.env, **(extra_env or {}))
        if hot_share:  # the scripts that sign or look up with the hot share
            env.update({n: os.environ[n] for n in HOT_SHARE_SECRETS if n in os.environ})
        return Runner(self.link, [self.node] + argv, cwd or self.dir, env, self.echo, **kw)

    # -- the sponsor, ahead of the last step --

    def sponsor_ahead(self, wait=120.0):
        """Start sponsor-sync (unless one is still running) and see where it resumes from. No saved state means a
        first sync, hours: stop the session now, before the cold side builds and proves, and let the sync run on."""
        if self.sync is None or self.sync.proc.poll() is not None:
            if self.sync is not None:
                self.sync.wait()
                self.sync = None
            if other_sponsor_syncs(self.dir):
                self.echo("Another sponsor-sync is running (the daily timer, or one started by hand): not starting a second one; "
                          "sponsor-submit waits for it.")
                self.link.event("sponsor", "syncing in another process on the hot machine")
                return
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
        """Before sponsor-submit: let the background sync finish, so the two never share the state file; and any
        sponsor-sync this helper did not start (the daily timer's)."""
        others = other_sponsor_syncs(self.dir, own=self.sync.proc.pid if self.sync is not None else None)
        if others:
            self.echo("Waiting for another sponsor-sync to finish (the daily timer, or one started by hand)...")
            self.link.event("step", "waiting for the sponsor's sync to finish")
            while other_sponsor_syncs(self.dir, own=self.sync.proc.pid if self.sync is not None else None):
                time.sleep(2)
            self.echo("The other sponsor-sync has finished.")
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
        def attempt():
            self.echo("Running hot-watch...")
            r = self.run([self.script("hot-watch"), os.path.join(folder, PUBLIC), os.path.join(folder, SNAPSHOT)])
            if r.wait() != 0 or not os.path.isfile(os.path.join(folder, SNAPSHOT)):
                raise Step("hot-watch failed: %s" % last_line(r.output()))
        self.retried("hot-watch", attempt)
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
        out = os.path.join(folder, FEED)

        def attempt():
            self.echo("Running hot-zswap-feed...")
            r = self.run([self.script("hot-zswap-feed"), "--list", listed, "--out", out])
            if r.wait() != 0 or not os.path.isfile(out):
                raise Step("hot-zswap-feed failed: %s" % last_line(r.output()))
        self.retried("hot-zswap-feed", attempt)
        data = of.slurp(out)
        of.check_content("zswapfeed", data)
        self.link.event("step", "sending the feed")
        self.link.send("zswapfeed", data)
        self.echo("Feed sent.")

    def contract(self, folder, address=None, changed_from=None):
        """Last before the cold side builds: any wrap or redeem (or bridge step) on chain makes a contract feed stale.
        address: the bridge contract's (from bridge-config.json); without it, the pinned wnight contract.
        changed_from (settle): the contract state the last submitted call was built on. sponsor-submit returns once it
        has submitted, not once the call is in a block: the feed is read again until the state differs, so the next
        call is built on the one before. Returns the state sent."""
        self.link.event("step", "hot-contract-feed: the %s contract's state" % ("bridge" if address else "wnight"))
        end = time.monotonic() + self.settle_wait
        out = os.path.join(folder, CONTRACT)

        def attempt():
            self.echo("Running hot-contract-feed...")
            r = self.run([self.script("hot-contract-feed")] + ([address] if address else []), cwd=folder)
            if r.wait() != 0 or not os.path.isfile(out):
                raise Step("hot-contract-feed failed: %s" % last_line(r.output()))
        while True:
            self.retried("hot-contract-feed", attempt)
            data = of.slurp(out)
            of.check_content("contractfeed", data)
            state = json.loads(data).get("contractState")
            if changed_from is None or state != changed_from:
                break
            if time.monotonic() > end:
                raise Step("the contract's state has not changed in %d s since the last call was submitted: it may not have "
                           "reached the chain. The round stops here; the next settle starts from the chain as it is" % self.settle_wait)
            self.link.event("step", "waiting for the last call to reach the contract")
            self.echo("The contract's state is still the one the last call was built on; looking again in %d s." % self.settle_poll)
            time.sleep(self.settle_poll)
        self.link.event("step", "sending the contract feed")
        self.link.send("contractfeed", data)
        self.echo("Contract feed sent.")
        return state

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

    def submit(self, folder, word="SEND", data=None):
        """data: tx.hex already received (settle); otherwise it is waited for here."""
        if data is None:
            self.echo("Waiting for the cold side to build and sign (it asks for %s there)..." % word)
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
        answered = self.answer_submit(r, PROMPT, word)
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
        mainnet = set()
        for which in ("from", "to"):
            try:
                addr = ad.classify(req[which])
                if addr.chain != "cardano":
                    raise ad.AddressError("not a Cardano address")
                if which == "from" and not addr.text.startswith("addr"):
                    raise ad.AddressError("the cold wallet pays from a Shelley address (addr...)")
                mainnet.add(addr.network == "mainnet")
            except ad.AddressError as e:
                self.link.event("refused", "the %s address: %s" % (which, e))
                raise Step("the cold side's %s address: %s" % (which, e))
        if len(mainnet) != 1:
            self.link.event("refused", "from and to are on different Cardano networks")
            raise Step("the cold side asked to pay between two Cardano networks")
        net = "mainnet" if mainnet.pop() else "preprod"
        if net == "mainnet" and os.environ.get("ALLOW_MAINNET") != "1":
            self.link.event("refused", "a mainnet transfer, and ALLOW_MAINNET=1 is not set on the hot side")
            raise Step("the cold side asks for a Cardano MAINNET transfer, which moves real funds: set ALLOW_MAINNET=1 here to go on")
        self.echo("Asked for: %s ADA from %s to %s, on Cardano %s" % (req["ada"], req["from"], req["to"], net))
        message = (["--message", req["message"]] if "message" in req
                   else ["--encrypted-message", req["encryptedMessage"]] if "encryptedMessage" in req else [])
        if "message" in req:
            self.echo("With the message (public): %s" % ol.printable(req["message"]))
        elif "encryptedMessage" in req:
            self.echo("With an encrypted message (CIP-83, %d characters; its text and passphrase stay on the cold side)" % len(req["encryptedMessage"]))
        unsigned = os.path.join(folder, UNSIGNED)
        self.link.event("step", "cardano-build: the sender's coins and the parameters, through Demeter")
        self.echo("Running cardano-build...")
        r = self.run([self.script("cardano-build"), "--from", req["from"], "--to", req["to"], "--ada", req["ada"]] + message + ["--out", unsigned])
        if r.wait() != 0 or not os.path.isfile(unsigned):
            raise Step("cardano-build failed: %s" % last_line(r.output()))
        data = of.read_for_sending("cunsigned", unsigned)
        self.link.event("step", "sending the unsigned transfer")
        self.link.send("cunsigned", data)
        self.echo("Unsigned transfer sent (%d bytes, SHA-256 %s...)." % (len(data), of.short_sha(data)))
        return self.signed_submit(folder, [self.script("cardano-submit"), unsigned, os.path.join(folder, WITNESS)], net=net)

    def signed_submit(self, folder, argv, what="signature", kind="cwitness", name=WITNESS, hot_share=False, data=None, net=None):
        """The cold side's signature (or signed payout) back; the submit script, its SUBMIT answered; the receipt.
        data: already received (settle). net: the Cardano network, when not the bridge's (the ada goal)."""
        if data is None:
            self.echo("Waiting for the cold side to sign (it asks for its word there)...")
            self.link.event("step", "waiting for the %s" % what)
            _, data = self.link.receive({kind})
        of.check_content(kind, data)
        of.write_whole(os.path.join(folder, name), data, False)
        self.echo("Received the %s: %d bytes, SHA-256 %s..." % (what, len(data), of.short_sha(data)))
        self.link.event("step", "%s: check the signatures, submit, wait for the chain" % os.path.basename(argv[0])[:-3])
        r = self.run(argv, cwd=folder, hot_share=hot_share)
        answered = self.answer_submit(r, CARDANO_PROMPT, "SIGN" if kind == "cwitness" else "PAY")
        rc = r.wait()
        m = CARDANO_SUBMITTED.search(r.output())
        if m:
            on_chain = "On chain:" in r.output()
            return {"result": "submitted", "tx": m.group(1), "chain": "cardano-%s" % (net or self.cardano_net),
                    **({} if on_chain else {"note": last_line(r.output())})}
        if answered and self.confirm_submit and "Cancelled" in r.output():
            return {"result": "cancelled", "reason": "not confirmed on the hot machine"}
        return {"result": "failed", "reason": last_line(r.output()) if rc else "no transaction id in the output"}

    # -- G6: the bridge --

    def bridge_config(self):
        try:
            with open(os.path.join(self.dir, BRIDGE_CONFIG)) as f:
                c = json.load(f)
            if c.get("kind") != "bridge-config" or not re.fullmatch(r"[0-9a-f]{64}", c["midnight"]["contractAddress"]):
                raise ValueError
            return c
        except (OSError, ValueError, KeyError, TypeError):
            raise Step("no usable %s in %s: the bridge folder starts with it (README section 16)" % (BRIDGE_CONFIG, self.dir))

    def lock(self, folder):
        """The lock the cold side asked for, with the seal it made (bridge-lock --sealed); then as ada."""
        self.link.event("step", "waiting for the lock asked for")
        _, data = self.link.receive({"lockreq"})
        of.check_content("lockreq", data)
        req = json.loads(data)
        try:
            frm, to = ad.classify(req["from"]), ad.classify(req["toShielded"])
            if frm.chain != "cardano" or (frm.network == "mainnet") != (self.cardano_net == "mainnet"):
                raise ad.AddressError("from: not a Cardano %s address" % self.cardano_net)
            if to.place != "midnight-%s" % self.midnight_net or to.kind != "shielded":
                raise ad.AddressError("mint to: not a Midnight %s shielded address" % self.midnight_net)
        except ad.AddressError as e:
            self.link.event("refused", str(e))
            raise Step("the cold side's lock: %s" % e)
        self.echo("Asked for: a lock of size %s from %s, to be minted to %s" % (req["size"], req["from"], req["toShielded"]))
        unsigned = os.path.join(folder, UNSIGNED)
        self.link.event("step", "bridge-lock: the sender's coins and the parameters, through Demeter")
        self.echo("Running bridge-lock...")
        r = self.run([self.script("bridge-lock"), "--from", req["from"], "--size", req["size"], "--to-shielded", req["toShielded"],
                      "--sealed", req["sealed"], "--config", BRIDGE_CONFIG, "--out", unsigned])
        if r.wait() != 0 or not os.path.isfile(unsigned):
            raise Step("bridge-lock failed: %s" % last_line(r.output()))
        data = of.read_for_sending("cunsigned", unsigned)
        self.link.event("step", "sending the unsigned lock")
        self.link.send("cunsigned", data)
        self.echo("Unsigned lock sent (%d bytes, SHA-256 %s...)." % (len(data), of.short_sha(data)))
        return self.signed_submit(folder, [self.script("cardano-submit"), unsigned, os.path.join(folder, WITNESS)])

    def send_made(self, folder, script, out, kind, what, hot_share=False):
        """A hot bridge script that writes one file for the cold side: run, checked, sent."""
        self.link.event("step", "%s: %s" % (script, what))
        path = os.path.join(folder, out)

        def attempt():
            self.echo("Running %s..." % script)
            r = self.run([self.script(script), "--config", BRIDGE_CONFIG, "--out", path], hot_share=hot_share)
            if r.wait() != 0 or not os.path.isfile(path):
                raise Step("%s failed: %s" % (script, last_line(r.output())))
        self.retried(script, attempt)  # bridge-scan, bridge-payout-prep: both only read
        data = of.read_for_sending(kind, path)
        self.link.send(kind, data)
        self.echo("%s sent (%d bytes)." % (out, len(data)))

    def bridge_goal(self, goal, folder):
        config = self.bridge_config()
        if goal == "lock":
            return self.lock(folder)
        if goal == "mint":
            self.send_made(folder, "bridge-scan", PENDING, "bpending", "the locks on Cardano not yet minted")
        elif goal == "burn":
            self.feed(folder)
        else:
            if not any(os.environ.get(n) for n in HOT_SHARE_SECRETS):
                raise Step("BRIDGE_HOT_MNEMONIC is not set on the hot machine (the payout input needs the fee wallet's address)")
            self.send_made(folder, "bridge-payout-prep", PAYIN, "bpayin", "the lock and fee coins and earlier payouts", hot_share=True)
        self.contract(folder, config["midnight"]["contractAddress"])
        if goal == "tranche-pay":
            return self.tranche_pay(folder, config)
        if goal == "payout":
            payout = os.path.join(folder, PAYOUT)
            return self.signed_submit(folder, [self.script("bridge-payout-submit"), payout, "--config", os.path.join(self.dir, BRIDGE_CONFIG)],
                                      "signed payout", "bpayout", PAYOUT, hot_share=True)
        return self.submit(folder, {"mint": "MINT", "burn": "BURN", "mark-paid": "MARK"}.get(goal, "SEND"))

    def tranche_pay(self, folder, config):
        """G8 tranche-pay: the cold side signs payouts held for later (bridge-tranche-pay, PAY once). Here they are
        checked (bridge-tranche-submit --check: both shares' signatures, each a held payout), then handed to
        bridge-tranche-submit, started in the background with its own log: it submits each when its window opens, with
        nobody typing, and outlives this session. The receipt says how many are held, not submitted."""
        self.echo("Waiting for the cold side to sign the tranche (it asks for PAY there)...")
        self.link.event("step", "waiting for the signed tranche")
        _, data = self.link.receive({"btranche"})
        of.check_content("btranche", data)
        path = os.path.join(folder, TRANCHE)
        of.write_whole(path, data, False)
        self.echo("Received the tranche: %d bytes, SHA-256 %s..." % (len(data), of.short_sha(data)))
        script, cfg = self.script("bridge-tranche-submit"), os.path.join(self.dir, BRIDGE_CONFIG)
        self.link.event("step", "bridge-tranche-submit --check: the signatures and the windows")
        r = self.run([script, path, "--config", cfg, "--check"], cwd=folder, hot_share=True)
        rc = r.wait()
        m = TRANCHE_CHECKED.search(r.output())
        if rc != 0 or not m:
            raise Step("the tranche does not check: %s" % last_line(r.output()))
        if self.confirm_submit and self.ask("Type SUBMIT to submit each payout when its window opens (anything else cancels): ").strip() != "SUBMIT":
            return {"result": "cancelled", "reason": "not confirmed on the hot machine"}
        # Filed before it starts: from now on every payout input reports these payouts, so a cold side that lost its
        # bridge-held.json still does not pay their burns a second time.
        os.makedirs(os.path.join(self.dir, HELD_DIR), mode=0o700, exist_ok=True)
        of.write_whole(os.path.join(self.dir, HELD_DIR, "%s.json" % os.path.basename(folder)), data, False)
        log = os.path.join(folder, TRANCHE_LOG)
        env = dict(self.env)
        env.update({n: os.environ[n] for n in HOT_SHARE_SECRETS if n in os.environ})
        with open(log, "ab") as f:
            # Its own session: it keeps running when this helper or its terminal stops.
            p = subprocess.Popen([self.node, script, path, "--config", cfg, "--yes"], cwd=folder, env=env, stdin=subprocess.DEVNULL,
                                 stdout=f, stderr=subprocess.STDOUT, start_new_session=True)
        self.echo("bridge-tranche-submit started (process %d): it submits each payout when its window opens. Its log: %s" % (p.pid, log))
        if not self.confirm_submit:
            self.echo("  (the cold side's PAY is the consent; --confirm-submit asks here)")
        return {"result": "held", "payouts": int(m.group(1)),
                "note": "the hot side submits each payout when its window opens (bridge-tranche-submit, log in its session folder)"}

    def settle(self, folder):
        """G7 settle: the cold side's round. First what it plans from (the scan, the payout input, the contract feed);
        then its counts, after which this side does only the acts it asks for, never more of a kind than it said: each
        with fresh files, and after a Midnight call, a contract feed only once that call has changed the state."""
        config = self.bridge_config()
        if not any(os.environ.get(n) for n in HOT_SHARE_SECRETS):
            raise Step("BRIDGE_HOT_MNEMONIC is not set on the hot machine (payouts are signed with it, and the payout input needs it)")
        address = config["midnight"]["contractAddress"]
        self.send_made(folder, "bridge-scan", PENDING, "bpending", "the locks on Cardano")
        self.send_made(folder, "bridge-payout-prep", PAYIN, "bpayin", "the lock and fee coins and earlier payouts", hot_share=True)
        state = self.contract(folder, address)
        self.echo("Waiting for the cold side's plan (bridge-plan runs there)...")
        self.link.event("step", "waiting for the round's plan")
        _, data = self.link.receive({"settleplan"})
        of.check_content("settleplan", data)
        plan = json.loads(data)
        allowed = {k: plan[k] for k in ("mint", "pay", "mark")}
        used = dict.fromkeys(allowed, 0)
        self.echo("The round, as the cold side planned it: %(mint)d mint(s), %(pay)d payout(s), up to %(mark)d mark(s)." % allowed)
        changed_from, n = None, 0
        while True:
            _, data = self.link.receive({"settlestep"})
            of.check_content("settlestep", data)
            act = json.loads(data)["act"]
            if act == "done":
                break
            if act == "skip" or used[act] >= allowed[act]:
                raise Step("the cold side asked for %s, which its plan does not leave room for" % act)
            used[act] += 1
            n += 1
            step = os.path.join(folder, "%02d-%s" % (n, act))
            os.makedirs(step, mode=0o700)
            self.echo("Act %d: %s (%d of %d)" % (n, act, used[act], allowed[act]))
            if act != "mint":
                self.send_made(step, "bridge-payout-prep", PAYIN, "bpayin", "the coins and payouts now", hot_share=True)
            state = self.contract(step, address, changed_from)
            word = {"mint": "MINT", "pay": "PAY", "mark": "MARK"}[act]
            self.clock()
            self.echo("Waiting for the cold side (it asks for %s there)..." % word)
            self.link.event("step", "waiting for the cold side's %s" % act)
            kind, data = self.link.receive({"bpayout" if act == "pay" else "tx", "settlestep"})
            if kind == "settlestep":
                of.check_content("settlestep", data)
                if json.loads(data)["act"] != "skip":
                    raise Step("the cold side sent a step where its file was due")
                self.echo("The cold side had nothing to send for this act: skipped.")
                continue
            if act == "pay":
                receipt = self.signed_submit(step, [self.script("bridge-payout-submit"), os.path.join(step, PAYOUT), "--config",
                                                    os.path.join(self.dir, BRIDGE_CONFIG)], "signed payout", "bpayout", PAYOUT,
                                             hot_share=True, data=data)
            else:
                receipt = self.submit(step, word, data=data)
                if receipt.get("result") == "submitted":
                    changed_from = state  # the next feed must show this call
            self.echo("Result: %s" % json.dumps(receipt))
            self.link.send("receipt", json.dumps(receipt).encode())
        self.echo("Round done: %(mint)d mint(s), %(pay)d payout(s), %(mark)d mark(s) asked for." % used)

    def session(self, goal):
        asked = goal.endswith(ASK)
        goal = goal[:-len(ASK)] if asked else goal
        folder = self.session_folder()
        sid = self.link.sid  # the link forgets it once the session ends
        self.echo("Session %s: %s%s  (files in %s)" % (sid, goal, ", the cold side asks for the recipient" if asked else "", folder))
        try:
            self.clock()
            if goal in BRIDGE_GOALS and not self.bridge:
                raise Step("the bridge goals need optical_hot.py --bridge, run in the hot bridge folder")
            if goal in ("ada", "lock"):
                receipt = self.ada(folder) if goal == "ada" else self.bridge_goal(goal, folder)
                self.echo("Result: %s" % json.dumps(receipt))
                self.link.send("receipt", json.dumps(receipt).encode())
                self.link.end()
                self.echo("Session %s done." % sid)
                return
            if goal in SPONSORED and not any(os.environ.get(n) for n in SPONSOR_SECRETS):
                raise Step("SPONSOR_MNEMONIC is not set on the hot machine")
            if goal in SPONSORED:
                ok, info = check_proof_server()
                if not ok:
                    raise Step("the proof server is not reachable on the hot machine (%s); sponsor-submit needs it for the DUST "
                               "fee. Start it (or set PROOF_SERVER_URL) and start the goal again: nothing was built or "
                               "signed" % info)
                self.echo("Proof server: reachable (version %s)." % info)
                self.sponsor_ahead()
            if goal == "settle":
                self.settle(folder)
                self.link.end()
                self.echo("Session %s done." % sid)
                return
            if goal in BRIDGE_GOALS:
                receipt = self.bridge_goal(goal, folder)
                self.echo("Result: %s" % json.dumps(receipt))
                self.link.send("receipt", json.dumps(receipt).encode())
                self.link.end()
                self.echo("Session %s done." % sid)
                return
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
        finally:
            self.echo("")
            self.echo(divider())
            self.echo("")


def divider(columns=None):
    """The line between two sessions in the hot side's log: asterisks from the left margin to the middle."""
    if columns is None:
        columns = shutil.get_terminal_size((80, 24)).columns
    return "*" * max(20, columns // 2)


def clock_text(now=None):
    """This machine's time for the cold side: UTC to the millisecond, and local with its zone, e.g.
    2026-12-07T14:31:05.123Z local 2026-12-07 06:31:05 PST."""
    now = time.time() if now is None else now
    return "%s.%03dZ local %s" % (time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)), int(now * 1000) % 1000,
                                  time.strftime("%Y-%m-%d %H:%M:%S %Z", time.localtime(now)))


def check_proof_server(timeout=5.0):
    """(True, version) if the proof server answers GET /version, else (False, why). As sponsor-submit's own check
    (packages/hot/src/proofcheck.ts), but at the start of a session, before the cold side builds and proves: the sponsor
    proves its DUST spend there only at the very end. The URL is never printed (it can name a LAN host)."""
    import urllib.error
    import urllib.request
    base = (os.environ.get("PROOF_SERVER_URL") or "").strip() or "http://127.0.0.1:6300"
    try:
        with urllib.request.urlopen(base.rstrip("/") + "/version", timeout=timeout) as r:
            version = r.read(64).decode("ascii", "replace").strip()
        return True, version if re.fullmatch(r"[\w.+-]{1,40}", version) else "(unknown version)"
    except urllib.error.HTTPError as e:
        return False, "it answered HTTP %d" % e.code
    except (OSError, ValueError) as e:
        return False, "no answer within %d s" % timeout if "timed out" in str(e) else "could not connect"


def other_sponsor_syncs(folder, own=None):
    """Pids of sponsor-sync processes this helper did not start (the daily timer's, or one started by hand) running in
    `folder`, where the sponsor's saved state is. Two writers of that state would clobber it, so the session waits for
    them instead of starting its own."""
    found = []
    folder = os.path.realpath(folder)
    for d in os.listdir("/proc"):
        if not d.isdigit() or int(d) == own:
            continue
        try:
            with open("/proc/%s/cmdline" % d, "rb") as f:
                args = f.read().split(b"\0")
            if os.path.realpath(os.readlink("/proc/%s/cwd" % d)) != folder:
                continue
        except OSError:
            continue
        if any(a.endswith(b"/sponsor-sync.js") or a == b"sponsor-sync.js" for a in args):
            found.append(int(d))
    return found


def last_line(text):
    """Why a script stopped (optical_link.reason): its error message, not Node's version line."""
    return ol.reason(text)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Hot side of the optical link: answers the cold machine's sessions.")
    ap.add_argument("--port", help="the USB serial adapter (default: the only one plugged in)")
    ap.add_argument("--baud", type=int, default=38400, help="the same on both sides (default 38400, the speed every run over light used)")
    ap.add_argument("--dir", default=".", help="the hot working folder (the sponsor's saved state is here)")
    ap.add_argument("--confirm-submit", action="store_true", help="ask here before submitting (default: the cold side's SEND is the consent)")
    ap.add_argument("--node", default="node", help="path to Node 22")
    ap.add_argument("--dist", default=None, help="folder with the built scripts (default: dist/ of this repository)")
    ap.add_argument("--recipient", help="an address to propose when the cold side asks (--to-from-hot); asked here otherwise")
    ap.add_argument("--bridge", action="store_true", help="also answer the bridge goals: run in the hot bridge folder (--dir), on the networks its config names")
    a = ap.parse_args(argv)
    if a.baud not in ol.BAUDS:
        raise SystemExit("--baud must be one of %s." % ", ".join(map(str, sorted(ol.BAUDS))))
    if not os.path.isdir(a.dir):
        raise SystemExit("No folder %s." % a.dir)
    if a.bridge and not os.path.isfile(os.path.join(a.dir, BRIDGE_CONFIG)):
        raise SystemExit("--bridge: %s is not in %s. Run it in the bridge's own folder (README section 16)." % (BRIDGE_CONFIG, a.dir))
    if a.bridge:
        try:
            cnet, mnet = bridge_networks(os.path.join(a.dir, BRIDGE_CONFIG))
        except Step as e:
            raise SystemExit("--bridge: %s" % e)
        if os.environ.get("MIDNIGHT_NETWORK") != mnet:
            raise SystemExit("--bridge: this bridge is on Cardano %s <-> Midnight %s; set MIDNIGHT_NETWORK=%s." % (cnet, mnet, mnet))
    a.port = ol.choose_port(a.port)
    fd = ol.open_port(a.port, a.baud, True)
    link = ol.Link(fd, a.baud, "hot", goals=GOALS, log=lambda t: print("  link: " + t))
    if a.recipient:
        try:
            ad.classify(a.recipient)
        except ad.AddressError as e:
            raise SystemExit("--recipient: %s" % e)
    hot = Hot(link, a.dir, a.node, a.dist, a.confirm_submit, recipient=a.recipient, bridge=a.bridge)
    print("Hot side on %s at %d baud, network %s, goals: %s. SUBMIT: %s. Waiting for the cold machine (Ctrl-C stops)."
          % (a.port, a.baud, hot.network, ", ".join(sorted(BASE_GOALS if a.bridge else BASE_GOALS - BRIDGE_GOALS)), "asked here" if a.confirm_submit else "answered by the cold side's own word (SEND, SIGN, MINT, BURN, PAY or MARK)"))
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
