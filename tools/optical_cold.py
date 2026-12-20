#!/usr/bin/env python3
"""Optical link, cold side of the goals (OPTICAL-DESIGN.md section 6, phase L4). Starts a session with the hot machine
and runs the cold scripts with fixed arguments; it never touches a key and never answers a script's question.

    python3 tools/optical_cold.py status   [--port <p>] [--baud 38400] [--public cold-public.json]
        the hot side reads the wallet's coins (hot-watch); the balances are shown here
    read -rs COLD_MNEMONIC; export COLD_MNEMONIC                 (for transfer; the cold script reads it, this never does)
    python3 tools/optical_cold.py transfer [--port <p>] <recipient> <amount in STAR> [--token <64 hex>] [--baud 38400]
        snapshot from the hot side, then cold-transfer here: it shows its summary and asks for SEND on this terminal;
        only then is tx.hex sent; the hot side submits it and sends back a receipt
    python3 tools/optical_cold.py shielded [--port <p>] <recipient mn_shield-addr_...> <amount> --token <64 hex> [--baud 38400]
        the zswap feed from the hot side (its cold-shielded-txs.txt), then cold-shielded-transfer here (SEND, then it
        proves for minutes, from prover-keys/ in this folder); then as transfer
    python3 tools/optical_cold.py wrap   [--port <p>] <amount in STAR>
        snapshot and the wnight contract feed from the hot side, then cold-deposit here (SEND; proves about 3 min)
    python3 tools/optical_cold.py redeem [--port <p>] <amount> [--to <mn_addr_...>]
        the zswap feed and the contract feed, then cold-redeem here (SEND; proves about 10 min); NIGHT goes to this
        wallet's own unshielded address unless --to
    wrap and redeem use prover-keys/ and wnight/ in this folder, as when run by hand
    read -rs COLD_CARDANO_MNEMONIC; export COLD_CARDANO_MNEMONIC (the Cardano wallet's phrase; cardano-sign reads it)
    python3 tools/optical_cold.py ada    [--port <p>] <recipient or name> <amount in ADA> [--message <text>] [--network mainnet]
        Cardano preprod, or mainnet with --network mainnet and ALLOW_MAINNET=1 in this terminal (G6); the recipient an
        addr_test1.../addr1... or a Byron-era wallet address (Ddz.../Ae2...) of that network. This wallet's Cardano address (cold-cardano.json, saved on SHARE the first time) and the
        payment go to the hot side, which builds the transfer (cardano-build); cardano-sign here refuses anything but
        that payment, shows it and asks for SIGN; only the signature goes back; the hot side submits (cardano-submit).
        --message: the transaction's CIP-20 message, which wallets show (public and permanent; at most 1024 bytes);
        cardano-sign refuses a transfer without exactly that message, and one with any metadata when none was given.
        --encrypt (with --message): encrypted here for CIP-83 (cardano-message) under a passphrase you type (or
        MESSAGE_PASSPHRASE); only the ciphertext goes to the hot side; the recipient needs the passphrase to read it

The bridge (G6), run in the cold bridge folder (bridge-config.json, prover-keys/, bridge/), on the networks its config names
(Cardano preprod <-> Midnight preview for a test bridge; mainnet needs ALLOW_MAINNET=1);
the hot side runs optical_hot.py --bridge in its bridge folder. Each script gets only its own phrase:
    python3 tools/optical_cold.py lock <size> [--to <mn_shield-addr... or name>]   (COLD_CARDANO_MNEMONIC;
        COLD_MNEMONIC too without --to) the bridged unit (a token, or ADA) from the Cardano wallet to the 2-of-2 lock address; the destination is
        sealed here (bridge-seal) and cardano-sign refuses a lock that is not that size, that address and that seal (SIGN)
    read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC   (the operator; checked against bridge-config.json)
    python3 tools/optical_cold.py mint        the first lock not yet minted (bridge-mint: MINT); the sponsor submits
    python3 tools/optical_cold.py burn <size> <addr1.../addr_test1..., a Byron Ddz.../Ae2..., or name>   (COLD_MNEMONIC) bridge-burn (BURN)
    python3 tools/optical_cold.py payout      the first burn not yet paid (bridge-payout: PAY); the hot share signs too
    python3 tools/optical_cold.py mark-paid   (bridge-mark-paid: MARK); the sponsor submits
    python3 tools/optical_cold.py settle [--max-payouts n]   (G7) the operator's round: bridge-plan lists the locks to
        mint, the burns to pay and those to mark and checks the books (stops if they differ); then every mint and
        payout in random order, then the marks, each its own act with its own word (MINT, PAY, MARK) and a fresh feed
    python3 tools/optical_cold.py tranche-pay [--count n] [--first 30] [--last 2880] [--gap 20] [--valid-min 360]
        (G8) payouts held for later: bridge-tranche-pay gives up to n burns (all, up to 20) a window each, opening at
        a random time from --first to --last minutes ahead, at least --gap apart; one summary, PAY once; recorded in
        bridge-held.json here (not paid again while held); the hot side submits each when its window opens
    common options: --node node, --dist <folder with the built scripts>, --book address-book.enc,
        --secrets <file>: the phrases from a file of NAME=value lines (COLD_MNEMONIC, COLD_PASSPHRASE, COLD_CARDANO_MNEMONIC,
        COLD_CARDANO_PASSPHRASE, BRIDGE_OPERATOR_MNEMONIC), read here and never exported: each script gets only its
        own. Keep it outside the bundle folder, mode 600 (for example ~/cold.env, made at each boot in RAM)

The address book (G5), sealed with this wallet's key by cold-address-book (COLD_MNEMONIC set; kept on the stick):
    python3 tools/optical_cold.py address-add <name> <address> --network preprod
    read -rs RECIPIENT_MNEMONIC; export RECIPIENT_MNEMONIC       (another wallet's phrase; the script reads it)
    python3 tools/optical_cold.py address-add <name> [--network preprod]  that phrase's Midnight addresses, on preview,
                                                                          preprod and mainnet (or only --network), and
                                                                          its Cardano address on preprod and mainnet
                                                                          (none with RECIPIENT_PASSPHRASE: type it then)
    python3 tools/optical_cold.py address-list [--network preprod]        (default: every network)
    python3 tools/optical_cold.py address-remove <name> [--network preprod]   (default: the name and all its addresses)
--network is required to add a typed address: nothing is assumed, and it must agree with the address. A recipient can then be a
name (transfer savings 5000000). With --to-from-hot instead of a recipient, the hot machine proposes one: a known
address shows its name; a new one is shown whole, to compare with the recipient's own wallet (not the hot screen),
then named, used once, or refused.

Before the hot side is contacted, with COLD_MNEMONIC set, a wallet panel shows the network and this wallet's
addresses (cold-export-public and cold-shielded-transfer --address work them out; this helper never reads the phrase).
With no cold-public.json yet, it is saved only after you type SHARE; an existing one must be this phrase's, or the goal
stops before anything is sent. The hot machine's clock is compared with this one's: a difference above 2 s is shown
with a `sudo date` command to type if you agree (it is never set from here: the hot machine could lie).

Run it in the cold working folder (where cold-public.json is, or is to be made). Every session gets a folder of its own,
optical-sessions/<time>-<session>/, for what arrives and what the script writes. The recipient and the amount stay on
this machine: the hot side learns only the goal, and the transaction once you have typed SEND. (ada is the exception:
the hot side builds that transfer, so it is told the payment, and the cold side checks it got exactly that.)
"""
import argparse
import calendar
import getpass
import json
import os
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import addresses as ad  # noqa: E402
import optical_file as of  # noqa: E402
import optical_link as ol  # noqa: E402

REPO = os.path.dirname(HERE)
NIGHT = "0" * 64
SNAPSHOT, TX, RECEIPT, FEED, CONTRACT = "cold-unshielded.snapshot.json", "tx.hex", "receipt.json", "cold-zswap.feed.json", "cold-contract.feed.json"
COLD_SECRETS = ("COLD_MNEMONIC", "COLD_SEED")  # only whether one is set is looked at, never the value
RECIPIENT_SECRETS = ("RECIPIENT_MNEMONIC", "RECIPIENT_SEED")  # address-add: another wallet's phrase, read by the script
COLD_NAMES = COLD_SECRETS + ("COLD_PASSPHRASE",)  # removed from the environment cold-address-book derive gets
RECIPIENT_NAMES = RECIPIENT_SECRETS + ("RECIPIENT_PASSPHRASE",)  # removed from the environment every other script gets
CARDANO_SECRETS = ("COLD_CARDANO_MNEMONIC",)  # the cold Cardano wallet (G6): only cardano-sign gets it
CARDANO_NAMES = CARDANO_SECRETS + ("COLD_CARDANO_PASSPHRASE",)  # with its "25th word", if it has one (G9)
OPERATOR_SECRETS = ("BRIDGE_OPERATOR_MNEMONIC",)  # the bridge operator (G6): only its scripts get it
MESSAGE_SECRETS = ("MESSAGE_PASSPHRASE",)  # the ada goal's --encrypt: only cardano-message gets it, never the hot side
HOT_SHARE_SECRETS = ("BRIDGE_HOT_MNEMONIC",)  # the hot share: never on this machine, never passed on if it is
# G9 --secrets <file>: the names such a file may hold. Read here, kept in FILE_SECRETS (never in os.environ, so a program
# started by hand in this terminal never sees them), and given to a script only in the environment of its own run.
SECRETS_FILE_NAMES = COLD_NAMES + CARDANO_NAMES + OPERATOR_SECRETS + MESSAGE_SECRETS
FILE_SECRETS = {}
SECRET_LINE = re.compile(r"^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$")
BRIDGE_CONFIG, OPERATOR_PUBLIC = "bridge-config.json", "bridge-operator.json"  # in the cold bridge folder
SEALED = re.compile(r"^SEALED ((?:[0-9a-f]{2}){128})$", re.M)
PENDING, PAYIN, PAYOUT = "bridge-pending.json", "bridge-payout-input.json", "bridge-payout.json"
PLAN = "bridge-settle-plan.json"  # bridge-plan's, in the settle session folder; never sent
TRANCHE = "bridge-tranche.json"  # G8 bridge-tranche-pay's, in the session folder; sent to the hot side
NOT_PENDING = 3  # bridge-mint --lock and bridge-payout --burn: the item asked for is not waiting any more
BOOKS_OFF = 4    # bridge-plan: the books do not balance
CARDANO_PUBLIC = "cold-cardano.json"  # its address, kept beside cold-public.json and checked against the phrase
CARDANO_PLACE = "cardano-preprod"  # the default Cardano network (ada, and a bridge whose config says preprod)
# A bridge's networks (bridge-config.json): Cardano network -> the Midnight networks it may be bridged to. Mainnet only
# with ALLOW_MAINNET=1 in this terminal (the scripts check it again).
BRIDGE_PAIRS = {"preprod": ("preview", "preprod"), "mainnet": ("mainnet",)}
LOCK_DEPTH = 10  # blocks before a lock is minted (bridge-scan's --confirmations, as the hot helper runs it)
BLOCK_SECONDS = 20  # Cardano's average time between blocks, preprod and mainnet alike
ADA_AMOUNT = re.compile(r"^\d{1,12}(\.\d{1,6})?$")
ENCRYPTED = re.compile(r"^(U2FsdGVkX1[A-Za-z0-9+/]+={0,2})$", re.M)  # cardano-message --encrypt's ciphertext line
CARDANO_ADDRESS = re.compile(r"^Cardano address: (addr(?:_test)?1[02-9ac-hj-np-z]+)$", re.M)
UNSIGNED, WITNESS = "cardano-unsigned.json", "cardano-witness.json"
BOOK = "address-book.enc"
PHRASE_NETWORKS = ("preview", "preprod", "mainnet")  # address-add from a phrase without --network: all of these
CARDANO_PHRASE_NETWORKS = ("preprod", "mainnet")  # ... and its Cardano address on these (G6 and the bridge use preprod, never Cardano preview)
ASK = "-to-from-hot"  # a goal name ending in this asks the hot side for the recipient (G5)
NEW_ADDRESS = ("Compare ALL of it with the recipient's own wallet, or with the person who gave it to you, not with the hot "
               "machine's screen: a hot machine that lies shows the same wrong address there. The first and last few "
               "characters are not enough: they are what an attacker matches.")
CLOCK = re.compile(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{3})Z local ([0-9A-Za-z :+\-]{1,40})")
SHIELDED = re.compile(r"Shielded address:\s+(mn_shield-addr(?:_[a-z]+)?1[02-9ac-hj-np-z]+)")
PUBLIC_GOALS = {"status", "transfer", "wrap"}  # the goals that send cold-public.json


class Stop(Exception):
    """The session cannot go on; the message says why."""


def operator_identity(pub):
    """What makes a bridge-operator file one bridge's: its number (absent before there were several: 0) and its keys."""
    return (pub.get("bridgeIndex", 0), pub.get("operatorCommitmentHex"), pub.get("encryptionPublicKeyHex"), pub.get("coldShareKeyHashHex"))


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
    def __init__(self, link, public="cold-public.json", node="node", dist=None, stdin=None, say=print, book=BOOK):
        self.link, self.public, self.node, self.book_path = link, public, node, book
        self.dist = dist or os.path.join(REPO, "dist")
        self.stdin, self.say = stdin, say  # stdin: None = this terminal (tests pass their own)
        self.folder = None  # the session folder, once one is open
        self.clocks = 0     # clock events seen
        self.holding = None  # while a cold script has the terminal, events wait here
        self.wallet = None  # the panel's addresses, once worked out
        self.book = None    # the address book, once opened
        self.hot_failed = None  # the hot side's last "failed" event: why it stopped, for the STOPPED line
        self.recipient_name = None  # the recipient's name in the book, if it has one: shown by the scripts (--name)
        self.cardano_net, self.midnight_net = "preprod", "preview"  # set from bridge-config.json by bridge(); ada is preprod
        self.said_no_book = False  # said once per goal: payouts show no names without the book

    def on_event(self, code, text):
        """A hot event (the link's reader thread). Shown at once, unless a cold script has the terminal: then it waits,
        so nothing is printed into its summary or its question."""
        lines = clock_advice(text) if code == "clock" else ["  hot %s: %s" % (code, text)]
        if code == "clock":
            self.clocks += 1
        if code == "failed":
            self.hot_failed = text
        if self.holding is not None:
            self.holding.extend(lines)
        else:
            for line in lines:
                self.say(line)

    def stopped(self, e):
        """What the STOPPED line says. An ABORT carries only a word (hot-failed); the hot side's event just before it
        says why, and that has scrolled by, so it is repeated here."""
        if isinstance(e, ol.Aborted) and "hot-failed" in str(e) and self.hot_failed:
            return "the hot side stopped: %s" % self.hot_failed
        return str(e)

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
        return any(is_set(n) for n in COLD_SECRETS)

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
            jobs = [subprocess.Popen([self.node] + argv, cwd=tmp, env=self.cold_env(), stdin=subprocess.DEVNULL,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) for argv in ([export], [shielded, "--address"])]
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
        self.say("Wallet (from %s), network %s:" % (source("COLD_MNEMONIC", "COLD_SEED"), pub["network"]))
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
            raise Stop("%s is for %s on %s, but the phrase given is %s on %s. A mistyped phrase or the wrong folder? "
                       "Move the file aside if you mean to switch wallets. Nothing was sent."
                       % (self.public, have["address"], have["network"], pub["address"], pub["network"]))
        self.say("%s matches this phrase." % self.public)

    # -- the address book (G5): cold-address-book seals it with this wallet's key; this helper only sees addresses --

    def book_script(self, args, stdin=None, env=None):
        p = subprocess.run([self.node, self.script("cold-address-book")] + args, input=stdin, env=env or self.cold_env(),
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300)
        return p.returncode, p.stdout.decode(errors="replace"), p.stderr.decode(errors="replace")

    def cold_env(self):
        """The environment of the Midnight cold scripts: this wallet's phrase only (not another wallet's, the Cardano
        wallet's or the operator's)."""
        return only_env(COLD_NAMES)

    def cardano_env(self):
        """cardano-sign's environment: the Cardano phrase only (and its passphrase, if set)."""
        return only_env(CARDANO_NAMES)

    def operator_env(self):
        """The operator's scripts' environment: the operator's phrase only."""
        return only_env(OPERATOR_SECRETS)

    def payout_env(self):
        """A payout script's environment: the operator's, plus the address book's names for the bridge's Cardano network
        (BOOK_NAMES, address -> name), so the destination it opens from the burn is shown with its name. Display only:
        without the book here, or without COLD_MNEMONIC to open it, the payout shows the address alone, as before."""
        env = self.operator_env()
        names = self.cardano_names()
        if names:
            env["BOOK_NAMES"] = json.dumps(names)
        return env

    def cardano_names(self):
        if not os.path.exists(self.book_path):
            if not self.said_no_book:
                self.say("(No address book at %s: payouts show the address alone. Give --book to see names.)" % self.book_path)
                self.said_no_book = True
            return {}
        if not self.have_secret():
            return {}
        try:
            book = self.read_book()
        except Stop as e:
            self.say("(The address book did not open, so payouts show the address alone: %s)" % e)
            return {}
        place = "cardano-%s" % self.cardano_net
        return {item["address"]: name for name, places in sorted(book["entries"].items())
                for item in [places.get(place, {}).get("address")] if item}

    def read_book(self):
        """The book, opened with this wallet's key (an empty one if there is no file yet)."""
        if self.book is not None:
            return self.book
        if not os.path.exists(self.book_path):
            self.book = {"version": 1, "entries": {}}
            return self.book
        rc, out, err = self.book_script(["read", "--book", self.book_path], env=self.cold_env())
        line = next((x for x in out.split("\n") if x.startswith("BOOK ")), None)
        if rc != 0 or line is None:
            raise Stop("%s: %s" % (self.book_path, last_line(err or out)))
        self.book = json.loads(line[5:])
        return self.book

    def named_book(self):
        """The book, when a name is looked up in it: a missing file stops here, naming the path. As an empty book it
        would only say the name is not in it, and a mistyped --book (address vs adress) looked like a missing name."""
        if not os.path.exists(self.book_path):
            raise Stop("no address book at %s: check --book (without it, %s in this folder; address-add makes the first one)"
                       % (self.book_path, BOOK))
        return self.read_book()

    def write_book(self, book):
        rc, out, err = self.book_script(["write", "--book", self.book_path], stdin=json.dumps(book).encode(), env=self.cold_env())
        if rc != 0:
            raise Stop("the address book was not saved: %s" % last_line(err or out))
        self.book = book
        self.say(last_line(out))

    def network(self):
        if self.wallet:
            return self.wallet["network"]
        return self.read_public()[1]["network"]

    def named(self):
        """--name for a cold script: the recipient's name in the book, display only (the address is what it checks)."""
        return ["--name", self.recipient_name] if self.recipient_name else []

    def recipient(self, given, kind, network=None):
        """A recipient typed on this terminal: an address, or a name in the book. Its form, checksum, kind and network are
        checked here; the cold script decodes it again and shows it in its summary before SEND."""
        self.recipient_name = None
        place = "midnight-%s" % (network or self.network())
        if ad.NAME.match(given) and not given.startswith(("mn_", "addr")):
            book = self.named_book()
            found = book_lookup(book, given, place, kind)
            if not found:
                raise Stop("no %r with a %s address for %s in the address book %s (address-list shows what is in it)"
                           % (given, kind, place, self.book_path))
            self.say("Recipient: %s, from the address book: %s" % (given, found))
            self.recipient_name = given
            return found
        addr = self.check_address(given, kind, place)
        name = book_find(self.read_book(), place, kind, addr.text) if os.path.exists(self.book_path) else None
        self.recipient_name = name
        self.say("Recipient: %s (%s)" % (addr.text, "in the address book as %s" % name if name else "not in the address book"))
        return addr.text

    def check_address(self, text, kind, place):
        try:
            addr = ad.classify(text)
        except ad.AddressError as e:
            raise Stop("the recipient: %s" % e)
        if addr.place != place or addr.kind != kind:
            raise Stop("the recipient is a %s %s address; this needs a %s one for %s" % (addr.place, addr.kind, kind, place))
        return addr

    def from_hot(self, kind):
        """The recipient the hot side proposes (G5). Known: its name is shown. New: compared by the person, then kept
        under a name, used once, or refused."""
        place = "midnight-%s" % self.network()
        self.say("Waiting for the recipient from the hot machine (it may be asking for it there)...")
        _, data = self.link.receive({"recipient"})
        of.check_content("recipient", data)
        offered = json.loads(data)
        try:
            addr = ad.classify(offered["address"])
        except ad.AddressError as e:
            self.link.abort("bad-recipient")
            raise Stop("the hot machine's recipient: %s" % e)
        if offered["kind"] != kind or addr.place != place or addr.kind != kind:
            self.link.abort("bad-recipient")
            raise Stop("the hot machine sent a %s %s address; this needs a %s one for %s" % (addr.place, addr.kind, kind, place))
        book = self.read_book()
        name = book_find(book, place, kind, addr.text)
        self.recipient_name = name
        if name:
            self.say("Recipient from the hot machine: %s, in the address book: %s" % (name, addr.text))
            return addr.text
        self.say("NEW ADDRESS, proposed by the hot machine (not in the address book):")
        self.say("  %s" % addr.text)
        self.say("  in groups: %s" % ad.groups(addr.text))
        self.say(NEW_ADDRESS)
        while True:
            self.say("What now? Type one of:")
            self.say("  a name (for example savings)  to save it in the address book under that name and use it")
            self.say("  the word once                 to use it for this transfer only, without saving it")
            self.say("  nothing (just Enter)          to stop here; nothing is signed")
            word = self.ask("Name, once, or Enter: ")
            if word == "once":
                return addr.text
            if not word:
                self.link.abort("cancelled")
                raise Stop("recipient not accepted; nothing was signed")
            if not ad.NAME.match(word):
                self.say("A name is up to 32 of a-z 0-9 . _ - (starting with a letter or digit).")
                continue
            try:
                new = book_add(book, word, place, kind, addr.text, "hot")
            except Stop as e:
                self.say(str(e))
                continue
            self.write_book(new)
            self.recipient_name = word
            return addr.text

    # -- the address book's own commands (no session) --

    def address_add(self, name, address, network):
        self.need_secret()
        if not ad.NAME.match(name) or name == "once":
            raise Stop("a name is up to 32 of a-z 0-9 . _ - (starting with a letter or digit), and not 'once'")
        if network is not None and network not in ad.NETWORKS:
            raise Stop("--network must be one of %s" % ", ".join(ad.NETWORKS))
        if address:
            if network is None:
                raise Stop("--network is required with an address: nothing is assumed, and it must agree with the address")
            try:
                addr = ad.for_network(ad.classify(address), network)
            except ad.AddressError as e:
                raise Stop(str(e))
            items, source = [(addr.place, addr.kind, addr.text)], "typed"
        else:
            if not any(os.environ.get(n) for n in RECIPIENT_SECRETS):
                raise Stop("give the address, or set RECIPIENT_MNEMONIC to the recipient's phrase for all its addresses: "
                           "read -rs RECIPIENT_MNEMONIC; export RECIPIENT_MNEMONIC")
            items, skipped = self.derive([network] if network else list(PHRASE_NETWORKS))
            source = "phrase"
        book = self.read_book()
        new = book
        for place, kind, text in items:
            new = book_add(new, name, place, kind, text, source)
        if new == book:
            self.say("Already in the address book as %s; nothing to change." % name)
            return
        self.say("Add to the address book as %s:" % name)
        for place, kind, text in items:
            self.say("  %s %s: %s" % (place, kind, text))
        if source == "typed":
            self.say("  in groups: %s" % ad.groups(items[0][2]))
            self.say(NEW_ADDRESS.replace("hot machine's screen: a hot machine that lies shows the same wrong address there",
                                         "screen you copied it from: what was copied can have been changed"))
        else:
            self.say("(From the phrase in RECIPIENT_MNEMONIC, for %s. The Cardano address is the wallet's first one, "
                     "account 0 address 0, as Lace and Eternl show it: compare it with the recipient's wallet.)"
                     % (network or "every network (%s)" % ", ".join(PHRASE_NETWORKS)))
            if skipped:
                self.say("No Cardano address from this phrase: %s. Add it typed if they need one: "
                         "address-add %s addr_test1... --network preprod" % (skipped, name))
        if self.ask("Type ADD to keep it (anything else stops): ") != "ADD":
            raise Stop("nothing added")
        self.write_book(new)

    def derive(self, networks):
        """Every Midnight address of the phrase in RECIPIENT_MNEMONIC on each of `networks`, and its Cardano address on
        preprod and mainnet (read by the script, never here). Returns the items and, when the script gave no Cardano
        address (a passphrase, or a seed and not a phrase), why."""
        env = only_env(RECIPIENT_NAMES)  # the recipient's phrase only: not this wallet's, the Cardano one or the operator's
        env.pop("MIDNIGHT_NETWORK", None)  # derive works for every network at once; it contacts none
        rc, out, err = self.book_script(["derive", "--networks", ",".join(networks)], env=env)
        line = next((x for x in out.split("\n") if x.startswith("DERIVED ")), None)
        if rc != 0 or line is None:
            raise Stop("cold-address-book derive: %s" % last_line(err or out))
        got = json.loads(line[8:])
        items = []
        for network in networks:
            for kind in ("unshielded", "shielded", "dust"):
                addr = ad.classify(str(got.get(network, {}).get(kind, "")))
                if addr.kind != kind or addr.network != network:
                    raise Stop("cold-address-book derive gave a %s %s address for %s %s" % (addr.place, addr.kind, network, kind))
                items.append((addr.place, kind, addr.text))
            if network in CARDANO_PHRASE_NETWORKS and not got.get("cardanoSkipped"):
                try:
                    addr = ad.for_network(ad.classify(str(got.get(network, {}).get("cardano", ""))), network)
                except ad.AddressError as e:
                    raise Stop("cold-address-book derive gave no Cardano %s address: %s" % (network, e))
                items.append((addr.place, addr.kind, addr.text))
        skipped = got.get("cardanoSkipped") if any(n in CARDANO_PHRASE_NETWORKS for n in networks) else None
        return items, (str(skipped)[:200] if skipped else None)

    def address_list(self, network=None):
        self.need_secret()
        book = self.named_book()
        names = sorted(book["entries"])
        self.say("Address book %s: %d name(s)%s" % (self.book_path, len(names), ", network %s" % network if network else ""))
        for name in names:
            rows = [(place, kind, item) for place, kinds in sorted(book["entries"][name].items())
                    if not network or place.endswith("-" + network) for kind, item in sorted(kinds.items())]
            if rows:
                self.say("  %s" % name)
            for place, kind, item in rows:
                self.say("    %-17s %-10s %s  (added %s, %s)" % (place, kind, item["address"], item["added"], item["from"]))

    def address_remove(self, name, network=None):
        self.need_secret()
        book = self.named_book()
        new = book_remove(book, name, network)
        if new == book:
            raise Stop("no %r%s in the address book" % (name, " on %s" % network if network else ""))
        self.say("Remove %s%s from the address book." % (name, " (its %s addresses)" % network if network else ""))
        if self.ask("Type REMOVE to remove it (anything else stops): ") != "REMOVE":
            raise Stop("nothing removed")
        self.write_book(new)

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

    def run_script(self, argv, env=None):
        """The cold script on this terminal: its summary, its question, your answer. Ctrl-C reaches it, not this."""
        old = signal.signal(signal.SIGINT, signal.SIG_IGN)
        self.holding = []
        try:
            return subprocess.call([self.node] + argv, stdin=self.stdin, env=env or self.cold_env())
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
        if not any(is_set(n) for n in COLD_SECRETS):
            raise Stop("COLD_MNEMONIC is not set in this terminal: read -rs COLD_MNEMONIC; export COLD_MNEMONIC")

    def transfer(self, recipient, amount, token=None):
        """recipient: an address, a name in the book, or None to ask the hot side."""
        self.need_secret()
        self.panel("transfer")
        script = self.script("cold-transfer")
        data, pub = self.read_public()
        if recipient is None:
            self.read_book()
            folder = self.open("transfer" + ASK)
            recipient = self.from_hot("unshielded")
        else:
            recipient = self.recipient(recipient, "unshielded")
            folder = self.open("transfer")
        self.link.send("pubkey", data)
        snap = self.get_snapshot(folder, pub)
        out = os.path.join(folder, TX)
        return self.sign_and_submit("cold-transfer", [script, recipient, amount, snap, out] + (["--token", token] if token else []) + self.named(), folder, out)

    def shielded(self, recipient, amount, token):
        self.need_secret()
        if not re.fullmatch(r"[0-9a-fA-F]{64}", token or ""):
            raise Stop("--token needs the 64-hex token type (for wNIGHT, its color)")
        self.panel("shielded")
        script = self.script("cold-shielded-transfer")
        if recipient is None:
            self.read_book()
            folder = self.open("shielded" + ASK)
            recipient = self.from_hot("shielded")
        else:
            recipient = self.recipient(recipient, "shielded")
            folder = self.open("shielded")
        feed = self.get_file(folder, "zswapfeed", FEED, "the zswap feed (the hot side runs hot-zswap-feed)")
        out = os.path.join(folder, TX)
        return self.sign_and_submit("cold-shielded-transfer",
                                    [script, recipient, amount, "--token", token, "--feed", feed, "--out", out] + self.named(), folder, out)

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

    def redeem(self, amount, to=None, to_from_hot=False):
        self.need_secret()
        self.panel("redeem")
        script = self.script("cold-redeem")
        if to_from_hot:
            self.read_book()
            folder = self.open("redeem" + ASK)
            to = self.from_hot("unshielded")
        else:
            to = self.recipient(to, "unshielded") if to else None
            folder = self.open("redeem")
        feed = self.get_file(folder, "zswapfeed", FEED, "the zswap feed (the hot side runs hot-zswap-feed)")
        contract = self.get_file(folder, "contractfeed", CONTRACT, "the contract feed (the hot side runs hot-contract-feed)")
        out = os.path.join(folder, TX)
        return self.sign_and_submit("cold-redeem", [script, amount] + ([to] if to else []) +
                                    ["--feed", contract, "--zswap-feed", feed, "--out", out] + self.named(), folder, out)

    # -- G6: Cardano --

    def need_cardano(self):
        if not any(is_set(n) for n in CARDANO_SECRETS):
            raise Stop("COLD_CARDANO_MNEMONIC is not set in this terminal: read -rs COLD_CARDANO_MNEMONIC; export COLD_CARDANO_MNEMONIC")

    def cardano_panel(self):
        """The cold Cardano wallet's address on this goal's Cardano network, from its phrase (cardano-sign --address);
        cold-cardano.json saved on SHARE the first time, and checked against the phrase after that."""
        net = self.cardano_net
        p = subprocess.run([self.node, self.script("cardano-sign"), "--address", "--network", net], env=self.cardano_env(), stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=120)
        m = CARDANO_ADDRESS.search(p.stdout)
        if p.returncode != 0 or not m:
            raise Stop("cardano-sign --address failed: %s" % last_line(p.stdout))
        address = m.group(1)
        self.say("Cardano wallet (from %s; %s), %s:" % (source("COLD_CARDANO_MNEMONIC"),
                 "passphrase set: the address depends on it" if is_set("COLD_CARDANO_PASSPHRASE") else "no passphrase", net))
        self.say("  %s" % address)
        if not os.path.isfile(CARDANO_PUBLIC):
            self.say("No %s here: the first time for this Cardano wallet in this folder. Compare the address with the one "
                     "your Cardano wallet shows BEFORE funding it." % CARDANO_PUBLIC)
            if self.ask("Type SHARE to save %s and use this address (anything else stops): " % CARDANO_PUBLIC) != "SHARE":
                raise Stop("%s not saved; nothing was sent" % CARDANO_PUBLIC)
            data = json.dumps({"kind": "cardano-public", "network": net, "address": address}).encode() + b"\n"
            of.write_whole(CARDANO_PUBLIC, data, False)
            self.say("Saved %s (the address only)." % CARDANO_PUBLIC)
            return address
        try:
            saved = json.loads(of.slurp(CARDANO_PUBLIC))
            have = saved["address"]
            if saved.get("network", "preprod") != net:
                raise Stop("%s here is for Cardano %s, and this goal is on Cardano %s: run it in that network's own folder. "
                           "Nothing was sent." % (CARDANO_PUBLIC, ol.printable(str(saved.get("network")))[:12], net))
        except (ValueError, KeyError, TypeError, OSError):
            raise Stop("%s is not readable; move it aside to make it again" % CARDANO_PUBLIC)
        if have != address:
            raise Stop("%s is for %s, but the phrase given is %s. A mistyped phrase or the wrong folder? Move the "
                       "file aside if you mean to switch wallets. Nothing was sent." % (CARDANO_PUBLIC, have, address))
        self.say("%s matches this phrase." % CARDANO_PUBLIC)
        return address

    def cardano_recipient(self, given):
        """A Cardano address of this goal's network typed here, or a name in the book with one."""
        self.recipient_name = None
        net = self.cardano_net
        place = "cardano-%s" % net
        if ad.NAME.match(given) and not given.startswith(("mn_", "addr")):
            found = book_lookup(self.named_book(), given, place, "address")
            if not found:
                raise Stop("no %r with a Cardano %s address in the address book %s (address-list shows what is in it)"
                           % (given, net, self.book_path))
            self.say("Recipient: %s, from the address book: %s" % (given, found))
            self.recipient_name = given
            return found
        try:
            addr = ad.for_network(ad.classify(given), net)
            if addr.chain != "cardano":
                raise ad.AddressError("this is a Midnight address; this pays a Cardano %s one (%s1...)" % (net, "addr" if net == "mainnet" else "addr_test"))
        except ad.AddressError as e:
            raise Stop("the recipient: %s" % e)
        known = os.path.exists(self.book_path) and self.have_secret()  # the book opens with the Midnight phrase
        name = book_find(self.read_book(), place, "address", addr.text) if known else None
        self.recipient_name = name
        self.say("Recipient: %s (%s)" % (addr.text, "in the address book as %s" % name if name else "not in the address book"))
        return addr.text

    def typed_passphrase(self):
        """The passphrase for an encrypted message, typed twice, hidden (when MESSAGE_PASSPHRASE is not given)."""
        self.say("The message is encrypted (CIP-83) under a passphrase the recipient will need: give it to them another way.\n"
                 "CIP-83 uses only 10,000 PBKDF2 rounds, so make it long and random (several random words).")
        first = getpass.getpass("Passphrase for the message (hidden): ")
        if not first:
            raise Stop("no passphrase given; nothing was sent")
        if getpass.getpass("The same again: ") != first:
            raise Stop("the two passphrases differ; nothing was sent")
        return first

    def encrypt_message(self, message):
        """cardano-message --encrypt on this machine: the ciphertext (base64), the passphrase only in its environment
        (a given MESSAGE_PASSPHRASE passes through unread; a typed one is put there)."""
        env = only_env(MESSAGE_SECRETS)
        if is_set("MESSAGE_PASSPHRASE"):
            self.say("Message passphrase: from %s." % source("MESSAGE_PASSPHRASE"))
        else:
            env["MESSAGE_PASSPHRASE"] = self.typed_passphrase()
        p = subprocess.run([self.node, self.script("cardano-message"), "--encrypt"], env=env, input=message, text=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
        env.clear()
        m = ENCRYPTED.search(p.stdout)
        if p.returncode != 0 or not m:
            raise Stop("cardano-message --encrypt failed: %s" % last_line(p.stderr or p.stdout))
        for line in p.stderr.splitlines():
            self.say(line)  # its note on the default passphrase
        return m.group(1)

    def ada(self, to, amount, message=None, network="preprod", encrypt=False):
        """G6: a plain ADA transfer on Cardano preprod or mainnet (`network`, mainnet only with ALLOW_MAINNET=1). The hot side builds it (cardano-build); cardano-sign here checks it
        pays exactly what was asked, with exactly the message asked for (or no metadata), shows it and asks for SIGN; only
        the signature crosses back; the hot side submits."""
        self.need_cardano()
        if network not in ("preprod", "mainnet"):
            raise Stop("--network is preprod or mainnet (Cardano)")
        if network == "mainnet" and os.environ.get("ALLOW_MAINNET") != "1":
            raise Stop("a Cardano MAINNET transfer moves real funds: set ALLOW_MAINNET=1 in this terminal to go on. Nothing was sent.")
        self.cardano_net = network  # the ada goal's own choice; the bridge goals take their network from the config
        if not ADA_AMOUNT.match(amount) or float(amount) < 1:
            raise Stop("the amount is in ADA, at least 1, with up to 6 decimals (e.g. 2.5)")
        if message is not None and of.message_problem(message):
            raise Stop("--message: %s" % of.message_problem(message))
        if encrypt and message is None:
            raise Stop("--encrypt encrypts the --message: give one")
        script = self.script("cardano-sign")
        if os.path.exists(self.book_path) and not self.have_secret() and ad.NAME.match(to) and not to.startswith("addr"):
            raise Stop("a name from the address book needs COLD_MNEMONIC too (the book is sealed with the Midnight wallet's key)")
        me = self.cardano_panel()
        to = self.cardano_recipient(to)
        if to == me:
            raise Stop("that is this wallet's own address")
        encrypted = self.encrypt_message(message) if encrypt else None  # before the session: a mistyped passphrase stops here
        folder = self.open("ada")
        req = {"kind": "cardano-request", "version": 1, "from": me, "to": to, "ada": amount}
        if encrypted is not None:
            req["encryptedMessage"] = encrypted
            self.say("Message: encrypted here (CIP-83, %d characters of ciphertext); only the ciphertext goes to the hot side.\n"
                     "  (the ciphertext is permanent on Cardano: its safety is the passphrase's)" % len(encrypted))
        elif message is not None:
            req["message"] = message
            self.say("Message: %s\n  (public and permanent on Cardano: anyone can read it, and it is tied to this payment)" % message)
        self.link.send("cardanoreq", json.dumps(req).encode())
        unsigned = self.get_file(folder, "cunsigned", UNSIGNED, "the unsigned transfer (the hot side runs cardano-build)")
        self.say("\nRunning cardano-sign here. It refuses anything but %s ADA to %s%s, on Cardano %s; check its summary; it asks for SIGN.\n"
                 % (amount, to, " with that message" if message is not None else "", network))
        expect_message = (["--expect-encrypted-message", encrypted] if encrypted is not None
                          else ["--expect-message", message] if message is not None else [])
        return self.cardano_sign(folder, [script, unsigned, "--expect-to", to, "--expect-ada", amount] + expect_message
                                 + ["--network", network] + self.named())

    # -- G6: the bridge (its networks from its bridge-config.json), run in the cold bridge folder --

    def bridge(self):
        """This machine's own bridge-config.json: its values are what the cold scripts check against (the hot side never
        sends a config), its networks are every script's (MIDNIGHT_NETWORK is set from it)."""
        try:
            c = json.loads(of.slurp(BRIDGE_CONFIG))
            lock, asset, contract = c["cardano"]["lockAddress"], c["cardano"]["asset"], c["midnight"]["contractAddress"]
            hot_share = c["cardano"]["hotShareKeyHashHex"]
            cnet, mnet = c["cardano"]["network"], c["midnight"]["network"]
            if c.get("kind") != "bridge-config" or len(c["sizes"]) != 3:
                raise ValueError
        except (OSError, ValueError, KeyError, TypeError):
            raise Stop("no usable %s here: run the bridge goals in the cold bridge folder, which holds it (README section 16)" % BRIDGE_CONFIG)
        if mnet not in BRIDGE_PAIRS.get(cnet, ()):
            raise Stop("%s names Cardano %s and Midnight %s: not a pair these scripts bridge. Nothing was sent."
                       % (BRIDGE_CONFIG, ol.printable(str(cnet))[:12], ol.printable(str(mnet))[:12]))
        if "mainnet" in (cnet, mnet) and os.environ.get("ALLOW_MAINNET") != "1":
            raise Stop("this bridge is on MAINNET, which moves real funds: set ALLOW_MAINNET=1 in this terminal to go on. Nothing was sent.")
        if os.environ.get("MIDNIGHT_NETWORK", mnet) != mnet:
            self.say("This bridge is on Midnight %s: MIDNIGHT_NETWORK=%s for this goal (it was %s)."
                     % (mnet, mnet, ol.printable(os.environ["MIDNIGHT_NETWORK"])[:20]))
        os.environ["MIDNIGHT_NETWORK"] = mnet
        self.cardano_net, self.midnight_net = cnet, mnet
        self.say("Bridge (%s here): Cardano %s <-> Midnight %s%s" % (BRIDGE_CONFIG, cnet, mnet, "   ** MAINNET: real funds **" if cnet == "mainnet" else ""))
        self.say("  lock address (2-of-2): %s" % lock)
        self.say("  bridged:               %s" % ("ADA itself (lovelace)" if asset == "lovelace" else "%s (token %s...)" % (of.unit_name(asset), asset[:24])))
        self.say("  sizes:                 %s %s" % (", ".join(of.size_labels(c["sizes"])), of.unit_name(asset)))
        self.say("  fee wallet:            the hot share's address, key hash %s..." % hot_share[:16])
        self.say("  Midnight contract:     %s..." % contract[:24])
        return c

    def check_size(self, config, size):
        labels = of.size_labels(config["sizes"])
        if size not in labels:
            raise Stop("the size is %s (%s): the bridge takes only its fixed sizes" % (", ".join(labels), of.unit_name(config["cardano"]["asset"])))

    def need_operator(self):
        if not any(is_set(n) for n in OPERATOR_SECRETS):
            raise Stop("BRIDGE_OPERATOR_MNEMONIC is not set in this terminal: read -rs BRIDGE_OPERATOR_MNEMONIC; export BRIDGE_OPERATOR_MNEMONIC")

    def operator_panel(self, config):
        """The operator's public values from its phrase (bridge-operator), checked against this bridge's config, so a
        wrong phrase stops here; bridge-operator.json saved on SHARE the first time, checked after."""
        index = config.get("bridgeIndex", 0)  # a config from before bridge numbers is bridge 0
        if not isinstance(index, int) or isinstance(index, bool) or not 0 <= index <= 999:
            raise Stop("%s names no valid bridge number (0 to 999). Nothing was sent." % BRIDGE_CONFIG)
        tmp = tempfile.mkdtemp(prefix="cold-operator-")
        try:
            p = subprocess.run([self.node, self.script("bridge-operator"), "--index", str(index), "--out", os.path.join(tmp, OPERATOR_PUBLIC)], cwd=tmp,
                               env=self.operator_env(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               text=True, timeout=120)
            made = os.path.join(tmp, OPERATOR_PUBLIC)
            if p.returncode != 0 or not os.path.isfile(made):
                raise Stop("bridge-operator failed: %s" % last_line(p.stdout))
            data = of.slurp(made)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        pub = json.loads(data)
        mine = (pub.get("operatorCommitmentHex"), pub.get("encryptionPublicKeyHex"), pub.get("coldShareKeyHashHex"))
        theirs = (config["operator"].get("commitmentHex"), config["operator"].get("encryptionPublicKeyHex"), config["cardano"].get("coldShareKeyHashHex"))
        if mine != theirs:
            raise Stop("the phrase in BRIDGE_OPERATOR_MNEMONIC is not this bridge's operator (its commitment or keys differ from "
                       "%s). A mistyped phrase? Nothing was sent." % BRIDGE_CONFIG)
        self.say("Operator (from BRIDGE_OPERATOR_MNEMONIC, bridge %d): commitment %s..., matches %s." % (index, mine[0][:16], BRIDGE_CONFIG))
        if not os.path.isfile(OPERATOR_PUBLIC):
            if self.ask("Type SHARE to save %s (the operator's public values; anything else stops): " % OPERATOR_PUBLIC) != "SHARE":
                raise Stop("%s not saved; nothing was sent" % OPERATOR_PUBLIC)
            of.write_whole(OPERATOR_PUBLIC, data, False)
            self.say("Saved %s." % OPERATOR_PUBLIC)
        elif operator_identity(json.loads(of.slurp(OPERATOR_PUBLIC))) != operator_identity(pub):
            raise Stop("%s here is another operator's. Move it aside if this bridge has a new operator. Nothing was sent." % OPERATOR_PUBLIC)

    def lock(self, size, to=None):
        """G6 lock: `size` of the bridged token from the cold Cardano wallet to the lock address, to be minted shielded to
        this wallet's own shielded address (or `to`). The destination is sealed here (bridge-seal) and cardano-sign checks the
        lock carries exactly that seal, that size, and that lock address."""
        self.need_cardano()
        config = self.bridge()
        self.check_size(config, size)
        script, seal = self.script("cardano-sign"), self.script("bridge-seal")
        if to is None:
            self.need_secret()
            self.panel("lock")
            to = self.wallet["shielded"]
            self.say("Mint to: this wallet's own shielded address, %s" % to)
        else:
            to = self.recipient(to, "shielded", self.midnight_net)
        me = self.cardano_panel()
        p = subprocess.run([self.node, seal, to, "--config", BRIDGE_CONFIG], env=only_env(()), stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=120)
        m = SEALED.search(p.stdout)
        if p.returncode != 0 or not m:
            raise Stop("bridge-seal failed: %s" % last_line(p.stdout))
        folder = self.open("lock")
        req = {"kind": "bridge-lock-request", "version": 1, "from": me, "size": size, "toShielded": to, "sealed": m.group(1)}
        self.link.send("lockreq", json.dumps(req).encode())
        unsigned = self.get_file(folder, "cunsigned", UNSIGNED, "the unsigned lock (the hot side runs bridge-lock)")
        self.say("\nRunning cardano-sign here. It refuses anything but a lock of %s %s to %s carrying the destination "
                 "sealed here; check its summary; it asks for SIGN.\n" % (size, of.unit_name(config["cardano"]["asset"]), config["cardano"]["lockAddress"]))
        r = self.cardano_sign(folder, [script, unsigned, "--expect-lock", BRIDGE_CONFIG, "--expect-size", size,
                                       "--expect-sealed", m.group(1), "--network", self.cardano_net])
        if r.get("result") == "submitted":
            self.say("Next: the operator's settle mints it, once the lock is %d blocks deep on Cardano: about %d minutes from now "
                     "(a block every %d s or so). A settle before then lists it as young and mints nothing."
                     % (LOCK_DEPTH, -(-LOCK_DEPTH * BLOCK_SECONDS // 60), BLOCK_SECONDS))
        return r

    def cardano_sign(self, folder, argv):
        """cardano-sign on this terminal; only the signature crosses; the receipt."""
        witness = os.path.join(folder, WITNESS)
        rc = self.run_script(argv + ["--out", witness], env=self.cardano_env())
        if rc != 0 or not os.path.isfile(witness):
            self.link.abort("cancelled")
            raise Stop("cardano-sign did not write the signature (exit %s): nothing was sent" % rc)
        data = of.read_for_sending("cwitness", witness)
        self.say("\nSending the signature: %d bytes, SHA-256 %s..." % (len(data), of.short_sha(data)))
        self.link.send("cwitness", data)
        self.say("Delivered. The hot side adds it and submits; its progress shows here.")
        return self.take_receipt(folder)

    def mint(self):
        """G6 mint: the operator mints the first lock not yet minted (bridge-mint, MINT); the sponsor submits."""
        self.need_operator()
        config = self.bridge()
        script = self.script("bridge-mint")
        self.operator_panel(config)
        folder = self.open("mint")
        pending = self.get_file(folder, "bpending", PENDING, "the locks not yet minted (the hot side runs bridge-scan)")
        feed = self.get_file(folder, "contractfeed", CONTRACT, "the bridge contract's state (hot-contract-feed)")
        out = os.path.join(folder, TX)
        return self.sign_and_submit("bridge-mint", [script, "--config", BRIDGE_CONFIG, "--pending", pending, "--feed", feed, "--out", out],
                                    folder, out, "MINT", self.operator_env())

    def burn(self, size, to):
        """G6 burn: this wallet gives `size` of the bridged unit back, to be paid out on Cardano to `to` (bridge-burn, BURN)."""
        self.need_secret()
        self.check_size(self.bridge(), size)
        script = self.script("bridge-burn")
        self.panel("burn")
        to = self.cardano_recipient(to)
        folder = self.open("burn")
        zswap = self.get_file(folder, "zswapfeed", FEED, "this wallet's shielded coins (hot-zswap-feed)")
        feed = self.get_file(folder, "contractfeed", CONTRACT, "the bridge contract's state (hot-contract-feed)")
        out = os.path.join(folder, TX)
        r = self.sign_and_submit("bridge-burn", [script, size, to, "--config", BRIDGE_CONFIG, "--feed", feed, "--zswap-feed", zswap,
                                                 "--out", out] + self.named(), folder, out, "BURN")
        if r.get("result") == "submitted":
            self.say("The operator pays it out on Cardano: optical_cold.py payout, then optical_cold.py mark-paid")
        return r

    def payout(self):
        """G6 payout: the operator builds and signs the payout of the first burn not yet paid, with the cold share (PAY);
        the hot side adds the hot share's signature and submits it on Cardano."""
        self.need_operator()
        config = self.bridge()
        script = self.script("bridge-payout")
        self.operator_panel(config)
        folder = self.open("payout")
        payin = self.get_file(folder, "bpayin", PAYIN, "what a payout needs (the hot side runs bridge-payout-prep)")
        feed = self.get_file(folder, "contractfeed", CONTRACT, "the bridge contract's state (hot-contract-feed)")
        out = os.path.join(folder, PAYOUT)
        self.say("\nRunning bridge-payout here. Check its summary; it asks for its word (PAY).\n")
        rc = self.run_script([script, "--config", BRIDGE_CONFIG, "--input", payin, "--feed", feed, "--out", out], self.payout_env())
        if rc != 0 or not os.path.isfile(out):
            self.link.abort("cancelled")
            raise Stop("bridge-payout did not write %s (exit %s): nothing was sent" % (PAYOUT, rc))
        data = of.read_for_sending("bpayout", out)
        self.say("\nSending %s: %d bytes, SHA-256 %s..." % (PAYOUT, len(data), of.short_sha(data)))
        self.link.send("bpayout", data)
        self.say("Delivered. The hot side adds the hot share's signature and submits; its progress shows here.")
        r = self.take_receipt(folder)
        if r.get("result") == "submitted":
            self.say("Once it is on Cardano, mark the burn paid: optical_cold.py mark-paid")
        return r

    def mark_paid(self):
        """G6 mark-paid: the operator marks a paid burn in the contract (bridge-mark-paid, MARK); the sponsor submits."""
        self.need_operator()
        config = self.bridge()
        script = self.script("bridge-mark-paid")
        self.operator_panel(config)
        folder = self.open("mark-paid")
        payin = self.get_file(folder, "bpayin", PAYIN, "the payouts on Cardano (the hot side runs bridge-payout-prep)")
        feed = self.get_file(folder, "contractfeed", CONTRACT, "the bridge contract's state (hot-contract-feed)")
        out = os.path.join(folder, TX)
        return self.sign_and_submit("bridge-mark-paid", [script, "--config", BRIDGE_CONFIG, "--input", payin, "--feed", feed, "--out", out],
                                    folder, out, "MARK", self.operator_env())

    # -- G7: settle, the operator's round --

    def settle(self, max_payouts=None):
        """G7 settle: everything pending for the operator, in one session. bridge-plan reads what is pending and checks
        the books; the mints and payouts then run in random order, then the marks. Each act is the single goal's own
        script with its own word: settle is a loop over them, not a new consent. The hot side is told the round's
        counts once and does no more; stopping halfway is safe (the next round skips what is done)."""
        self.need_operator()
        if max_payouts is not None and not (type(max_payouts) is int and 0 <= max_payouts <= of.SETTLE_MAX):
            raise Stop("--max-payouts is a whole number from 0 to %d" % of.SETTLE_MAX)
        config = self.bridge()
        planner = self.script("bridge-plan")
        mint, payout, mark = self.script("bridge-mint"), self.script("bridge-payout"), self.script("bridge-mark-paid")
        self.operator_panel(config)
        folder = self.open("settle")
        pending = self.get_file(folder, "bpending", PENDING, "the locks on Cardano (the hot side runs bridge-scan)")
        payin = self.get_file(folder, "bpayin", PAYIN, "the lock and fee coins and the payouts so far (bridge-payout-prep)")
        feed = self.get_file(folder, "contractfeed", CONTRACT, "the bridge contract's state (hot-contract-feed)")
        plan = self.plan(planner, folder, pending, payin, feed)
        rng = random.SystemRandom()  # the order must not repeat the order of the locks and burns
        pays = [("pay", p["burn"], int(p["amount"])) for p in plan["payouts"]]
        rng.shuffle(pays)
        if max_payouts is not None and len(pays) > max_payouts:
            self.say("--max-payouts %d: %d of the %d burns waiting are paid this round (chosen at random); the rest wait."
                     % (max_payouts, max_payouts, len(pays)))
            pays = pays[:max_payouts]
        acts = [("mint", m["lock"], int(m["amount"])) for m in plan["mints"]] + pays
        rng.shuffle(acts)
        marks = len(plan["marks"]) + len(pays)  # the burns paid before, and those paid in this round once on chain
        counts = {"mint": len(acts) - len(pays), "pay": len(pays), "mark": marks}
        self.say("\nThis round: %(mint)d mint(s) and %(pay)d payout(s) in random order, then up to %(mark)d mark(s). "
                 "Each asks for its own word; anything but that word ends the round there (what is done stays done)." % counts)
        self.link.send("settleplan", json.dumps(dict(counts, kind="bridge-settle-plan")).encode())
        done = {"mint": 0, "pay": 0, "mark": 0}
        try:
            for n, (act, ident, amount) in enumerate(acts, 1):
                what = "lock %s...#%s" % (ident[:16], ident.split("#")[1]) if act == "mint" else "burn %s..." % ident[:16]
                self.say("\n== Act %d of %d: %s %s (%s %s)" % (n, len(acts), "mint" if act == "mint" else "pay out", what,
                                                         of.size_labels([amount])[0], of.unit_name(config["cardano"]["asset"])))
                r = self.settle_act(folder, n, act, ident, pending, mint if act == "mint" else payout)
                if r is None:
                    continue
                if r.get("result") != "submitted":
                    raise Stop("act %d (%s) was not submitted: the round stops here. What is done stays done; the next "
                               "settle starts from the chain as it is" % (n, act))
                done[act] += 1
            for k in range(1, marks + 1):
                self.say("\n== Mark %d of up to %d" % (k, marks))
                r = self.settle_act(folder, len(acts) + k, "mark", None, None, mark)
                if r is None:
                    break
                if r.get("result") != "submitted":
                    raise Stop("mark %d was not submitted: the round stops here" % k)
                done["mark"] += 1
        finally:
            self.say("\nRound: %(mint)d minted, %(pay)d paid out, %(mark)d marked." % done)
            self.too_soon(plan, pending)
        self.link.send("settlestep", json.dumps({"kind": "bridge-settle-step", "act": "done"}).encode())
        self.link.end()
        return {"result": "settled", "minted": done["mint"], "paid": done["pay"], "marked": done["mark"]}

    def tranche_pay(self, opts):
        """G8 tranche-pay: the payout input and the contract feed from the hot side; bridge-tranche-pay here signs up to
        20 payouts held for later, after one PAY, and records them in bridge-held.json before anything leaves; only
        their file crosses. The hot side checks them and submits each when its window opens, on its own."""
        self.need_operator()
        config = self.bridge()
        script = self.script("bridge-tranche-pay")
        self.operator_panel(config)
        folder = self.open("tranche-pay")
        payin = self.get_file(folder, "bpayin", PAYIN, "the lock and fee coins and the payouts so far (bridge-payout-prep)")
        feed = self.get_file(folder, "contractfeed", CONTRACT, "the bridge contract's state (hot-contract-feed)")
        out = os.path.join(folder, TRANCHE)
        argv = [script, "--config", BRIDGE_CONFIG, "--input", payin, "--feed", feed, "--out", out]
        for name, value in opts:
            if value is not None:
                argv += ["--" + name, str(value)]
        self.say("\nRunning bridge-tranche-pay here. Check every payout in its summary; it asks for PAY once.\n")
        rc = self.run_script(argv, self.payout_env())
        if rc != 0 or not os.path.isfile(out):
            self.link.abort("cancelled")
            raise Stop("bridge-tranche-pay wrote no tranche (exit %s): %s" % (rc, "no burn is waiting to be paid" if rc == NOT_PENDING else "nothing was sent"))
        data = of.read_for_sending("btranche", out)
        self.say("\nSending %s: %d bytes, SHA-256 %s..., about %.0f s or less." % (TRANCHE, len(data), of.short_sha(data), of.eta(len(data), self.link.baud)))
        self.link.send("btranche", data)
        self.say("Delivered. The hot side checks the signatures and starts submitting each payout when its window opens.")
        r = self.take_receipt(folder)
        if r.get("result") == "held":
            self.say("After the last window, run settle: it marks the burns paid. A payout that misses its window is signed "
                     "again once that window has closed (bridge-held.json keeps its burn from being paid twice until then).")
        return r

    def plan(self, planner, folder, pending, payin, feed):
        """bridge-plan: what is pending, and the books. It asks nothing; its output is shown here as it is."""
        out = os.path.join(folder, PLAN)
        p = subprocess.run([self.node, planner, "--config", BRIDGE_CONFIG, "--pending", pending, "--input", payin, "--feed", feed,
                            "--out", out], env=self.operator_env(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.STDOUT, text=True, timeout=300)
        for line in p.stdout.rstrip("\n").split("\n"):
            self.say("  " + ol.printable(line)[:200])
        if p.returncode == BOOKS_OFF:
            raise Stop("the books do not balance (above): no act in this round. Find out why before minting or paying anything")
        if p.returncode != 0 or not os.path.isfile(out):
            raise Stop("bridge-plan failed: %s" % last_line(p.stdout))
        plan = json.loads(of.slurp(out))
        if plan.get("kind") != "bridge-settle-plan" or not plan.get("books", {}).get("balanced"):
            raise Stop("bridge-plan wrote no balanced plan")
        return plan

    def too_soon(self, plan, pending):
        """After a settle round: the locks it found too young to mint, and when a settle will mint them."""
        young = [y for y in plan.get("young") or [] if isinstance(y, dict) and isinstance(y.get("depth"), int)]
        if not young:
            return
        try:
            need = int(json.loads(of.slurp(pending)).get("depth", LOCK_DEPTH))
        except (OSError, ValueError, TypeError, AttributeError):
            need = LOCK_DEPTH
        least = min(y["depth"] for y in young)
        minutes = max(1, -(-(need - least) * BLOCK_SECONDS // 60))
        self.say("Too soon for %d lock(s): %s of %d blocks deep, so not minted this round (counted in the books as young). "
                 "Run settle again in about %d minute(s)." % (len(young), ", ".join(str(y["depth"]) for y in young), need, minutes))

    def settle_act(self, folder, n, act, ident, pending, script):
        """One act of the round: fresh files from the hot side, the act's script with its word, then its result. None
        when there was nothing to send for it (the hot side is told: skip)."""
        step = os.path.join(folder, "%02d-%s" % (n, act))
        os.makedirs(step, mode=0o700)
        self.link.send("settlestep", json.dumps({"kind": "bridge-settle-step", "act": act}).encode())
        payin = None if act == "mint" else self.get_file(step, "bpayin", PAYIN, "a fresh payout input (bridge-payout-prep)")
        feed = self.get_file(step, "contractfeed", CONTRACT, "a fresh contract feed (the hot side waits for the last call to land)")
        if act == "mint":
            out, word, name = os.path.join(step, TX), "MINT", "bridge-mint"
            argv = [script, "--config", BRIDGE_CONFIG, "--pending", pending, "--feed", feed, "--lock", ident, "--out", out]
        elif act == "pay":
            out, word, name = os.path.join(step, PAYOUT), "PAY", "bridge-payout"
            argv = [script, "--config", BRIDGE_CONFIG, "--input", payin, "--feed", feed, "--burn", ident, "--out", out]
        else:
            out, word, name = os.path.join(step, TX), "MARK", "bridge-mark-paid"
            argv = [script, "--config", BRIDGE_CONFIG, "--input", payin, "--feed", feed, "--out", out]
        self.say("\nRunning %s here. Check its summary; it asks for its word (%s).\n" % (name, word))
        rc = self.run_script(argv, self.payout_env() if act == "pay" else self.operator_env())
        if not os.path.isfile(out) and (rc == NOT_PENDING or (act == "mark" and rc == 0)):
            self.say("Nothing to %s for this act: %s. Skipped." % (
                act, "no burn paid on Cardano is left to mark (a payout made just now may not be listed yet: the next "
                     "settle marks it)" if act == "mark" else "it is no longer waiting"))
            self.link.send("settlestep", json.dumps({"kind": "bridge-settle-step", "act": "skip"}).encode())
            return None
        if rc != 0 or not os.path.isfile(out):
            raise Stop("%s did not write its file (exit %s): the round stops here; nothing more was sent" % (name, rc))
        kind = "bpayout" if act == "pay" else "tx"
        data = of.read_for_sending(kind, out)
        self.say("\nSending %s: %d bytes, SHA-256 %s..." % (os.path.basename(out), len(data), of.short_sha(data)))
        self.link.send(kind, data)
        self.say("Delivered. The hot side %s; its progress shows here." % (
            "adds the hot share's signature and submits on Cardano" if act == "pay" else "submits it (the sponsor pays the fee)"))
        return self.take_receipt(step, end=False)

    def get_file(self, folder, kind, name, what):
        """One file of `kind` from the hot side, checked and saved under this session's fixed name."""
        self.say("Waiting for %s; its progress shows here..." % what)
        _, data = self.link.receive({kind})
        of.check_content(kind, data)
        path = os.path.join(folder, name)
        of.write_whole(path, data, False)
        self.say("%s: %d bytes, SHA-256 %s..." % (name, len(data), of.short_sha(data)))
        return path

    def sign_and_submit(self, name, argv, folder, out, word="SEND", env=None):
        """The cold script on this terminal (its summary, its word); then only its fresh tx.hex crosses; the receipt."""
        if not self.clocks:
            self.say("Clock: no clock from the hot side this time; not compared.")
        self.say("\nRunning %s here. Check its summary; it asks for its word (%s).\n" % (name, word))
        rc = self.run_script(argv, env)
        if rc != 0 or not os.path.isfile(out):
            self.link.abort("cancelled")
            raise Stop("%s did not write tx.hex (exit %s): nothing was sent" % (name, rc))
        tx = of.read_for_sending("tx", out)
        self.say("\nSending tx.hex: %d bytes, SHA-256 %s..., about %.0f s or less." % (len(tx), of.short_sha(tx), of.eta(len(tx), self.link.baud)))
        self.link.send("tx", tx)
        self.say("Delivered. The hot side submits it (sync, checks, fee); its progress shows here.")
        return self.take_receipt(folder)

    def take_receipt(self, folder, end=True):
        _, receipt = self.link.receive({"receipt"})
        of.check_content("receipt", receipt)
        of.write_whole(os.path.join(folder, RECEIPT), receipt, False)
        r = json.loads(receipt)
        result = ol.printable(str(r.get("result", "?")))[:40]
        if result == "submitted":
            self.say("SUBMITTED: transaction %s" % ol.printable(str(r.get("tx", "?")))[:80])
        elif result == "held":
            self.say("HELD: %s payout(s), each submitted by the hot side when its window opens" % ol.printable(str(r.get("payouts", "?")))[:4])
        else:
            self.say("NOT SUBMITTED (%s): %s" % (result, ol.printable(str(r.get("reason", "")))[:300]))
        if r.get("note"):
            self.say("  note: %s" % ol.printable(str(r["note"]))[:300])
        if end:
            self.link.end()
        return r


def only_env(keep):
    """This environment without any phrase but the ones in `keep`: each cold script gets only its own, from this
    terminal or from the --secrets file."""
    env = dict(os.environ)
    for n in COLD_NAMES + RECIPIENT_NAMES + CARDANO_NAMES + OPERATOR_SECRETS + HOT_SHARE_SECRETS + MESSAGE_SECRETS:
        if n not in keep:
            env.pop(n, None)
    for n in keep:
        if FILE_SECRETS.get(n):
            env[n] = FILE_SECRETS[n]
    return env


def is_set(name):
    """Whether a secret is given, in this terminal or in the --secrets file (its value is never looked at here)."""
    return bool(os.environ.get(name) or FILE_SECRETS.get(name))


def source(*names):
    """Where a secret came from, for the wallet panels: its name and the --secrets file or this terminal (no value)."""
    for n in names:
        if FILE_SECRETS.get(n):
            return "%s in %s" % (n, SECRETS_PATH[0])
        if os.environ.get(n):
            return "%s in this terminal" % n
    return names[0]


SECRETS_PATH = [""]


def load_secrets(path, say=print):
    """G9: read the named lines of a secrets file into FILE_SECRETS. Never sourced, never exported, no value printed.
    Lines: NAME=value (an `export ` in front is allowed), # comments, blank lines. The value is everything after `=`,
    as written (spaces count: a passphrase may have them), or between a pair of matching quotes."""
    try:
        st = os.stat(path)
    except OSError as e:
        raise Stop("--secrets %s: %s" % (path, e.strerror))
    if not os.path.isfile(path):
        raise Stop("--secrets %s is not a file" % path)
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.read().split("\n")
    except (OSError, UnicodeDecodeError) as e:
        raise Stop("--secrets %s cannot be read as UTF-8 text (%s)" % (path, type(e).__name__))
    found = {}
    for no, raw in enumerate(lines, 1):
        line = raw[:-1] if raw.endswith("\r") else raw
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m = SECRET_LINE.match(line)
        if not m:
            raise Stop("--secrets %s, line %d: not NAME=value (the line is not shown: it may hold a secret)" % (path, no))
        name, value = m.group(1), m.group(2)
        if name in HOT_SHARE_SECRETS:
            raise Stop("--secrets %s, line %d: %s is the bridge's hot share, which never belongs on the cold machine. "
                       "Remove that line (and wipe the file if it ever was on a machine that is online)" % (path, no, name))
        if name not in SECRETS_FILE_NAMES:
            raise Stop("--secrets %s, line %d: %s is not a name a goal uses here (%s)" % (path, no, name, ", ".join(SECRETS_FILE_NAMES)))
        if name in found:
            raise Stop("--secrets %s, line %d: %s is given twice" % (path, no, name))
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        if os.environ.get(name):
            raise Stop("%s is set both in this terminal and in %s: unset %s here, or remove its line" % (name, path, name))
        found[name] = value
    SECRETS_PATH[0] = path
    FILE_SECRETS.clear()
    FILE_SECRETS.update({n: v for n, v in found.items() if v})
    where = os.path.realpath(path)
    if where == REPO or where.startswith(REPO + os.sep):
        say("WARNING: %s is inside the bundle folder: keep it outside (for example ~/cold.env), so it is never packed or "
            "copied with the bundle." % path)
    if st.st_mode & 0o077:
        say("WARNING: %s can be read by others: chmod 600 %s" % (path, path))
    say("Secrets from %s: %s (read here, never exported; each script gets only its own)."
        % (path, ", ".join(sorted(FILE_SECRETS)) or "none set"))


def book_lookup(book, name, place, kind):
    item = book["entries"].get(name, {}).get(place, {}).get(kind)
    return item["address"] if item else None


def book_find(book, place, kind, address):
    for name, places in sorted(book["entries"].items()):
        item = places.get(place, {}).get(kind)
        if item and item["address"] == address:
            return name
    return None


def book_add(book, name, place, kind, address, source):
    """A new book with `address` under `name` (the old one unchanged). Never replaces an address: remove it first."""
    have = book_lookup(book, name, place, kind)
    if have == address:
        return book
    if have:
        raise Stop("%s already has a different %s %s address (%s). Remove it first: address-remove %s --network %s"
                   % (name, place, kind, have, name, place.split("-", 1)[1]))
    other = book_find(book, place, kind, address)
    if other:
        raise Stop("that address is already in the address book as %s" % other)
    new = json.loads(json.dumps(book))
    new["entries"].setdefault(name, {}).setdefault(place, {})[kind] = {
        "address": address, "added": time.strftime("%Y-%m-%d"), "from": source}
    return new


def book_remove(book, name, network=None):
    new = json.loads(json.dumps(book))
    places = new["entries"].get(name)
    if places is None:
        return book
    if network:
        for place in [p for p in places if p.endswith("-" + network)]:
            del places[place]
        if places:
            return new if new != book else book
    del new["entries"][name]
    return new


def last_line(text):
    """Why a script stopped (optical_link.reason): its error message, not Node's version line."""
    return ol.reason(text)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Cold side of the optical link: start a goal with the hot machine.")
    sub = ap.add_subparsers(dest="goal", required=True)
    for name in ("status", "transfer", "shielded", "wrap", "redeem"):
        p = sub.add_parser(name, usage="%%(prog)s [options] %s" % {
            "transfer": "(<recipient> | --to-from-hot) <amount>", "shielded": "(<recipient> | --to-from-hot) <amount> --token <64 hex>",
            "wrap": "<amount>", "redeem": "<amount> [--to <recipient> | --to-from-hot]", "status": ""}[name])
        p.add_argument("--port", help="the USB serial adapter (default: the only one plugged in)")
        if name in ("wrap", "redeem"):
            p.add_argument("amount", help="wrap: STAR of NIGHT to lock; redeem: wNIGHT's smallest unit (paid out as STAR)")
        if name == "redeem":
            p.add_argument("--to", help="unshielded mn_addr_... or a name in the address book, for the NIGHT (default: this wallet's own)")
        if name in ("transfer", "shielded"):
            p.add_argument("args", nargs="+", metavar="recipient amount",
                           help="recipient: an address or a name in the address book (left out with --to-from-hot); "
                                "amount: in STAR (1 NIGHT = 1,000,000 STAR), or the token's smallest unit")
            p.add_argument("--token", required=name == "shielded",
                           help="64-hex token type (transfer: default NIGHT; shielded: required, for wNIGHT its color)")
        if name in ("transfer", "shielded", "redeem"):
            p.add_argument("--to-from-hot", action="store_true",
                           help="the hot machine proposes the recipient; a new one is compared by you and named or used once")
        p.add_argument("--baud", type=int, default=38400, help="the same on both sides (default 38400, the speed every run over light used)")
        p.add_argument("--public", default="cold-public.json")
    p = sub.add_parser("ada", usage="%(prog)s [options] <recipient> <amount> [--message <text> [--encrypt]] [--network mainnet]",
                       help="an ADA transfer on Cardano preprod or mainnet (COLD_CARDANO_MNEMONIC)")
    p.add_argument("recipient", help="addr_test1.../addr1..., a Byron Ddz.../Ae2..., or a name in the address book with a Cardano address of the network")
    p.add_argument("--network", default="preprod", choices=("preprod", "mainnet"), help="Cardano preprod (default) or mainnet (needs ALLOW_MAINNET=1)")
    p.add_argument("amount", help="in ADA, at least 1, up to 6 decimals")
    p.add_argument("--message", help="the transaction's CIP-20 message (public and permanent; at most 1024 bytes)")
    p.add_argument("--encrypt", action="store_true", help="encrypt the message here (CIP-83) under a passphrase you type; the recipient needs it")
    p.add_argument("--port", help="the USB serial adapter (default: the only one plugged in)")
    p.add_argument("--baud", type=int, default=38400, help="the same on both sides (default 38400, the speed every run over light used)")
    p.add_argument("--public", default="cold-public.json")
    bridge_usage = {"lock": "<size> [--to <mn_shield-addr... or name>]", "mint": "", "burn": "<size> <Cardano address or name>",
                    "payout": "", "mark-paid": "", "settle": "[--max-payouts n]",
                    "tranche-pay": "[--count n] [--first min] [--last min] [--gap min] [--valid-min min]"}
    for name, usage in bridge_usage.items():
        p = sub.add_parser(name, usage="%%(prog)s [options] %s" % usage, help="the bridge (run in the cold bridge folder)")
        if name in ("lock", "burn"):
            p.add_argument("size", help="one of the bridge's fixed sizes, in whole units (1, 10 or 100 for tUSDM; see bridge-config.json)")
        if name == "lock":
            p.add_argument("--to", help="the Midnight shielded address to mint to, on the bridge's network (default: this wallet's own, from COLD_MNEMONIC)")
        if name == "burn":
            p.add_argument("recipient", help="the Cardano address to be paid, on the bridge's network, or a name in the address book")
        if name == "settle":
            p.add_argument("--max-payouts", type=int, help="pay at most this many burns this round, chosen at random (default: all)")
        if name == "tranche-pay":
            p.add_argument("--count", type=int, help="at most this many burns, chosen at random (default: all waiting, up to 20)")
            p.add_argument("--first", type=int, help="the earliest opening, in minutes from now (default 30)")
            p.add_argument("--last", type=int, help="the latest opening, in minutes from now (default 2880, two days; at most 30 days)")
            p.add_argument("--gap", type=int, help="minutes at least between two openings (default 20)")
            p.add_argument("--valid-min", type=int, help="the shortest a payout stays valid after it opens, in minutes (default 360); each gets its own length up to twice that, at most 24 h")
        p.add_argument("--port", help="the USB serial adapter (default: the only one plugged in)")
        p.add_argument("--baud", type=int, default=38400, help="the same on both sides (default 38400, the speed every run over light used)")
        p.add_argument("--public", default="cold-public.json")
    for name in ("address-add", "address-list", "address-remove"):
        p = sub.add_parser(name)
        if name != "address-list":
            p.add_argument("name")
        if name == "address-add":
            p.add_argument("address", nargs="?", help="left out: every address of the phrase in RECIPIENT_MNEMONIC")
        p.add_argument("--network", choices=ad.NETWORKS,
                       help="address-add: required with an address (it must agree); with RECIPIENT_MNEMONIC and no address, "
                            "only this network (default: preview, preprod and mainnet). Otherwise: only this network")
    for p in sub.choices.values():
        p.add_argument("--secrets", metavar="FILE",
                       help="read the phrases from this file (NAME=value lines) instead of the environment; nothing is exported")
        p.add_argument("--book", default=BOOK, help="the sealed address book (default: %s here)" % BOOK)
        p.add_argument("--node", default="node", help="path to Node 22")
        p.add_argument("--dist", default=None, help="folder with the built scripts (default: dist/ next to tools/)")
    a = ap.parse_args(argv)
    if a.secrets:
        try:
            load_secrets(a.secrets)
        except Stop as e:
            print("STOPPED: %s" % e)
            return 1
    if a.goal.startswith("address-"):
        cold = Cold(None, node=a.node, dist=a.dist, book=a.book)
        try:
            if a.goal == "address-add":
                cold.address_add(a.name, a.address, a.network)
            elif a.goal == "address-list":
                cold.address_list(a.network)
            else:
                cold.address_remove(a.name, a.network)
            return 0
        except Stop as e:
            print("STOPPED: %s" % e)
            return 1
    if a.goal in ("transfer", "shielded"):
        if len(a.args) != (1 if a.to_from_hot else 2):
            ap.error("%s takes %s" % (a.goal, "only the amount with --to-from-hot" if a.to_from_hot else "a recipient and an amount"))
        a.recipient, a.amount = (None, a.args[0]) if a.to_from_hot else a.args
    if a.goal == "redeem" and a.to and a.to_from_hot:
        ap.error("redeem takes --to or --to-from-hot, not both")
    if a.baud not in ol.BAUDS:
        raise SystemExit("--baud must be one of %s." % ", ".join(map(str, sorted(ol.BAUDS))))
    fd = ol.open_port(ol.choose_port(a.port), a.baud, True)
    link = ol.Link(fd, a.baud, "cold", log=lambda t: print("  link: " + t), on_event=lambda c, t: cold.on_event(c, t))
    cold = Cold(link, a.public, a.node, a.dist, book=a.book)
    try:
        if a.goal == "status":
            cold.guarded(cold.status)
        elif a.goal == "transfer":
            cold.guarded(cold.transfer, a.recipient, a.amount, a.token)
        elif a.goal == "shielded":
            cold.guarded(cold.shielded, a.recipient, a.amount, a.token)
        elif a.goal == "wrap":
            cold.guarded(cold.wrap, a.amount)
        elif a.goal == "ada":
            cold.guarded(cold.ada, a.recipient, a.amount, a.message, a.network, a.encrypt)
        elif a.goal == "lock":
            cold.guarded(cold.lock, a.size, a.to)
        elif a.goal == "mint":
            cold.guarded(cold.mint)
        elif a.goal == "burn":
            cold.guarded(cold.burn, a.size, a.recipient)
        elif a.goal == "payout":
            cold.guarded(cold.payout)
        elif a.goal == "mark-paid":
            cold.guarded(cold.mark_paid)
        elif a.goal == "settle":
            cold.guarded(cold.settle, a.max_payouts)
        elif a.goal == "tranche-pay":
            cold.guarded(cold.tranche_pay, [("count", a.count), ("first", a.first), ("last", a.last), ("gap", a.gap), ("valid-min", a.valid_min)])
        else:
            cold.guarded(cold.redeem, a.amount, a.to, a.to_from_hot)
        print("Done. Files in %s" % cold.folder)
        return 0
    except (Stop, of.FileError, ol.LinkError) as e:
        print("STOPPED: %s" % cold.stopped(e))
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
