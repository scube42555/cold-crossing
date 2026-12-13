"""Tests for tools/hot_server.py. Run: npm run test:server  (python3 -m unittest discover -s tests-hot)

No wallet and no network: the scripts are the stand-ins in tests-hot/fake-dist, which ask the same question as
sponsor-submit. Needs Node on the PATH to run them. The sponsor "secret" set here is a made-up marker.
"""
import http.client
import json
import os
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "tools"))
import hot_server  # noqa: E402

FAKE_DIST = os.path.join(HERE, "fake-dist")
SPONSOR_ADDRESS = "mn_addr_preprod1rwkswmczy5przerxkwn5anxtgjge40a5m6cputamv9styeplzx3q222lwj"
MARKER = "marker-not-a-real-phrase-7f3a"
ADDRESS = "mn_addr_preprod1" + "q" * 52
PUBLIC = {"sdk": 2, "network": "preprod", "address": ADDRESS,
          "publicKey": {"publicKey": {"tag": "schnorr", "value": "ab" * 32}, "addressHex": "cd" * 32, "address": ADDRESS}}
TX = "0a1b2c" * 40


class ChecksTest(unittest.TestCase):
    def test_cold_public_accepted_and_rewritten_in_the_cold_layout(self):
        out = hot_server.check_cold_public(json.dumps(PUBLIC), "preprod")
        self.assertEqual(out, json.dumps(PUBLIC, indent=2))

    def test_cold_public_refusals(self):
        def bad(change, network="preprod"):
            d = json.loads(json.dumps(PUBLIC))
            change(d)
            with self.assertRaises(hot_server.Refuse):
                hot_server.check_cold_public(json.dumps(d), network)

        bad(lambda d: None, network="preview")  # made for another network
        bad(lambda d: d.update(network="mainnet"))
        bad(lambda d: d.update(sdk=1))
        bad(lambda d: d.update(extra=1))
        bad(lambda d: d.pop("publicKey"))
        bad(lambda d: d.update(address="mn_addr1" + "q" * 52))  # a mainnet address in a preprod file
        bad(lambda d: d["publicKey"].update(address="mn_addr_preprod1" + "p" * 52))
        bad(lambda d: d["publicKey"].update(publicKey="ab" * 32))  # a bare string, not the ledger's key object
        bad(lambda d: d["publicKey"]["publicKey"].update(value="zz" * 32))
        bad(lambda d: d["publicKey"]["publicKey"].update(tag="ecdsa"))
        bad(lambda d: d["publicKey"]["publicKey"].update(secret="x"))
        bad(lambda d: d["publicKey"].update(secret="x"))
        for text in ("", "[]", "not json", '"text"'):
            with self.assertRaises(hot_server.Refuse):
                hot_server.check_cold_public(text, "preprod")

    def test_tx_hex(self):
        self.assertEqual(hot_server.check_tx_hex(TX), TX)
        self.assertEqual(hot_server.check_tx_hex(TX + "\n"), TX + "\n")  # kept as received, so the SHA-256 matches
        for text in ("", "abc", "0A1B", "zz", TX + "\n\n", " " + TX, TX + "; rm -rf"):
            with self.assertRaises(hot_server.Refuse):
                hot_server.check_tx_hex(text)

    def test_clean_strips_colours_bells_and_carriage_returns(self):
        self.assertEqual(hot_server.clean("\x07\x1b[32mok\x1b[0m\r\nnext\ttab"), "ok\nnext\ttab")


class ServerBase(unittest.TestCase):
    """A running server on a temporary folder, and helpers to talk to it. No tests of its own."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.page = os.path.join(self.dir, "page.html")
        with open(self.page, "w") as f:
            f.write("<!doctype html><title>test page</title>")
        self.saved_env = dict(os.environ)
        os.environ["SPONSOR_MNEMONIC"] = MARKER
        os.environ.pop("BLOCKFROST_PROJECT_ID", None)
        os.environ.pop("FAKE_WATCH_MS", None)
        self.hot = hot_server.Hot(self.dir, "preprod", "node", FAKE_DIST)
        self.srv, self.token = hot_server.make_server(self.hot, 0, self.page)
        self.port = self.srv.server_address[1]
        # Port 0 let the system choose; the handler must check against the real one.
        self.srv.RequestHandlerClass = hot_server.make_handler(self.hot, self.token, self.port, self.page)
        import threading
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.hot.close()
        self.srv.shutdown()
        self.srv.server_close()
        os.environ.clear()
        os.environ.update(self.saved_env)
        self.tmp.cleanup()

    def request(self, method, path, body=None, headers=None):
        base = {"Host": "127.0.0.1:%d" % self.port, "Origin": "http://127.0.0.1:%d" % self.port,
                "X-Hot-Token": self.token, "Content-Type": "application/json"}
        base.update(headers or {})
        base = {k: v for k, v in base.items() if v is not None}
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        conn.putrequest(method, path, skip_host=True)
        data = json.dumps(body if body is not None else {}).encode() if method == "POST" else b""
        for k, v in base.items():
            conn.putheader(k, v)
        conn.putheader("Content-Length", str(len(data)))
        conn.endheaders(data)
        res = conn.getresponse()
        raw = res.read()
        conn.close()
        return res, raw

    def api(self, name, body=None, expect=200):
        res, raw = self.request("POST", "/api/" + name, body)
        self.assertEqual(res.status, expect, raw)
        return json.loads(raw)

    def wait_job(self, test, what, seconds=20):
        end = time.time() + seconds
        while time.time() < end:
            job = self.api("job", {"since": 0})["job"]
            if test(job):
                return job
            time.sleep(0.05)
        self.fail("timed out waiting for " + what)

    def put_files(self):
        self.api("put", {"name": "cold-public.json", "text": json.dumps(PUBLIC)})
        self.api("put", {"name": "tx.hex", "text": TX})

class ServerTest(ServerBase):
    # ---------- who may talk to it

    def test_page_is_served_with_a_policy_that_allows_only_this_server(self):
        res, raw = self.request("GET", "/")
        self.assertEqual(res.status, 200)
        self.assertIn(b"test page", raw)
        csp = res.getheader("Content-Security-Policy")
        self.assertIn("default-src 'none'", csp)
        self.assertIn("connect-src 'self'", csp)
        self.assertEqual(self.request("GET", "/other")[0].status, 404)

    def test_other_hosts_origins_and_tokens_are_refused(self):
        for headers in ({"Host": "evil.example:%d" % self.port}, {"Host": "127.0.0.1"},
                        {"Origin": "http://evil.example"}, {"Origin": None}, {"Origin": "null"},
                        {"X-Hot-Token": "0" * 32}, {"X-Hot-Token": None}):
            res, raw = self.request("POST", "/api/state", {}, headers)
            self.assertEqual(res.status, 403, headers)
        self.assertEqual(self.request("GET", "/", headers={"Host": "evil.example"})[0].status, 403)
        self.assertEqual(self.request("POST", "/api/nothing", {})[0].status, 404)
        # localhost is the same machine and is accepted
        ok = {"Host": "localhost:%d" % self.port, "Origin": "http://localhost:%d" % self.port}
        self.assertEqual(self.request("POST", "/api/state", {}, ok)[0].status, 200)

    def test_bad_bodies_are_refused(self):
        for raw_body in (b"[1,2]", b"not json"):
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
            conn.request("POST", "/api/state", raw_body, {"Origin": "http://127.0.0.1:%d" % self.port,
                                                           "X-Hot-Token": self.token})
            self.assertEqual(conn.getresponse().status, 400)
            conn.close()
        self.api("put", {"name": "tx.hex", "text": "ab" * 130_000}, expect=400)

    # ---------- state and files

    def test_state_says_whether_secrets_are_set_and_never_what_they_are(self):
        res, raw = self.request("POST", "/api/state", {})
        state = json.loads(raw)
        self.assertEqual(state["network"], "preprod")
        self.assertEqual(state["env"], {"sponsorSecret": True, "blockfrost": False, "needsBlockfrost": True,
                                        "proofServerSet": bool(os.environ.get("PROOF_SERVER_URL")),
                                        "allowMainnet": os.environ.get("ALLOW_MAINNET") == "1"})
        self.assertNotIn(MARKER.encode(), raw)
        self.assertTrue(state["built"])
        self.assertEqual(state["files"], {"cold-public.json": None, "cold-unshielded.snapshot.json": None, "tx.hex": None,
                                          "cold-zswap.feed.json": None, "cold-contract.feed.json": None})
        self.assertEqual(state["sponsorStates"], [])
        self.assertEqual(state["sponsorAddress"], SPONSOR_ADDRESS)  # from `sponsor-sync --address`, offline
        self.assertIsNone(state["sponsorAddressNote"])

    def test_the_sponsor_address_is_only_taken_from_a_well_formed_answer_for_this_network(self):
        os.environ.pop("SPONSOR_MNEMONIC")
        self.assertEqual(self.api("state", {})["sponsorAddress"], None)
        self.assertIn("not set", self.api("state", {})["sponsorAddressNote"])
        os.environ["SPONSOR_MNEMONIC"] = MARKER
        for out in ("mn_addr1" + "q" * 52, "mn_addr_preview1" + "q" * 52, "junk", ""):
            dist = os.path.join(self.dir, "dist-" + str(len(os.listdir(self.dir))))
            os.mkdir(dist)
            with open(os.path.join(dist, "sponsor-sync.js"), "w") as f:
                f.write("console.log(%s);\n" % json.dumps(out))
            hot = hot_server.Hot(self.dir, "preprod", "node", dist)
            address, note = hot.sponsor_address()
            self.assertIsNone(address, out)
            self.assertIn("could not derive", note)

    def test_saved_sponsor_states_are_listed_by_name_and_age_only(self):
        name = "wallet-state-%s.json" % SPONSOR_ADDRESS
        with open(os.path.join(self.dir, name), "w") as f:
            f.write(MARKER)
        with open(os.path.join(self.dir, "wallet-state-x.json"), "w") as f:
            f.write("{}")
        res, raw = self.request("POST", "/api/state", {})
        states = json.loads(raw)["sponsorStates"]
        self.assertEqual([s["address"] for s in states], [SPONSOR_ADDRESS])
        self.assertIsInstance(states[0]["mtime"], int)
        self.assertNotIn(MARKER.encode(), raw)  # the file is never opened

    def test_saved_sponsor_states_in_the_state_folder_are_listed_once(self):
        state_dir = os.path.join(self.dir, ".wallet-state")
        os.mkdir(state_dir)
        with open(os.path.join(state_dir, "preprod-%s.json" % SPONSOR_ADDRESS), "w") as f:
            f.write(MARKER)
        old = os.path.join(self.dir, "wallet-state-%s.json" % SPONSOR_ADDRESS)
        with open(old, "w") as f:
            f.write(MARKER)
        os.utime(old, (1_000_000, 1_000_000))
        with open(os.path.join(state_dir, "dust-fork-preprod-example.json"), "w") as f:
            f.write("{}")
        res, raw = self.request("POST", "/api/state", {})
        states = json.loads(raw)["sponsorStates"]
        self.assertEqual([s["address"] for s in states], [SPONSOR_ADDRESS])
        self.assertGreater(states[0]["mtime"], 1_000_000)  # the newer file's age
        self.assertNotIn(MARKER.encode(), raw)

    def test_put_checks_and_writes_private_files(self):
        self.api("put", {"name": "cold-public.json", "text": json.dumps(dict(PUBLIC, network="preview"))}, expect=400)
        self.api("put", {"name": "tx.hex", "text": "not hex"}, expect=400)
        for name in ("cold-unshielded.snapshot.json", "../x", "wallet-state-a.json", ".env", None):
            self.api("put", {"name": name, "text": TX}, expect=400)
        self.assertEqual(os.listdir(self.dir), ["page.html"])
        self.put_files()
        with open(os.path.join(self.dir, "tx.hex")) as f:
            self.assertEqual(f.read(), TX)
        self.assertEqual(os.stat(os.path.join(self.dir, "tx.hex")).st_mode & 0o777, 0o600)
        got = self.api("get", {"name": "tx.hex"})
        self.assertEqual(got["text"], TX)
        self.api("get", {"name": "cold-unshielded.snapshot.json"}, expect=400)  # not there yet
        self.api("get", {"name": "wallet-state-a.json"}, expect=400)
        self.api("get", {"name": "../tools/hot_server.py"}, expect=400)

    def test_inspect_runs_the_inspect_script_with_fixed_file_names(self):
        out = self.api("inspect", {"argv": ["--evil"], "name": "other.json"})
        self.assertEqual(out["argv"], ["cold-public.json", "cold-unshielded.snapshot.json", "tx.hex"])
        self.assertEqual(out["network"], "preprod")

    # ---------- scripts

    def test_watch_runs_hot_watch_with_fixed_arguments(self):
        self.api("run", {"job": "watch"}, expect=400)  # no cold-public.json yet
        self.put_files()
        self.api("run", {"job": "watch", "argv": ["--no-probe"], "env": {"X": "1"}})
        job = self.wait_job(lambda j: not j["running"], "hot-watch to end")
        self.assertEqual(job["rc"], 0)
        self.assertIn('ARGS ["cold-public.json","cold-unshielded.snapshot.json"]', job["log"])
        self.assertIn("Network: preprod", job["log"])
        self.assertIn(ADDRESS, job["log"])

    def test_sync_runs_sponsor_sync_with_no_arguments_and_needs_the_secret(self):
        self.api("run", {"job": "sync", "argv": ["--evil"], "env": {"X": "1"}})
        job = self.wait_job(lambda j: not j["running"], "sponsor-sync to end")
        self.assertEqual(job["rc"], 0)
        self.assertEqual(job["kind"], "sync")
        self.assertIn("ARGS []", job["log"])
        self.assertIn("Network:  preprod", job["log"])
        self.assertEqual([s["address"] for s in self.api("state", {})["sponsorStates"]], [SPONSOR_ADDRESS])
        os.environ.pop("SPONSOR_MNEMONIC", None)
        self.api("run", {"job": "sync"}, expect=400)

    def test_feeds_run_with_fixed_arguments_and_their_files_can_be_read(self):
        os.environ["COLD_TX_LIST"] = "elsewhere.txt"  # the server's file names win over the terminal's settings
        os.environ["FEED_FILE"] = "elsewhere.json"
        hot = hot_server.Hot(self.dir, "preprod", "node", FAKE_DIST)
        self.srv.RequestHandlerClass = hot_server.make_handler(hot, self.token, self.port, self.page)
        self.hot.close()
        self.hot = hot
        self.assertIsNone(self.api("state", {})["txList"])
        with open(os.path.join(self.dir, "cold-shielded-txs.txt"), "w") as f:
            f.write("# cold wnight deposit\n" + "ab" * 32 + "\n\n" + "cd" * 32 + "\n")
        state = self.api("state", {})
        self.assertEqual(state["txList"], 2)
        self.assertTrue(state["feedsBuilt"])
        self.api("run", {"job": "zswapfeed", "argv": ["--list", "x"], "env": {"X": "1"}})
        job = self.wait_job(lambda j: not j["running"], "hot-zswap-feed to end")
        self.assertEqual(job["rc"], 0)
        self.assertIn('ARGS ["--list","cold-shielded-txs.txt","--out","cold-zswap.feed.json"]', job["log"])
        self.assertIn("ENV COLD_TX_LIST= FEED_FILE=", job["log"])
        self.api("run", {"job": "contractfeed", "argv": ["ff" * 32]})
        job = self.wait_job(lambda j: not j["running"], "hot-contract-feed to end")
        self.assertEqual(job["rc"], 0)
        self.assertIn("ARGS []", job["log"])
        files = self.api("state", {})["files"]
        self.assertIsNotNone(files["cold-zswap.feed.json"])
        self.assertIsNotNone(files["cold-contract.feed.json"])
        self.assertIn("midnight-zswap-feed", self.api("get", {"name": "cold-zswap.feed.json"})["text"])
        self.assertIn("wnight-contract-feed", self.api("get", {"name": "cold-contract.feed.json"})["text"])
        self.api("put", {"name": "cold-zswap.feed.json", "text": "{}"}, expect=400)  # only the scripts write feeds

    def test_a_redeem_sized_tx_hex_is_accepted(self):
        big = "ab" * 30_000  # a wnight redeem's tx.hex is about 55,000 characters
        self.assertEqual(self.api("put", {"name": "tx.hex", "text": big})["saved"], "tx.hex")
        self.api("put", {"name": "tx.hex", "text": "ab" * 200_000}, expect=400)

    def test_only_one_script_at_a_time_and_no_file_changes_meanwhile(self):
        self.put_files()
        self.hot.env["FAKE_WATCH_MS"] = "5000"
        self.api("run", {"job": "watch"})
        self.api("run", {"job": "watch"}, expect=400)
        self.api("run", {"job": "submit"}, expect=400)
        self.api("put", {"name": "tx.hex", "text": TX}, expect=400)
        self.api("confirm", {"confirm": "SUBMIT"}, expect=400)  # that script asks nothing
        self.api("cancel")
        job = self.wait_job(lambda j: not j["running"], "hot-watch to stop")
        self.assertNotEqual(job["rc"], 0)
        self.api("cancel", expect=400)
        self.api("run", {"job": "unknown"}, expect=400)

    def test_submit_waits_for_a_typed_submit_bound_to_the_tx_it_started_with(self):
        self.api("run", {"job": "submit"}, expect=400)  # no tx.hex yet
        self.put_files()
        started = self.api("run", {"job": "submit"})
        self.assertFalse(started["dryRun"])
        job = self.wait_job(lambda j: j["prompt"], "the SUBMIT question")
        self.assertIn('ARGS ["tx.hex"]', job["log"])
        self.assertIn("Sponsor secret in the environment: yes", job["log"])  # inherited, not sent by anyone
        self.assertNotIn(MARKER, json.dumps(job))
        self.assertIn("Synced in 1 s.\n", job["log"])  # colour codes, the bell and \r are gone
        self.assertTrue(job["log"].rstrip().endswith("Type SUBMIT to continue:"))
        sha = job["txSha"]
        self.assertEqual(len(sha), 64)
        for confirm in ("", "submit", "SUBMIT ", "YES", None):
            self.api("confirm", {"confirm": confirm, "txSha": sha}, expect=400)
        self.api("confirm", {"confirm": "SUBMIT", "txSha": "0" * 64}, expect=400)
        self.api("confirm", {"confirm": "SUBMIT"}, expect=400)
        self.assertTrue(self.api("job", {"since": 0})["job"]["prompt"])  # still waiting: nothing was typed for it
        self.hot.job.proc.poll()
        self.api("confirm", {"confirm": "SUBMIT", "txSha": sha})
        self.api("confirm", {"confirm": "SUBMIT", "txSha": sha}, expect=400)  # once only
        job = self.wait_job(lambda j: not j["running"], "sponsor-submit to end")
        self.assertEqual(job["rc"], 0)
        self.assertEqual(job["answered"], "SUBMIT")
        self.assertIn("Submitted transaction 00" + "ab" * 32, job["log"])

    def test_cancel_at_the_question_answers_no(self):
        self.put_files()
        self.api("run", {"job": "submit", "dryRun": True})
        job = self.wait_job(lambda j: j["prompt"], "the SUBMIT question")
        self.assertIn('ARGS ["tx.hex","--dry-run"]', job["log"])
        self.assertIn("(dry run, no submission)", job["log"])
        self.api("cancel")
        job = self.wait_job(lambda j: not j["running"], "sponsor-submit to end")
        self.assertEqual(job["rc"], 1)
        self.assertIn("Cancelled. Nothing was balanced or locked.", job["log"])
        self.assertFalse(os.path.exists(os.path.join(self.dir, "fake-submitted")))

    def test_dry_run_must_be_asked_for_exactly(self):
        self.put_files()
        started = self.api("run", {"job": "submit", "dryRun": "false"})  # not the boolean true: a real run
        self.assertFalse(started["dryRun"])
        self.api("cancel")

    def test_no_cancel_once_submit_was_given(self):
        self.put_files()
        self.hot.env["FAKE_SUBMIT_MS"] = "1500"
        self.api("run", {"job": "submit"})
        job = self.wait_job(lambda j: j["prompt"], "the SUBMIT question")
        self.api("confirm", {"confirm": "SUBMIT", "txSha": job["txSha"]})
        self.api("cancel", expect=400)
        job = self.wait_job(lambda j: not j["running"], "sponsor-submit to end")
        self.assertEqual(job["rc"], 0)

    def test_log_is_read_in_pieces(self):
        self.put_files()
        self.api("run", {"job": "watch"})
        job = self.wait_job(lambda j: not j["running"], "hot-watch to end")
        rest = self.api("job", {"since": 10})["job"]
        self.assertEqual(rest["log"], job["log"][10:])
        self.assertEqual(self.api("job", {"since": job["next"]})["job"]["log"], "")
        self.api("job", {"since": -1}, expect=400)

    def test_settings_that_would_move_the_files_are_not_passed_on(self):
        os.environ["SNAPSHOT_FILE"] = "/tmp/elsewhere.json"
        os.environ["MIDNIGHT_NETWORK"] = "preview"
        hot = hot_server.Hot(self.dir, "preprod", "node", FAKE_DIST)
        self.assertNotIn("SNAPSHOT_FILE", hot.env)
        self.assertEqual(hot.env["MIDNIGHT_NETWORK"], "preprod")
        self.assertEqual(hot.env["SPONSOR_MNEMONIC"], MARKER)


if __name__ == "__main__":
    unittest.main()


# ---------------------------------------------------------------------- the bridge (--bridge)

BRIDGE_CONFIG = {
    "kind": "bridge-config", "version": 1,
    "cardano": {"network": "preprod", "asset": "e6" * 28 + "0014df10745553444d", "lockAddress": "addr_test1w" + "p" * 52,
                "lockScriptHex": "8201", "hotShareKeyHashHex": "aa" * 28, "coldShareKeyHashHex": "bb" * 28},
    "midnight": {"network": "preview", "contractAddress": "f6" * 32, "tokenColorHex": "af" * 32},
    "operator": {"commitmentHex": "11" * 32, "encryptionPublicKeyHex": "22" * 32},
    "cardanoAssetIdHex": "33" * 32, "sizes": ["1000000", "10000000", "100000000"],
}
CARDANO_ADDR = "addr_test1q" + "z" * 100
SHIELDED = "mn_shield-addr_preview1" + "q" * 140
HOT_MARKER = "hot-share-marker-not-a-phrase-41"
WITNESS = {"kind": "cardano-witness", "version": 1, "network": "preprod", "bodyHashHex": "ee" * 32, "witnessHex": "8258" + "ab" * 100}
PAYOUT = {"kind": "bridge-payout", "version": 1, "burnIdHex": "e6" * 32, "destination": CARDANO_ADDR, "amount": "1000000",
          "txHex": "84a4" + "00" * 60, "bodyHashHex": "af" * 32, "coldWitnessHex": "8258" + "cd" * 100}


class BridgeServerTest(ServerBase):
    """The same server with --bridge, in a bridge folder on Midnight preview."""

    def setUp(self):
        super().setUp()
        self.hot.close()
        with open(os.path.join(self.dir, "bridge-config.json"), "w") as f:
            json.dump(BRIDGE_CONFIG, f)
        os.environ["BRIDGE_HOT_MNEMONIC"] = HOT_MARKER
        os.environ["DEMETER_CARDANO_PREPROD_URL"] = "https://example.invalid"
        os.environ["DEMETER_CARDANO_PREPROD_KEY"] = "demeter-marker-not-a-key"
        self.hot = hot_server.Hot(self.dir, "preview", "node", FAKE_DIST, bridge=True)
        self.srv.RequestHandlerClass = hot_server.make_handler(self.hot, self.token, self.port, self.page)

    def test_bridge_state_says_whether_settings_are_set_and_never_what_they_are(self):
        state = self.api("state")
        b = state["bridge"]
        self.assertEqual(state["network"], "preview")
        self.assertEqual(b["config"]["lockAddress"], BRIDGE_CONFIG["cardano"]["lockAddress"])
        self.assertEqual(b["config"]["contractAddress"], "f6" * 32)
        self.assertEqual(b["env"], {"demeter": True, "hotShare": True})
        text = json.dumps(state)
        for secret in (HOT_MARKER, "demeter-marker-not-a-key", MARKER):
            self.assertNotIn(secret, text)

    def test_bridge_files_are_checked_before_they_are_written(self):
        self.api("put", {"name": "cardano-witness.json", "text": json.dumps(WITNESS)})
        self.api("put", {"name": "bridge-payout.json", "text": json.dumps(PAYOUT)})
        for name, bad in (("cardano-witness.json", dict(WITNESS, network="mainnet")),
                          ("cardano-witness.json", dict(WITNESS, bodyHashHex="xyz")),
                          ("bridge-payout.json", dict(PAYOUT, destination="addr1mainnet")),
                          ("bridge-payout.json", dict(PAYOUT, amount="-5"))):
            self.api("put", {"name": name, "text": json.dumps(bad)}, expect=400)
        self.api("put", {"name": "bridge-payout.json", "text": "not json"}, expect=400)
        self.api("put", {"name": "bridge-config.json", "text": json.dumps(BRIDGE_CONFIG)}, expect=400)  # never replaced from the page
        mode = os.stat(os.path.join(self.dir, "bridge-payout.json")).st_mode & 0o777
        self.assertEqual(mode, 0o600)

    def test_the_relay_runs_with_fixed_arguments_and_its_files_can_be_read(self):
        self.api("run", {"job": "bridgerelay", "args": ["--evil"]})
        job = self.wait_job(lambda j: not j["running"], "the relay")
        self.assertEqual(job["rc"], 0)
        self.assertIn('ARGS ["--config","bridge-config.json"]', job["log"])
        self.assertIn("Network: preview", job["log"])
        self.assertIn("Hot share in the environment: yes", job["log"])
        self.assertNotIn(HOT_MARKER, json.dumps(job))
        for name in ("bridge-pending.json", "bridge-payout-input.json", "bridge-config.json"):
            self.assertIn('"kind"', self.api("get", {"name": name})["text"])
        self.api("get", {"name": ".env"}, expect=400)

    def test_a_lock_takes_three_checked_fields_and_nothing_else(self):
        good = {"job": "bridgelock", "from": CARDANO_ADDR, "size": "10", "toShielded": SHIELDED}
        for bad in (dict(good, **{"from": "addr1qmainnet" + "z" * 60}), dict(good, size="5"), dict(good, size=10),
                    dict(good, toShielded="mn_shield-addr_preprod1" + "q" * 140), dict(good, **{"from": CARDANO_ADDR + " --out x"})):
            self.api("run", bad, expect=400)
        self.api("run", dict(good, extra="--out /tmp/x"))
        job = self.wait_job(lambda j: not j["running"], "the lock build")
        self.assertEqual(job["rc"], 0)
        self.assertIn(json.dumps(["--from", CARDANO_ADDR, "--size", "10", "--to-shielded", SHIELDED, "--config", "bridge-config.json",
                                  "--out", "cardano-unsigned.json"], separators=(",", ":")), job["log"])
        self.assertIn("cardano-unsigned", self.api("get", {"name": "cardano-unsigned.json"})["text"])

    def test_cardano_submit_waits_for_a_typed_submit_bound_to_the_files_it_started_with(self):
        self.api("run", {"job": "cardanosubmit"}, expect=400)  # nothing to submit yet
        self.api("run", {"job": "bridgelock", "from": CARDANO_ADDR, "size": "1", "toShielded": SHIELDED})
        self.wait_job(lambda j: not j["running"], "the lock build")
        self.api("put", {"name": "cardano-witness.json", "text": json.dumps(WITNESS)})
        self.api("run", {"job": "cardanosubmit"})
        job = self.wait_job(lambda j: j["prompt"], "the SUBMIT question")
        self.assertTrue(job["log"].rstrip().endswith("Type SUBMIT:"))
        self.assertIn('ARGS ["cardano-unsigned.json","cardano-witness.json"]', job["log"])
        self.api("confirm", {"confirm": "SUBMIT", "txSha": "0" * 64}, expect=400)
        self.api("confirm", {"confirm": "SUBMIT", "txSha": job["txSha"]})
        job = self.wait_job(lambda j: not j["running"], "cardano-submit to end")
        self.assertEqual(job["rc"], 0)
        self.assertTrue(os.path.exists(os.path.join(self.dir, "fake-cardano-submitted")))

    def test_payout_submit_waits_for_a_typed_submit_and_cancel_answers_no(self):
        self.api("run", {"job": "payoutsubmit"}, expect=400)  # no bridge-payout.json yet
        self.api("put", {"name": "bridge-payout.json", "text": json.dumps(PAYOUT)})
        self.api("run", {"job": "payoutsubmit"})
        job = self.wait_job(lambda j: j["prompt"], "the SUBMIT question")
        self.assertIn('ARGS ["bridge-payout.json","--config","bridge-config.json"]', job["log"])
        self.assertIn("Hot share in the environment: yes", job["log"])
        self.api("cancel")
        job = self.wait_job(lambda j: not j["running"], "the cancelled payout")
        self.assertIn("Cancelled. Nothing was submitted.", job["log"])
        self.assertFalse(os.path.exists(os.path.join(self.dir, "fake-cardano-submitted")))


class PlainServerRefusesTheBridgeTest(ServerBase):
    def test_bridge_jobs_and_files_need_bridge_mode(self):
        for job in ("bridgerelay", "bridgelock", "cardanosubmit", "payoutsubmit"):
            self.api("run", {"job": job}, expect=400)
        self.api("get", {"name": "bridge-config.json"}, expect=400)
        self.api("put", {"name": "cardano-witness.json", "text": json.dumps(WITNESS)}, expect=400)
        self.assertIsNone(self.api("state")["bridge"])
