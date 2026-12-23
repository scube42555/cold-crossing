# Midnight cold/hot NIGHT transfer (Preprod test scripts)

Moves unshielded NIGHT out of a wallet whose seed exists only on an offline (cold) machine.
The hot machine syncs, pays the fee with a separate sponsor wallet, and submits.

**Status (11 November 2026): working on Preprod with wallet SDK 2.0.0 (ledger 9). Full end-to-end flow verified.**
Preprod moved from ledger 8 to ledger 9 on 9 November 2026; wallet SDK 1.x can no longer transact there.
The code targets wallet SDK 2.0.1 (ledger-v9 1.0.2) since 26 November 2026, and wallet SDK 2.0.0 before (see
`MIGRATION-LEDGER9.md`); the results below are on 2.0.0 unless a test says otherwise (T49). The full transfer flow has been verified
end to end on Preprod: `hot-watch` → `cold-transfer` → `sponsor-submit` → submit, with QR transfer on
both directions (see section 4). `cold-public.json` and the snapshot changed format with the upgrade; the
cold machine refuses a snapshot from before the ledger 9 era. SDK 1.2.0 results are retained in the test table.

Use throwaway wallets and faucet tokens only. A recovery phrase that has appeared on an online machine
must never hold real funds.

**Becoming cold-crossing (2026-11-26).** The wnight project (the 1:1 shielded wrapper for tNIGHT) has been merged in with its
history, as `packages/contract` and `packages/wnight-cli` (an online developer CLI; its README is in that folder). The
sources of the cold and hot scripts moved from `src/` to `packages/core`, `packages/cold` and `packages/hot`. Nothing else in
this README changes: the cold and hot scripts are built and run exactly as before, and the cold bundle installs the same
packages. The repository and its folder are now named `cold-crossing` (formerly `midnight-cold-hot`; GitHub redirects the old
URL), and so is the folder inside the cold bundle: on the cold machine, `cd cold-crossing`. `MERGE-PLAN.md` has the
plan and its phases.

## Files

| Script | Runs on | Needs a seed? | What it does |
|---|---|---|---|
| `keygen` | dev machine | no | Prints a new 24-word phrase (throwaway wallets only) |
| `cold-export-public` | cold | `COLD_MNEMONIC` or `COLD_SEED`; `COLD_PASSPHRASE` (optional) | Writes `cold-public.json` (public fields only) |
| `hot-watch` | hot | no | Watches the cold address by public key, writes `cold-unshielded.snapshot.json` |
| `sponsor-register` | hot | `SPONSOR_MNEMONIC` or `SPONSOR_SEED`; `SPONSOR_PASSPHRASE` (optional) | One-time: registers the sponsor's NIGHT for DUST |
| `cold-transfer` | cold | `COLD_MNEMONIC` or `COLD_SEED`; `COLD_PASSPHRASE` (optional) | Builds, signs, finalizes the transfer, writes `tx.hex` |
| `sponsor-submit` | hot | `SPONSOR_MNEMONIC` or `SPONSOR_SEED`; `SPONSOR_PASSPHRASE` (optional) | Adds DUST for the fee and submits `tx.hex` |
| `dust-watch` | hot | no | Lists the NIGHT coins that generate DUST for a DUST address and estimates the DUST generated, from public data (section 12). Passed on Preprod (T38); the estimate is not yet compared with a real balance |
| `hot-contract-feed` | hot | no | Writes `cold-contract.feed.json`: the wnight contract's public states at one block, for a cold wrap or redeem (section 14) |
| `cold-deposit` | cold | `COLD_MNEMONIC` or `COLD_SEED`; `COLD_PASSPHRASE` (optional) | Wraps NIGHT into wNIGHT: builds and proves wnight's `deposit` here, adds and signs the NIGHT inputs, writes `tx.hex` (section 14) |
| `cold-redeem` | cold | `COLD_MNEMONIC` or `COLD_SEED`; `COLD_PASSPHRASE` (optional) | Redeems wNIGHT for NIGHT: spends the cold wallet's wNIGHT from the zswap feed into wnight's `redeem`, proves it all here, writes `tx.hex` (section 14) |
| `dist/cold-page.html` | cold, in a browser | recovery phrase typed into the page | Does the work of `cold-export-public`, `cold-transfer`, `cold-shielded-transfer`, `cold-deposit` and `cold-redeem` without Node: unshielded transfer (signed), send shielded, wrap, redeem (proved in the browser) (sections 10 and 15). The unshielded page it replaced passed two transfers on Preprod (T30–T32). **The merged page is tested offline only (T54–T58)**
| `tools/hot_server.py` + `dist/hot-page.html` | hot, in a browser | none typed into the page; the scripts it starts read `SPONSOR_*` and `BLOCKFROST_PROJECT_ID` from the terminal it was started in | Runs `hot-watch`, the two feeds and `sponsor-submit` from a local page and moves the files as QR codes (section 11). **Not yet run on a real network** |

The cold and sponsor wallets use different variable names on purpose, so they cannot be mixed up.
The scripts delete the variable from the process environment once they have read it. A BIP-39 passphrase goes in `COLD_PASSPHRASE` or `SPONSOR_PASSPHRASE` (section 3).

## 1. Build (dev machine, online)

Use the same Node major version everywhere. The docs' Node.js guide tested 22.12, 22.18 and 24.15.
Use the exact Node tarball you will copy to the cold machine:

```bash
export PATH="$HOME/node22/bin:$PATH"     # the unpacked official Node 22 linux-x64 tarball
node --version
npm install                               # creates package-lock.json: commit it and keep it pinned
npm run build                             # compiles packages/{core,cold,hot}/src/ to dist/; fix any type errors first
npm test                                  # SDK-free unit tests (logfilter, snapshot, txinfo, mqr, cold page core)
npm run test:sdk                          # cold page code compared with the wallet SDK (imports the SDK; offline)
npm run test:page                         # dist/cold-page.html in headless Chromium: two unshielded transfers, and proves a wrap (~4 min; needs prover-keys/ and wnight/)
npm run test:server                       # tools/hot_server.py with stand-in scripts (needs python3 and node)
npm run test:hotpage                      # dist/hot-page.html and the server in headless Chromium, stand-in scripts
```

If `npm run build` reports an error, send me the message. A renamed export or type is the most
likely cause and is a small fix.

## 2. Network and endpoints

Choose the network with `MIDNIGHT_NETWORK`: `undeployed`, `preview`, `preprod` or `mainnet` (default `preprod`).
Use the same value on the cold and hot machines. The address in `cold-public.json` records the network, and the
scripts cross-check it: `hot-watch`, `sponsor-register` and `sponsor-submit` stop before any network traffic if
`cold-public.json` (in the current folder, or at `COLD_PUBLIC_FILE`) is for another network, and `cold-transfer` stops if
the snapshot's network or address differs. Every script prints the network it is using first, so look at that line. Endpoints come from the docs' environment reference
(https://docs.midnight.network/guides/networks-and-environments).

| Network | Node and indexer | Token | Funding |
|---|---|---|---|
| `undeployed` | local: node `localhost:9944`, indexer `localhost:8088/api/v4/graphql` | none | genesis wallet via `midnight-local-dev` |
| `preview` | Midnight-hosted `rpc.preview.midnight.network` and `indexer.preview.midnight.network` | none | https://faucet.preview.midnight.network/ (Preview was relaunched as a new chain on 7 Nov 2026; old state is gone) |
| `preprod` | Blockfrost `midnight-preprod.blockfrost.io` and `rpc.midnight-preprod.blockfrost.io` | `BLOCKFROST_PROJECT_ID`, starts with `nightpreprod` | https://midnight-tmnight-preprod.nethermind.dev/ |
| `mainnet` | Blockfrost `midnight-mainnet.blockfrost.io` and `rpc.midnight-mainnet.blockfrost.io` | `BLOCKFROST_PROJECT_ID`, starts with `nightmainnet` | none, real NIGHT |

The proof server is `http://127.0.0.1:6300` on every network. The docs say it always runs locally because it
handles private data.
`sponsor-submit` checks that it answers (`GET /version`) before the sync and again before asking for SUBMIT, so
a proof server that is not running, or a `PROOF_SERVER_URL` not set in this terminal, stops it early with tx.hex kept.

```bash
export MIDNIGHT_NETWORK=preprod
export BLOCKFROST_PROJECT_ID="nightpreprod..."    # the scripts add ?project_id= themselves
```

Override any single endpoint with `INDEXER_HTTP_URL`, `INDEXER_WS_URL`, `NODE_URL` or `PROOF_SERVER_URL`. A variable that is set but empty counts as unset (the default is used); a malformed one stops
the script, naming the setting but not showing its value.

Set `ASSUME_LEDGER9=0` to turn off the chain-version probe and let the SDK detect the ledger version itself. The probe is on by default because without it an offline or idle wallet stays on the ledger 8 variant and builds transactions the network rejects. Only turn it off if you are running against a chain still on ledger 8.
On preprod and mainnet the URLs contain your token, so the scripts never print them. The SDK's own libraries do print
the node URL when a connection drops, so every script also replaces `project_id=...` and your token with `<redacted>`
in anything it prints (`packages/core/src/redact.ts`). If a token has ever been pasted anywhere (a chat, an issue, a screenshot), revoke
it in the Blockfrost dashboard and create a new one.

**Correction.** An earlier version of these scripts defaulted preprod to `indexer.preprod.midnight.network`
and `rpc.preprod.midnight.network`. Midnight retired those on 9 October 2026 (the indexer now answers HTTP
410), and the mainnet equivalents on 30 September 2026. Preprod and mainnet now go through Blockfrost. If
you set `INDEXER_HTTP_URL`, `INDEXER_WS_URL` or `NODE_URL` to the old values, remove them.

**Saved wallet state from the retired indexer is not portable.** Discard `wallet-state-*.json` (now `.wallet-state/`) and any
snapshot made against the old indexer and sync from genesis. The docs warn that a full preprod sync can take
over an hour.

### Mainnet

Mainnet moves real funds and these scripts are untested, so they refuse to run on it unless you set
`ALLOW_MAINNET=1`. Do that only after the whole test plan has passed on preprod. DUST also works differently
there: most NIGHT is held on Cardano as cNIGHT, and DUST generation is a cross-chain registration that takes
about 12 hours (the cNgD DApp, see the docs). `sponsor-register` is written for registering NIGHT held on
Midnight itself, so it may not apply to a mainnet sponsor wallet.

### Proof server on a LAN host

`PROOF_SERVER_URL=http://docker:6300` works, with this caveat. The proof server has no authentication and no
TLS, and each sponsor DUST proof request contains the sponsor's DUST secret key. Anyone on that LAN who can
sniff or reach the port could read it or use your server. For a throwaway sponsor wallet that is a small risk.
Before using real funds: run the server on the same machine, or tunnel (`ssh -L 6300:127.0.0.1:6300 user@host`,
then use `127.0.0.1`). The cold machine never contacts a proof server.

## 3. Run order

Generate two throwaway phrases on the dev machine (`npm run keygen`, twice). One is cold, one is sponsor.
Enter secrets without leaving them in shell history:

Run these one at a time. Do not paste them together with the next command: `read` takes the next line of input, so a
pasted `npm run ...` line can be swallowed as the phrase, and pressing Enter before the words are in stores an empty value.
Nothing is displayed as you type, because `-s` hides it.

```bash
read -rs COLD_MNEMONIC        # the cursor waits: paste or type the 24 words, then press Enter
export COLD_MNEMONIC
echo "${#COLD_MNEMONIC}"      # the length only, never the words: expect about 150-200, and never 0
```

If a script says `COLD_MNEMONIC is set but empty`, the `read` got an empty line: run the `read` again on its own.

**Passphrase (the "25th word").** If the recovery phrase has a BIP-39 passphrase, enter it the same way, in its own variable:

```bash
read -rs COLD_MNEMONIC;   export COLD_MNEMONIC
IFS= read -rs COLD_PASSPHRASE; export COLD_PASSPHRASE   # IFS= keeps leading and trailing spaces
```

The sponsor wallet uses `SPONSOR_PASSPHRASE`. Four things to know:

- **A wrong passphrase does not fail.** It gives a valid but different, empty wallet. Every character counts: case, spaces and punctuation. The scripts use the passphrase exactly as typed and never trim it.
- **Check the address before funding.** Run `npm run cold:export-public` and compare the printed address with the one in the wallet that created the phrase. If they differ, the passphrase (or the way that wallet applies it) is not what you think. Do not fund an address you have not matched.
- **It only works with a recovery phrase.** `COLD_PASSPHRASE` together with `COLD_SEED` is refused, because a hex seed has no passphrase.
- **Set it on every machine and every run** that needs this wallet. Hot machines never need the cold wallet's phrase or passphrase, only `cold-public.json`.

The scripts delete the passphrase variable from the process environment after reading it, like the other secrets.

**Sync the sponsor first.** The last step of every transfer, `sponsor-submit`, needs the sponsor wallet synced, and a
first sync takes hours. So start it at the beginning, on the hot machine, in its own terminal (and in the folder the hot
scripts run in): `npm run hot:sponsor-sync`. It only syncs and saves `.wallet-state/<network>-<sponsor address>.json`; the last step
then only catches up. The first step of each flow reminds you: `cold-export-public`, `cold-shielded-transfer --address` and
the cold page say so, and `hot-watch`, `hot-zswap-feed` and the hot page look at the saved states in their folder and warn
when there is none (or only an old one). With no saved state, `sponsor-submit` stops before syncing if `tx.hex` expires
within 3 hours, and keeps `tx.hex`; `--sync-anyway` overrides that. See section 8 for the sync's progress lines.

1. **Cold:** `npm run cold:export-public`. Copy `cold-public.json` to the hot machine (public data, no secrets). USB or QR both work; for QR see section 7 "Cold to hot: the public key".
2. **Fund the cold address** from the faucet for your network (section 2). On preprod that is
   https://midnight-tmnight-preprod.nethermind.dev/ (5,000 tNIGHT per request, rate limited).
3. **Fund the sponsor address.** Run `npm run hot:sponsor-register` once; it prints the sponsor address,
   registers its NIGHT for DUST, and waits for a DUST balance. DUST builds up over time.
4. **Hot:** `npm run hot:watch`. Copy `cold-unshielded.snapshot.json` to the cold machine.
   Pass `--no-probe` to disable the chain-version probe for this run (equivalent to `ASSUME_LEDGER9=0` but only for `hot-watch`).
   `npm run probe:cold-era` is a diagnostic tool that starts an offline facade and prints which protocol version it settles on; use it to verify the probe is working without doing a real transfer.
5. **Cold:** `node dist/cold-transfer.js <recipient address> <amount in STAR>`
   Enter the amount in STAR (the smallest unit): `1000000` or `1,000,000` for 1 NIGHT; `1500000` for 1.5 NIGHT.
   The script rejects anything else. It first checks that the snapshot is for this network and wallet and holds enough,
   then shows all token balances from the snapshot and what it will sign. Review the recipient and amount, type `SEND`. Copy `tx.hex` to the hot machine.
6. **Hot:** `npm run hot:sponsor-submit -- --dry-run` first (or `node dist/sponsor-submit.js --dry-run`). **With npm, flags go after a lone `--`:**
   `npm run hot:sponsor-submit --dry-run` hands the flag to npm, and the script would submit for real. It now refuses to run if it sees this.
   This can take several minutes; it beeps when it needs you (see section 8). It prints the start time first, and the finish
   time and total at the end, so you can time a run. Before asking you to confirm it shows:

   ```text
   Started:  2026-11-08 16:00:12 UTC-05:00
   Network: preprod
   From:     <sender>  <wallet balance before>  (from the snapshot file)
   UTXOs:    <N> coin(s) in the From wallet (snapshot file); <n> spent by this transaction:
               [spent]  <amount>  <short coin id>
               [kept]   <amount>  <short coin id>
   To:       <recipient>  <amount>
   Change:   <sender>  <amount>  (returns to the From address)
   After:    <wallet balance after>
   Expires:  <local time>  (in <N> min)
   Sponsor:  <sponsor address>
   Synced in 4 min 45 s ...
   Sponsor DUST address / balance / cap
   DUST fee: <fee> DUST declared = overhead + the ledger's price
   Sponsor DUST after: about <balance minus fee>
   ... Type SUBMIT to continue:
   ...
   Finished: 2026-11-08 16:06:41 UTC-05:00  (total 6 min 29 s)
   ```

   Anything other than `SUBMIT` cancels, and the sponsor's DUST that balancing locked is released. It flags anything unusual
   for a plain transfer: inputs and outputs that do not balance, or contract actions. The wallet balance and the coin list use
   `cold-unshielded.snapshot.json` in the current folder (or the file named by `SNAPSHOT_FILE`). They appear only if that file
   is for the sender and holds every coin the transaction spends. A newer snapshot, taken after this transfer was built, does
   not hold those coins, so you get a warning instead; this also tells you a snapshot is stale. They are from the file and not
   live, and the fee is paid in DUST, so only what is sent to others leaves the cold wallet.
   Section 9 explains the UTXOs list, the Change line, "fallible", and the DUST fee.
   `--dry-run` finishes the balancing and proving, then releases the DUST again.

`hot-watch` waits up to 10 minutes for coins to appear after the initial sync; set `WATCH_TIMEOUT_MINUTES` to override. 1 NIGHT = 1,000,000 STAR. For another unshielded token, add `--token <64-hex token type>` and give the
amount in that token's smallest unit (`hot-watch` lists every token type it sees). Take a fresh snapshot (step 4) before every transfer, and make sure no
transaction from the cold address is in flight when you take it.

## 4. Test plan and results

Tests marked **SDK 1** were run on wallet SDK 1.2.0 on Preprod before the ledger 9 upgrade; they should be
re-run on SDK 2 as the opportunity arises. Tests marked **SDK 2** were run on wallet SDK 2.0.0 on Preprod
after the upgrade. "Not yet run" means nobody has run it on that version. Tests marked *new* were added after the first round.

| Test | What it checks | Result |
|---|---|---|
| T1 | Cold and sponsor wallets created, funded from the faucet, sponsor registered for DUST | Passed (SDK 1) |
| T2 | `cold-unshielded.snapshot.json` holds no seed or secret key | Passed (reviewed, see below) |
| T3 | `cold-transfer` with the network on: the proof stub is never called | Passed (SDK 1) |
| T4 | The same with the network off | Passed (SDK 1) |
| T5 | Sponsor adds DUST and submits; the sponsor paid the fee; the transfer landed | Passed (SDK 1); whole flow on SDK 2: see T28 |
| T6 | A shielded output on the cold machine is refused by the stub prover | Not yet run |
| T7 | A tampered `tx.hex` is rejected | Passed |
| T8 | A truncated or non-hex `tx.hex` is rejected before parsing | Not yet run |
| T9 | A stale snapshot (see below) is rejected and loses nothing | Not yet run |
| T10 | A snapshot taken with a transaction in flight | Not yet run |
| T11 | A `tx.hex` submitted after `TTL_MINUTES` has passed is rejected | Passed |
| T12 | Wrong network | Partly: see below. The gaps found were fixed in this version |
| T13 | Sponsor problems: not synced (error 170), stale DUST (196), zero DUST | Not yet run |
| T14 | Submitting the same transaction twice | Not yet run |
| T15 | Wrong recipient | Passed for an address from another network (rejected when decoded). Other address types not tried |
| T16 | A seed typed as a phrase versus as hex gives different wallets | Not yet run |
| T17 *new* | `cold-transfer` refuses a snapshot made for another network | Not yet run |
| T18 *new* | `hot-watch`, `sponsor-register` and `sponsor-submit` refuse a `cold-public.json` for another network, before any sync | Not yet run |
| T19 *new* | `cold-transfer` refuses an amount larger than the snapshot holds | Not yet run |
| T20 *new* | `sponsor-submit` prints From, To and Change that match what `cold-transfer` showed | Not yet run |
| T21 *new* | It shows the sponsor address, DUST balance and DUST fee before the prompt, and a cancelled run releases the DUST (a second run works at once) | Not yet run |
| T22 *new* | A snapshot taken after the transfer was built gives a "not in the snapshot file" warning instead of a balance | Not yet run |
| T23 *new* | No hot script prints your Blockfrost token: run one with it set and search the output (see below) | Not yet run |
| T24 | `hot-watch` writes a ledger 9 snapshot (`written by v2`, protocol version 2000000) | Passed (SDK 2) |
| T25 | An offline facade restored from that snapshot settles on ledger 9 (`probe-cold-era`) | Passed (SDK 2) |
| T26 | Without the chain-version probe the snapshot is `written by v1` at 1000300 and the offline facade settles at protocol version 0 (ledger 8) | Observed (SDK 2): the reason the probe is on by default |
| T27 | `cold-transfer` builds, signs and finalizes a ledger 9 transaction offline, and refuses a snapshot from before ledger 9 | Passed (SDK 2): offline, 4 s, protocol version 2000000, `tx.hex` of 760 bytes, **the proof stub was not called**. The refusal of an old snapshot: not yet run |
| T28 *new* | Sponsor first sync from scratch (~9.5 h on Preprod); then adopts, validates, balances, proves and submits the transaction; full flow end to end | Passed (SDK 2, 11 Nov 2026): transaction `00ecd050673404bf3a25b187265858ccfa3b880df279d86c9259bb567ca74b6407` accepted on-chain (tx hash `0x7df566e3aed4abe1dab1226fea1a075f72a2037cc77e38dde060cadec10f8ce4`). An earlier `tx.hex` expired during the sync; the TTL check added in this session caught that case |
| T29 *new* | QR transfer both directions: snapshot hot→cold via `receiver.html` and Python scanner; `tx.hex` cold→hot via `qr-send` HTML and `receiver.html` | Passed (SDK 2, 11 Nov 2026): `receiver.html` on ArchLinux dev machine (both directions); Python scanner on TailsOS (hot→cold snapshot); `qr-send` HTML page on cold machine (cold→hot) |
| T30 *new* | Cold page: the address and `cold-public.json` it shows match `cold-export-public` for the same phrase and passphrase | Passed on Preprod (2026-11-13): the page's `cold-public.json` worked on the hot machine as the one from `cold-export-public` does. Passphrase case not reported. On fake data: passed (`test:sdk`, `test:page`) |
| T31 *new* | Cold page offline on the cold machine: loads a real `hot-watch` snapshot, signs after `SEND`, and `sponsor-submit` accepts and submits its `tx.hex` | **Passed on Preprod (2026-11-13)**: `sponsor-submit` submitted the page's `tx.hex` and the transfer landed. Repeated the same day with the later build (snapshot loaded as a file, recipient address worked out from its recovery phrase, `tx.hex` sent back by QR with the SHA-256 equal on both sides): landed too. **Repeated with the current page (SHA-256 `dc867873…`) on Tails 5.12 on 30 Nov 2026:** 1 NIGHT from wallet A (cold) to wallet B, from a fresh `hot-watch` snapshot; `sponsor-submit` showed the planned coin and change, fee 0.985 DUST, submitted `00499d32…50658c`; a second one from a new snapshot (spending the first one's change) after the T45 stop check, `00b7a9ca…573f2890`. NIGHT only; other tokens not tried |
| T32 *new* | Cold page in the cold machine's own browser (Tails / Tor Browser): the ledger module starts, file and paste input work | Passed on Tails with Tor Browser (2026-11-13, security level not noted): the ledger module started; the snapshot came in by `qr_scan.py --clipboard` and paste, and in a second run as a loaded file (the SHA-256 line showed). A reload emptied every field. Camera not tried |
| T33 *new* | Cold page refuses a snapshot for another network, another wallet or from before ledger 9, and an amount above the balance | Not yet run on real files. On fake data: passed (`test:page`) |
| T34 *new* | Hot page: receives `cold-public.json` from the cold page, runs `hot-watch`, and the snapshot it shows as QR is accepted by the cold page with the same SHA-256 | **Not yet run.** On fake data: passed (`test:server`, `test:hotpage`) |
| T35 *new* | Hot page: receives `tx.hex` by QR, shows the same plan as `sponsor-submit`, and after a typed `SUBMIT` the sponsor pays and the transfer is submitted | **Not yet run** (stand-in `sponsor-submit` in the tests) |
| T36 *new* | Hot page: *Take a fresh snapshot and check* reports the transfer as landed | **Not yet run** |
| T37 *new* | Hot page: a dry run and a *Cancel* at the question submit nothing and leave the sponsor's DUST free; the page and terminal show no token or phrase | **Not yet run** |
| T38 *new* | `dust-watch <DUST address>` lists the generating NIGHT for a DUST address, and its estimate is close to the balance `sponsor-submit` prints for a sponsor that has not spent recently | Passed on Preprod (2026-11-13) for the listing: Blockfrost served the query, the answer was complete in 5 s, 3 coins listed, one reported as stopped after its NIGHT was spent, estimates consistent with the cap (5 DUST per NIGHT over 7 days). **Comparison with a real balance: not yet run** |
| T39 *new* | `hot-zswap-feed <tx>...` writes a feed for the cold wallet's transactions, needs no seed, and its own rebuild reaches the tip root | Passed on Preprod (2026-11-25, two wNIGHT transactions of a test wallet, 4.7 KB feed) |
| T40 *new* | `cold-shielded-transfer --address` prints the cold wallet's shielded address offline; funding it from another wallet works | **Passed on Preprod (28 Nov 2026)**: the address printed on Tails was funded with wNIGHT by the wnight CLI's `transfer` from wallet A, and `cold-shielded-transfer` found and spent that coin (T49) |
| T41 *new* | `cold-shielded-transfer` offline: finds the coins from the feed, shows the plan, proves in WASM, the ledger's verifier accepts, writes `tx.hex` | Core passed offline (throwaway key, locally inserted coin: 1 spend + 2 outputs proved and checked in 214 s); prototype of the same steps passed on Preprod with a test wallet (block 3,578,333). **Passed on Preprod (26 Nov 2026)**: the cold machine rebuilt wallet A's wNIGHT coin from a real feed and proved 1 spend + 2 outputs in about 7 minutes; the `tx.hex` landed (T42). **On Tails 5.12** (i5-2467M 1.6 GHz, 2 CPUs, 3.2 GiB; 30 Nov 2026): 1 spend + 2 outputs proved in 5 min 51 s, 6 min 10 s for the whole run (`time`); the `tx.hex` landed |
| T42 *new* | `sponsor-submit` on a cold shielded `tx.hex`: shows the shielded part, adds DUST, submits, appends the identifier to `cold-shielded-txs.txt`; the next feed shows the change coin | **Passed on Preprod (26 Nov 2026)** apart from the last part: wNIGHT from wallet A (cold) to wallet B; showed "1 coin(s) spent, 2 output(s)", fee 0.743 DUST, submitted `00a42e10…43dcd3` and appended it to `cold-shielded-txs.txt`; 31 s in all from a saved sponsor state. The change coin in the next feed: **passed (30 Nov 2026)**: a new `hot-zswap-feed` over the same transactions plus 28 Nov's spend, and `cold-shielded-transfer` on Tails found the cold wallet's 40 wNIGHT in 1 coin (the change), spent 1 of it to wallet B with 39 back as change, and `sponsor-submit` submitted it (`00db87ff…d5c3c5cc`, fee 0.743 DUST) and appended it to `cold-shielded-txs.txt`. Two earlier tries expired: one waiting for the sponsor's first sync, one on an unreachable proof server (both now caught early: T45, T46) |
| T43 *new* | A feed older than 50 minutes is refused by `cold-shielded-transfer`; a tampered feed (pieces that do not reach the tip root) is refused | Passed offline (`npm run test:sdk`, `npm test`) |
| T44 *new* | `hot:sponsor-sync` on a fresh sponsor: the DUST wallet starts at the ledger 9 fork (no ledger 8 DUST replay); progress lines and the 5-minute saves appear; Ctrl-C saves and the next run resumes | Fork search passed on Preprod (25 Nov 2026: dust event 1857961, version 2001100, 18 s; same as the wnight project's). A first sync of a new sponsor completed on Preprod (26 Nov 2026) and saved its state; `sponsor-submit` then resumed from it and caught up in 4 s. Not checked from that run's log: the fork start, the 5-minute saves, Ctrl-C and resume |
| T45 *new* | Early warnings: `hot-watch` / `hot-zswap-feed` with no `wallet-state-*.json` in the folder warn; `sponsor-submit` with no state and a `tx.hex` expiring within 3 h stops and keeps it | Notice logic passed (`npm test`); hot page check and sync button passed with stand-ins (`npm run test:server`). On Preprod (30 Nov 2026): `hot-watch` with `.wallet-state/` moved aside named the only state left (an old one for another wallet) and told to run `hot:sponsor-sync` first: **passed**. `sponsor-submit` with no sponsor state and a cold-page `tx.hex` expiring in 1 h 57 min: stopped at once ("too soon for a first sync"), kept `tx.hex`, did nothing: **passed** |
| T46 *new* | `sponsor-submit` checks the proof server (`GET /version`) before the sync and before `SUBMIT`; an unreachable one stops it with `tx.hex` kept | Check logic passed (`npm test`); against the real servers the unset local default fails and the LAN proof server answers 9.0.2. On Preprod (26 Nov 2026) a real run printed "Proof server: reachable (version 9.0.2)" and went on. The stop on Preprod: **not yet run** |
| T47 *new* | `receiver.html` outlines the frame it read last and says how many frames until the next missing one | Passed in headless Chromium with pasted frames (26 Nov 2026). With a camera: **not yet run** |
| T48 *new* | The cold-crossing merge (`MERGE-PLAN.md` phase 1) changes no flow: same scripts in `dist/`, same bundle, cold code reaches for no network | Passed (26 Nov 2026), on Node 22.23.4: every suite; the `dist/` JavaScript identical apart from three import lines; the cold page's SHA-256 unchanged; the bundle from `packages/cold/bundle/` installs the same 119 packages as before the merge; `cold-export-public` and `cold-shielded-transfer --address` under `unshare -rn`; `tests/boundary.test.ts`. The wnight CLI ran `wallets` on Preprod from `packages/wnight-cli`. A cold transfer from a rebuilt bundle: passed on Preprod (2026-11-28, with the phase 2 bundle; see T49) |
| T49 *new* | Wallet SDK 2.0.1, prover client 2.0.1, ledger-v9 1.0.2, effect 3.22.5 (`MERGE-PLAN.md` phase 2): one Preprod unshielded transfer and one shielded transfer from a rebuilt bundle | Every suite passed on Node 22.23.4 (26 Nov 2026); `prover-keys/` still match; section 5's offline checks passed; new cold page SHA-256 `dc867873…`. **Unshielded: passed on Preprod (2026-11-28).** Bundle rebuilt from `packages/cold/bundle/` (117 packages, 334 MB with `dist/` and `prover-keys/`), `ledger loads` and `prover-keys/` checked on Tails 5.12; `cold-transfer` signed 1 NIGHT there; `sponsor-submit` resumed the sponsor's saved state (5 s), fee 0.986 DUST as estimated, submitted `00d9d507…b9ecb6`, and the recipient received the NIGHT. **Shielded: passed on Preprod (2026-11-28).** Wallet B sent wNIGHT to A and A to the cold shielded address with the wnight CLI (SDK 2.0.1); on Tails, `cold-shielded-transfer` built and proved a wNIGHT transfer from a fresh `hot-zswap-feed` feed, `sponsor-submit` passed the dry run and submitted it, and the recipient received the wNIGHT |
| T50 | One wallet layer (`MERGE-PLAN.md` phase 3): sponsor scripts and the wnight CLI save to `.wallet-state/<network>-<address>.json` (stamped, checked before a restore), move the old `wallet-state-<address>.json` and wnight's seed-hash files there on the first save, and a wallet synced by one side is resumed by the other | Offline: passed (29 Nov 2026, Node 22.23.4): every suite; `tests/walletstate.test.ts` (names, the three file kinds, the chain check against a stand-in indexer, the move); the wnight CLI loads on the hot layer; testkit removed from the wnight CLI (39 packages fewer in the root lockfile, none added). On Preprod: **passed** (30 Nov 2026): `wnight-cli npm run wallets` moved both seed-hash files to `.wallet-state/preprod-<address>.json` (wallet A caught up 3283 updates in 2 min 8 s, wallet B resumed in 3 s, balances unchanged, no faucet prompt); `hot:sponsor-sync` on the same wallet as B then resumed from the file the CLI had saved 42 s earlier and synced in 3 s |
| T51 *new* | `cold-deposit` (`MERGE-PLAN.md` phase 5): from a `hot-contract-feed` feed and a `hot-watch` snapshot, builds wnight's deposit with compact-runtime (no Midnight.js on the cold machine), proves it in-process, adds and signs the NIGHT inputs offline; `sponsor-submit` shows the call and submits it with DUST only and lists it for `hot-zswap-feed`; the cold wallet's wNIGHT grows | The builder matches Midnight.js on transcript, call, commitments and payout (`tests-sdk/coldcontract.sdk.test.ts`). Dry run offline under `unshare -rn` (30 Nov 2026, throwaway wallet, real Preprod feed): pinned files accepted, proved in 2 min 54 s, NIGHT inputs added offline, final check passed. The phase 4 prototype of the same flow landed on Preprod. **With the CLI: passed on Preprod (30 Nov 2026)**, run offline under `unshare -rn` on the hot machine with wallet A as the cold wallet: `sponsor-submit` showed the wnight call, submitted `004429466f42…a725d0` and listed it as "cold wnight deposit" in `cold-shielded-txs.txt`; the next zswap feed gave the cold wallet the new coin (T52). **From a rebuilt bundle on Tails: passed (30 Nov 2026)**: proved in 3 min 19 s (total 3 min 58 s), `sponsor-submit` submitted `002667ba95c1…46cdcc` and listed it; wallet A 39 → 40 wNIGHT |
| T52 *new* | `cold-redeem`: from a contract feed and a zswap feed, spends the cold wallet's wNIGHT into wnight's redeem (fresh coin for the contract, burned) with change back, proves it all in-process; `sponsor-submit` submits it with DUST only; the recipient gets the NIGHT | Builder checked against Midnight.js (as T51). The phase 4 prototype landed on Preprod (`0095c1d9…`, 9 min 13 s). **With the CLI: passed on Preprod (30 Nov 2026)**, offline on the hot machine with wallet A: found the deposit's coin in the zswap feed, redeemed 1 wNIGHT to A; `sponsor-submit` submitted `0055d58047d4…64f2a3ef`. Wallet A went 39 → 40 → 39 wNIGHT and 14897 → 14896 → 14897 tNIGHT over T51 and T52. **From a rebuilt bundle on Tails: passed (30 Nov 2026)**: found 40 wNIGHT in 2 coins, spent the 1 wNIGHT coin (no change), proved in 11 min 29 s (total 11 min 43 s), within the zswap feed's expiry; `sponsor-submit` submitted `00e5180f5b02…01473fb6`; wallet A back to 39 wNIGHT and 14897 tNIGHT |
| T53 *new* | The cold side refuses a contract feed for another contract or with other verifier keys, and accepts the contract and its key files by SHA-256 only (`core/wnightpins.ts`) | Feed checks, hash acceptance and pins: unit tests (`tests/wnightcold.test.ts`). **On Tails from the rebuilt bundle: passed (30 Nov 2026)**: `cold-deposit` with the real feed's address set to `ff…ff` stopped with "…not the pinned wnight contract e90a10bc…. Refusing." before asking for the phrase |
| T54 *new* | Cold page, shielded flows (`MERGE-PLAN.md` phase 6): starts offline with the ledger, both provers, compact-runtime and the pinned contract inlined; derives the same unshielded and shielded addresses as the Node scripts; accepts key files by SHA-256 only; tells snapshot, zswap feed and contract feed apart (file, paste, QR frames); refuses a contract feed for another contract | **Offline: passed (30 Nov 2026).** `test:shieldedpage` in headless Chromium (no request but its own file, CSP refuses fetch and WebSocket), `tests/shieldedpage-core.test.ts`, `tests-sdk/shieldedpage.sdk.test.ts` (addresses and keys equal the SDK's). On Tails: **not yet run** |
| T55 *new* | Cold page, wrap: builds wnight's deposit, proves it in the browser, adds and signs the NIGHT inputs as the SDK balancer does for `cold-deposit`, and checks the result; `sponsor-submit` submits it | **Offline: passed (30 Nov 2026):** a wrap against a stand-in contract state at the pinned address, proved in headless Chromium in 147 s, then checked in Node (proofs, signatures, mint, NIGHT inputs and change); the NIGHT inputs and change equal the SDK balancer's for three amounts (`tests-sdk`). On Preprod: **not yet run** |
| T56 *new* | Cold page, redeem: spends wNIGHT from the zswap feed into wnight's redeem, proves it all in the browser (about 1.6 GiB of memory), pays the NIGHT out | The page's final check accepts the real Tails redeem `00e5180f5b02…` and refuses it for any other amount, recipient, spend count, change or contract (ad hoc, 30 Nov 2026). Build path shared with `cold-redeem` (T52). On Preprod, and memory on Tails: **not yet run** |
| T57 *new* | Cold page, shielded send; hot page feeds (step 2b): both feeds made from the hot page, shown as QR and read by the cold page | Send: build path shared with `cold-shielded-transfer` (T41, T42); review refuses an old feed (`test:page`). Hot page: feeds run with fixed arguments and decode as QR frames of their kinds (`test:server`, `test:hotpage`, stand-in scripts). On Preprod: **not yet run** |
| T58 *new* | Cold page merged (one page for all four flows, phase 6): an unshielded transfer from the merged page on Tails lands on Preprod, as T30–T32 did with the old unshielded page | **Offline: passed (1 Dec 2026):** `test:page` signs two unshielded transfers (NIGHT with change, another token) and Node checks them, with the old page's checks (snapshot refusals, recipient from a phrase, own address, clock). On Tails: not run |
| T59 *new* | The hot page's and cold page's QR codes are as large as `qr-send`'s (the page width, at most 80% of the window's height); their camera scanners work as `receiver.html` does (frames shrunk to 960 pixels wide, a square per frame, the next frame needed, and a warning for each QR code they ignore) | **Offline, passed** (2026-12-01): `test:hotpage` and `test:page` drive both scanners with Chromium's fake camera (a video of real MQR1 frames, `scripts/fake-camera.mjs`). Before this change the hot page's camera did not read the cold page's QR codes in Chromium on the hot machine, while `receiver.html` in Brave did; with a real camera: **not yet run** |
| T60 *new* | `sponsor-sync` on Midnight Preview (relaunched 7 Nov 2026), from scratch: the shielded and DUST wallets, which start on the ledger 8 decoder, read the chain and settle on ledger 9; the DUST fork search finds Preview's boundary | **Passed** (2026-12-05, a throwaway wallet, Midnight's own Preview endpoints, no token): first sync in 25 min 46 s (shielded and unshielded done within 10 min, the rest DUST); no deserialize error; `Settled 2001100`. Preview is not ledger 9 from its first block: the fork search found the boundary after dust event 2875 in 14 s and cached it. The wallet had no tNIGHT, so nothing was registered or submitted |
| T61 *new* | Bridge B2: a Cardano Preprod transfer built hot (`hot:cardano-build`, Demeter), checked and signed cold (`cold:cardano-sign` under `unshare -rn`), submitted (`hot:cardano-submit`) | **Passed** (2026-12-05): 5 tADA, fee 0.168757 ADA, `df8c6f18…a71f2d`, block 5494046 |
| T62 *new* | Bridge B3: lock tUSDM on Cardano Preprod, mint it shielded on Midnight Preview, the cold wallet finds it | **Passed** (2026-12-05): lock `d43959fb…` (1 tUSDM, block 5494289); scan at 12 blocks deep; mint `0046f547…` proved cold in 3 min 47 s, sponsor fee 0.774 DUST; the cold wallet's `cold-shielded-transfer` found 1,000,000 units in 1 coin. Operator commitment and destination checked by the cold side |
| T64 *new* | Several bridges from one pair of phrases: bridge numbers (`--index N`, `bridgeIndex` in the files, Cardano account N', pins by number), `hot:bridge-register` (label 8547 from the fee wallet) and `hot:bridge-discover` (finds the bridges again from the phrases alone) | Unit tests (`tests/bridgeindex.test.ts`): bridge 0's keys equal the derivation from before bridge numbers, so the bridge deployed on 2026-12-05 is unchanged; every number gives its own keys, lock address and fee wallet; the registration round-trips through metadata within Cardano's limits and only one sent from the fee wallet counts. Offline with throwaway phrases: `bridge-operator --count/--index`, `bridge-config` writes the number, `bridge-mint` accepts the existing bridge 0 config and refuses an unpinned bridge 1. `pin-bridge` regenerates the same pins for bridge 0, adds bridge 1 next to it, refuses to move a pinned number without `--replace`. **On Preprod (2026-12-08), bridge 0:** `bridge-discover` with throwaway phrases found nothing (bridges 0–2 unused, stopped at the gap); with the real phrases, before registering, it found bridge 0 used (lock address as in its config, the tUSDM it received) and reported it unregistered; `bridge-operator --count 20` gave bridge 0 the same public keys as the original `bridge-operator.json`; `bridge-register` submitted `5a1e825e6eee6d78b56226b67e44d5c9fed9845645ed2c3ced42e4e090c47d05`; `bridge-discover --write` then rebuilt `bridge-config.json` identical to the original apart from `bridgeIndex` (added) and `deployedAt` (not on chain). **Not yet run:** a second bridge (N ≥ 1), and a mint, burn or payout with a rebuilt config |
| T63 *new* | Bridge B4: burn on Midnight Preview, payout from the 2-of-2 on Cardano Preprod, markPaid | **Passed** (2026-12-05): burn `00177b67…` (proved cold in 14 min 24 s, 1.19 DUST); payout `af05910c…` (1 tUSDM and 1.18 ADA back to the burner, fee 0.193 ADA from the fee wallet, both shares signed, block 5494519); markPaid `00cdbcc9…` (58 s, 0.42 DUST). Contract: 1 mint, 0 out, 0 waiting, 1 paid. Offline beforehand: a second payout run refused the burn already paid |
| T65 *new* | G7 `settle` over light (Tails, optical link, `--secrets`): the operator's round, `bridge-plan` books first | **Passed** (2026-12-17). Round 1: plan 1 mint, books 1 = 0 + 1 + 0 balanced; mint of lock `dc6f0187…` (proved 3 min 43 s), Midnight `0069f58b…`. Then a lock `e8f3dbb6…` (block 5541218) and a burn of the minted 1 tUSDM to `bob` from the address book (proved 12 min 41 s), Midnight `0094cc67…`. Round 2: plan 1 mint, 1 payout, up to 1 mark, books 2 = 0 + 1 + 1 balanced; MINT `00824a9b…` (3 min 42 s), PAY burn `8e1e20f5…` to bob, Cardano `ba458ee9…` (block 5541313), MARK `00930f37…` (58 s); `Round: 1 minted, 1 paid out, 1 marked.` |
| T66 *new* | Young locks in a settle round (`bridge-scan` lists a lock under 10 blocks as `young`; `bridge-plan` counts it after checking it against the lock coins) | **Passed** (2026-12-17, over light from Tails). Lock `09d1f683…` (block 5541402); a settle 42 s later: `Young: 1 lock … 3 of 10 blocks`, books 2 = 1 outstanding + 0 + 0 + 1 young, balanced; `Round: 0 minted, 0 paid out, 0 marked` (no stop). Seven minutes later: the same lock deep enough, books 2 = 1 + 1 + 0 balanced, MINT `00b5520d…` (proved 3 min 43 s), `Round: 1 minted`. |
| T67 *new* | G8 tranche over light (Tails, bundle `14845cd`): `bridge-fee-split`, two burns, `tranche-pay` of 2 held payouts, the cold record lost and rebuilt from the hot report, `bridge-tranche-submit` alone at each opening, then `settle` marks both | **Passed** (2026-12-18). Fee wallet split to 5 coins. Burns `d1fcae95…` and `635c81bf…` (1 tUSDM each, to `bob` from the address book). `tranche-pay --count 2 --first 10 --last 40 --gap 15 --valid-min 60`: windows 19:16:02–20:16:02 and 19:35:02–20:35:02 UTC, one PAY, receipt HELD. `bridge-held.json` moved away, then `settle`: `Held: 2 payout(s) … from the hot side's report … added to it`, To pay 0, books 2 = 0 + 0 + 2 pending payouts, balanced; the rebuilt record equal to the original. Submitter (no one typing): payout 1 `88255b09…` at 19:16:22, block 5544853, on chain `invalid_before` 141938162 = its opening, `invalid_hereafter` 141941762; payout 2 `9b0730c6…` at 19:35:22, block 5544905 (141939302 / 141942902); `Tranche done: 2 paid now`, fee 0.193749 ADA each. `settle`: MARK `008724b1…` (58 s), then the next contract feed failed (the preview indexer's tip, a blip: fine a minute later); `settle` again: 1 to mark, MARK `00fb56f9…` (58 s), books 0 = 0 + 0 + 0 balanced. |
| T68 *new* | An ADA bridge over light (Tails, bundle `ebaa5f5` plus bridge 1's pin): bridge 1 made with `bridge-config --asset lovelace` (sizes 5, 50, 500 ADA), deployed on Preview (`2c70f920…435d0c`), then `lock 5`, `settle` (mint), `burn 5 bob`, `settle` (pay, mark) | **Passed** (2026-12-18). The first `settle`, right after the lock, listed it as young and minted nothing (books balanced); the next minted 5. Lock `1a70f8d3…`: exactly 5 ADA alone to the lock address. Payout `1c6faf1a…`: the lock coin spent whole, exactly 5 ADA to bob, the fee (about 0.37 tADA) and its change with the fee wallet, nothing back to the lock; the lock address holds nothing after. Books `0 = 0 + 0 + 0 ADA`. `bridge-register` for bridge 1 not run yet |
| T69 *new* | The networks change (`fc2af27`, each bridge on the networks its config names) on a test bridge over light: bridge 1 again, `lock 5`, `settle`, `burn 5 bob`, `settle`; then the coin-tree root fix, the lock and settle reminders and the payout's name, each in a new bundle | **Passed** (2026-12-18). Panels `Cardano preprod <-> Midnight preview` from the config. Two settles too soon (3, then 9 of 10 blocks) minted nothing and balanced; the third minted. The first burns stopped at `hot-zswap-feed`: the Preview tip's coin-tree root had a zero top byte, which the indexer leaves off (tag `6f`, 31 bytes), and the check took only 32-byte roots; with roots compared by value the feed matched the tip and the burn went through. One settle paid (`2ece14e1…`: exactly 5 ADA to bob, change with the fee wallet) and marked; the lock address holds nothing after |
| T70 *new* | `bridge-deploy` from its own workspace (`packages/bridge-deploy`), run with `node` from a bridge folder: a throwaway bridge 2 (ADA, random operator and hot-share phrases, never pinned), paid by the Preview sponsor from the folder's `.wallet-state/` | **Passed** 2026-12-18 on Preview: resumed and synced in 7 s, deployed `12638258…0151`; operator and sizes checked on chain; `maintenance-key.json` written with mode 600 (a schnorr key, checked by shape only). Two launcher bugs found first and fixed: `npm --prefix` ran it in the wrong folder, and `MIDNIGHT_NETWORK` was not taken from the config |
| T71 *new* | **First mainnet round trip over light:** mainnet bridge 0 (ADA; contract `af626909…`, lock address `addr1w8dq8wq7…`), deployed by `bridge-deploy` and pinned (`5489ab0`); `lock 5` from a new cold Cardano wallet, `settle` (mint to a new cold Midnight wallet), `burn 5` to a wallet of the owner's, `settle` (payout and mark); the mainnet sponsor paid the DUST, the fee wallet the payout fee | **Passed** 2026-12-19 on Cardano and Midnight mainnet: lock `c7cd6943…0f16` (5 ADA, fee 0.180945), payout `06d1673d…4ced` of exactly 5 ADA (fee 0.191373 from the fee wallet), lock address empty after. Found and fixed on the way: light refused mainnet shielded addresses (`mn_shield-addr1…`), and `bridge-lock`/`bridge-register` built on the preprod default (hot only, fixed before the lock) |
| T72 *new* | The `ada` goal on **mainnet** with an **encrypted message** (`--message … --encrypt --network mainnet`): 1 ADA from the cold Cardano wallet to a wallet of the owner's, over light; the message encrypted on Tails (`cardano-message`), only the ciphertext sent to the hot side | **Passed** 2026-12-19: `61f89360…6c19`, block 14,352,067, fee 0.176765 ADA; the metadata on Cardanoscan is label 674 `{"enc":"basic","msg":[two 64-character lines]}` |
| T73 *new* | The `ada` goal to a **Byron** (Daedalus `Ddz…`) recipient on mainnet, with an encrypted message: 1.1 ADA | **Passed** 2026-12-19: `d4075abc…14ba`, block 14,352,108, fee 0.188337 ADA (364 characters of ciphertext). Found first: 1 ADA is below the minimum for an output to a 76-byte address (1.051640 ADA), and `cardano-build` crashed on it instead of saying so (fixed: it now names the minimum) |
| T74 *new* | **Demeter's Midnight Preprod endpoints** (beta, opened 2026-12-23; free tier): GraphQL (`midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql`, HTTP and WebSocket) and RPC (`wss://midnight-preprod.midnight-rpc-m1.dmtr.host`), then `hot-watch` for the Preprod cold address through them (`INDEXER_HTTP_URL`, `INDEXER_WS_URL`, `NODE_URL` with the key as the first label of each host: `https://<key>.midnight-preprod…`) | **Passed** 2026-12-23, read-only: both at the tip; block 3,962,000 has the same hash as the own node (NODE-BOX.md); a block subscription over WebSocket; RPC runtime 2001300 with `author_submitExtrinsic`. `hot-watch` took 7 s: 3 coins, 14,892 NIGHT, a v2 snapshot at protocol 2001300, the Dec 15 Blockfrost snapshot less the 1-NIGHT spend of that session. The key works as a host label or a `dmtr-api-key` header, not as a query parameter; Cloudflare refuses Python's default User-Agent (error 1010). `redact.ts` now strips a key-like host label, path segment, user, password or query value of `INDEXER_HTTP_URL`, `INDEXER_WS_URL`, `NODE_URL` and `PROOF_SERVER_URL` from all output (2026-12-23, unit tested); still, never print these URLs. Not yet run: a submit through Demeter (a `transfer`), the sponsor's sync from it |

**How the new tests are run**

```bash
# T17: use the preprod snapshot but the wrong network. Expect "The snapshot is for network "preprod" but this run is set to ..."
MIDNIGHT_NETWORK=preview node dist/cold-transfer.js <a preview address> 1000000
# T18: with a preprod cold-public.json in the folder. Expect "... is for network "preprod" but MIDNIGHT_NETWORK is "preview""
# and no sync starting
MIDNIGHT_NETWORK=preview npm run hot:sponsor-submit
# T19: ask for far more than the snapshot lists. Expect "The snapshot holds only ... and ... was requested."
node dist/cold-transfer.js <address> 999999999999999
```

T20: run `node dist/sponsor-submit.js tx.hex --dry-run` and compare the From, To and Change addresses and amounts with what
`cold-transfer` showed before you typed `SEND`.

T21: run `sponsor-submit` and answer anything but `SUBMIT`, then run it again straight away. The second run should balance
without a "could not balance dust" error. Compare the DUST balance it printed with the sponsor's balance after a real submit.
T22: after a successful submit, run `hot-watch` for a new snapshot, then `sponsor-submit tx.hex --dry-run`.
T23: `npm run hot:sponsor-submit 2>&1 | grep -c "$BLOCKFROST_PROJECT_ID"` should print `0`, even when the node connection drops.

### T2: what is in a snapshot

A snapshot is one JSON object with five fields: `publicKey` (the key, its address as hex, and its address as text), `state`
(the wallet's available and pending coins), `protocolVersion`, `appliedId` and `networkId`. Each coin lists its value, owner,
token type, the hash of the transaction that created it, and when it was created. In the snapshot you sent, every
64-character hex value is accounted for: the public key, the address, the token type (all zeros means NIGHT) and one
transaction hash. The public key's SHA-256 equals the address, and the text address decodes to the same bytes as the hex
address, so that value is a public key and not a secret one. The snapshot does reveal your coins and their amounts,
which are public on the chain anyway. Keep it private for that reason.

### What "stale snapshot" means

A snapshot is a photo of the wallet's coins at the moment `hot-watch` saved it. It is **stale** once the real wallet has changed:
a coin in it has been spent, or new coins have arrived. For example, your snapshot lists one coin of 4,999.5 NIGHT. After you
send from it, that coin no longer exists, and a new snapshot would show the change coin instead.

Build a second transfer from the old snapshot and `cold-transfer` will happily choose the spent coin, because the cold machine
cannot see the chain. The network then rejects the transaction as a double spend. Nothing is lost, but the attempt is wasted.
New funds are also missing from an old snapshot, so you may be told the balance is too low. The cold machine has no way to tell
how old a snapshot is. The rule is simple: **take a fresh snapshot before every transfer.** T9 tests this.

### T12: what the wrong-network runs showed, and what changed

- `hot-watch` already refused a `cold-public.json` for another network. That worked.
- `cold-transfer` rejected a recipient address from the wrong network. But with an address that passed, it only said the snapshot
  did not mention this wallet's address. It never said the snapshot's network disagreed.
  **Now** it reads the snapshot first and stops with a message naming both networks, before touching any key. It also stops if the
  snapshot is for a different address, or holds less than the amount.
- `sponsor-submit` with the wrong `MIDNIGHT_NETWORK` started syncing a new sponsor wallet from scratch, and only failed later.
  **Now** `sponsor-register` and `sponsor-submit` check `cold-public.json` first and stop before any network traffic. They only
  read it if it exists in the current folder (or at `COLD_PUBLIC_FILE`), because the sponsor wallet is a separate wallet and
  does not need that file. Without it there is nothing to compare, so they cannot catch a wrong network on their own.

I could not find a way for `sponsor-submit` to read the network from `tx.hex` itself. The SDK may expose it, but I have not
confirmed that.

## 5. Building the cold bundle (online machine) and checking it (cold machine)

Everything the cold machine needs travels as one file, `cold-bundle.tar.gz`. Build it on the online machine using the same
Node tarball you will run offline. The examples use `node-v22.23.4-linux-x64.tar.gz`; substitute your own.

**On the online machine**

1. **Verify the Node tarball.** Download `SHASUMS256.txt` from https://nodejs.org/dist/v22.23.4/ into the same folder and check it.
   Also verify the signature with the release keys that nodejs.org lists.

   ```bash
   NODE_TGZ=~/Downloads/node-v22.23.4-linux-x64.tar.gz     # adjust
   PROJECT=~/path/to/cold-crossing                     # adjust
   cd "$(dirname "$NODE_TGZ")"
   grep node-v22.23.4-linux-x64.tar.gz SHASUMS256.txt | sha256sum -c -
   ```

2. **Use that exact Node to build.**

   ```bash
   mkdir -p ~/node22 && tar -xzf "$NODE_TGZ" -C ~/node22
   export PATH="$HOME/node22/node-v22.23.4-linux-x64/bin:$PATH"
   node --version                      # must print v22.23.4
   cd "$PROJECT"
   npm ci --ignore-scripts             # all dependencies, including dev, from the lockfile; no install scripts
   npm run build                       # writes dist/, dist/receiver.html, dist/cold-page.html and dist/hot-page.html
   npm run -w @cold-crossing/contract compile:bridge   # only for the bridge (section 16): about 30 s
   npm run fetch:prover-keys           # prover-keys/: public files for shielded spends (section 13); with the bridge compiled, also its k = 13 parameters
   npm run copy:wnight                 # wnight/: the compiled contract and its key files (~68 MB), checked against the pins (section 14)
   npm run copy:bridge                 # bridge/: the bridge contract and its key files (~80 MB), checked against core/bridgepins.ts (section 16)
   ```

3. **Assemble a clean bundle.** It holds only production dependencies, so `typescript` and `jsqr` stay out of the offline machine.

   ```bash
   BUNDLE=~/cold-bundle
   rm -rf "$BUNDLE" && mkdir -p "$BUNDLE/cold-crossing"
   cp "$NODE_TGZ" "$BUNDLE/"
   cp packages/cold/bundle/package.json packages/cold/bundle/package-lock.json "$BUNDLE/cold-crossing/"
   cp -r dist "$BUNDLE/cold-crossing/"
   cp README.md "$BUNDLE/cold-crossing/"
   cp -r prover-keys "$BUNDLE/cold-crossing/"    # only needed for shielded spends (section 13) and wnight (section 14)
   cp -r wnight "$BUNDLE/cold-crossing/"         # only needed to wrap or redeem wNIGHT (section 14)
   cp -r bridge "$BUNDLE/cold-crossing/"         # only needed for the bridge's cold steps (section 16)
   cd "$BUNDLE/cold-crossing"
   npm ci --omit=dev --ignore-scripts
   find node_modules \( -name '*.node' -o -name '*.so' \)    # expect only @msgpackr-extract/... (see below)
   du -sh .
   ```

   The bundle's `package.json` and lockfile come from `packages/cold/bundle/`, not the project root: the root lockfile
   also holds the wnight packages' tree, whose test kit npm 10 would otherwise pull onto the cold machine (Docker and SSH
   clients). The two hold the same versions; `npm test` checks it. With Node 22.23.4's npm the bundle has 122 packages (117 before `compact-runtime` and `zkir-v3` came in for wnight in phase 5, 119 before the SDK 2.0.1 upgrade).

   `package.json` is required offline because `"type": "module"` in it makes the `dist/*.js` files load as ES modules.
   Native files in the `find` output would need to match the cold CPU and glibc, so look into them before going on. The
   only ones expected are the prebuilt files of `@msgpackr-extract/msgpackr-extract-linux-x64`, an optional speed-up of
   `msgpackr` (wallet SDK → `@effect/platform` → `msgpackr`), which works without it. They were in the bundle before
   the merge too; this README used to say to expect none.
   If `--ignore-scripts` breaks a package that needs an install script, step 4 will fail and show it.

   The Python QR scanner (`tools/` and `pylibs/`) is added in step 5, just before packing, if you use it.

4. **Test the bundle with no network.** Use a throwaway phrase, on a copy so the bundle stays clean:

   ```bash
   mkdir -p /tmp/ct && tar -xzf "$BUNDLE/node-v22.23.4-linux-x64.tar.gz" -C /tmp/ct
   NODE=/tmp/ct/node-v22.23.4-linux-x64/bin/node
   rm -rf /tmp/ct/test && cp -r "$BUNDLE/cold-crossing" /tmp/ct/test && cd /tmp/ct/test
   COLD_MNEMONIC="$($NODE dist/keygen.js)" unshare -rn $NODE dist/cold-export-public.js
   # shielded spends (section 13): prints a mn_shield-addr_... address, offline
   COLD_MNEMONIC="$($NODE dist/keygen.js)" unshare -rn $NODE dist/cold-shielded-transfer.js --address
   ```

   `unshare -rn` runs it in a network namespace with no network. If it says "Operation not permitted", use `sudo unshare -n`
   instead, or turn Wi-Fi off. It should print a network and an address and write `cold-public.json` in `/tmp/ct/test`.

5. **Pack and hash.**

   **Optional: include the Python QR scanner.** If you use `tools/qr_scan.py` (section 7b), copy the `tools/` folder and the
   `pylibs/` folder into the bundle before packing. Build `pylibs/` first as described in 7b, for the Python version Tails
   reports (`python3 --version` on the cold machine):

   ```bash
   cp -r "$PROJECT/tools" "$BUNDLE/cold-crossing/"
   cp -r "$PROJECT/pylibs" "$BUNDLE/cold-crossing/"
   ```

   Then pack and hash. The archive includes `tools/` and `pylibs/` if you copied them:

   ```bash
   cd ~ && tar -czf cold-bundle.tar.gz cold-bundle
   sha256sum cold-bundle.tar.gz
   ```

   Write the hash down on paper. A hash file on the same USB stick proves nothing if the stick is tampered with.

6. **Copy `cold-bundle.tar.gz` to a USB stick.** Use one you use only for this, write-protected if it has a switch.

**What goes to the cold machine**

Only `cold-bundle.tar.gz`. It contains:

| In the bundle | Why |
|---|---|
| `node-v22.23.4-linux-x64.tar.gz` | The Node runtime |
| `cold-crossing/package.json` | Needed for ES module loading |
| `cold-crossing/package-lock.json` | Records exact versions |
| `cold-crossing/dist/` | The compiled scripts and `receiver.html` |
| `cold-crossing/node_modules/` | Production dependencies only |
| `cold-crossing/prover-keys/` | Public proving keys for shielded spends (section 13), with `SHA256SUMS`. Only if you spend shielded coins or use wnight |
| `cold-crossing/wnight/` | The compiled wnight contract and its proving keys (section 14), with `SHA256SUMS`. Only if you wrap or redeem wNIGHT (with the scripts or `dist/cold-page.html`, section 15) |
| `cold-crossing/tools/` | `qr_scan.py`, the Python QR scanner. Only if you use it |
| `cold-crossing/pylibs/` | The unzipped OpenCV and NumPy wheels. Only if you use the Python scanner |
| `cold-crossing/README.md` | These instructions, to read on the cold machine |

Leave out `packages/`, your dev `node_modules`, `.env`, any `wallet-state-*.json`, snapshots, your Blockfrost token, and
`cold-public.json`. Later the cold machine receives the snapshot (by QR or USB) and sends back `tx.hex`.
Rebuild and re-hash the bundle whenever the code changes.

**On the cold machine (Tails, Offline Mode)**

```bash
cd ~
# A rebuild: keep your small files first, then remove the old bundle (below). Skip this on a first install.
mkdir -p ~/keep; O=~/cold-bundle/cold-crossing
for f in cold-public.json cold-cardano.json address-book.enc; do [ -e "$O/$f" ] && cp -a "$O/$f" ~/keep/; done
[ -d "$O/bridge-work" ] && cp -a "$O/bridge-work" ~/keep/ && rm -rf ~/keep/bridge-work/optical-sessions
rm -rf ~/cold-bundle                    # never unpack over an older bundle (below)

sha256sum cold-bundle.tar.gz            # must match the number on your paper
tar -xzf cold-bundle.tar.gz && cd cold-bundle
tar -xzf node-v22.23.4-linux-x64.tar.gz
export PATH="$PWD/node-v22.23.4-linux-x64/bin:$PATH"
node --version                          # v22.23.4
cd cold-crossing
node -e "import('@midnightntwrk/wallet-sdk/ledger/v9').then(() => console.log('ledger loads'))"
# with the Python scanner:
PYTHONPATH=pylibs python3 -c "import cv2, numpy; print(cv2.__version__)"
# for shielded spends: every key file must say OK
(cd prover-keys && sha256sum -c SHA256SUMS)
# for wnight: every file must say OK
(cd wnight && sha256sum -c SHA256SUMS)
# A rebuild: put your small files back, then check that no stale nested package is left (prints "clean")
cp -a ~/keep/*.json ~/keep/address-book.enc . 2>/dev/null; [ -d ~/keep/bridge-work ] && cp -a ~/keep/bridge-work .
ls node_modules/@noble/curves/node_modules 2>/dev/null || echo clean
```

**Unpack into an empty place, never over an older bundle.** `tar` replaces the files the new bundle has but leaves every
file the old one had and the new one does not, and Node may load those: on 2026-12-13 a stale
`node_modules/@noble/curves/node_modules/@noble/hashes` from the 2026-12-01 bundle made `bridge-seal` fail with
"Uint8Array expected", although every script in `dist/` matched the new build. Tails' RAM has no room for two unpacked
bundles, so keep only the small files in `~/keep` (above): `cold-public.json`, `cold-cardano.json`, `address-book.enc`
and the bridge folder (`bridge-config.json`, `bridge-operator.json`, its own `cold-public.json` and the books; its old
session folders are left behind). Remove the old bundle, unpack the new one straight into your home folder, put the files
back, and delete `~/keep` once the new bundle works. Keep `~/keep` and a `--secrets` file (`OPTICAL-DESIGN.md`, G9) outside the
bundle folder, so they are never packed or replaced with it.

Run everything from your home folder. On Tails it is in RAM, so you copy the bundle again after each reboot unless you use
Persistent Storage. The `ledger loads` line is the check that matters for an older CPU: if it fails, keep the exact error.
Every package in `node_modules` can read your seed on the cold machine, so keep versions pinned and review what you install.
Treat the USB stick as untrusted when it returns from the hot side: the hot scripts validate `tx.hex` as plain hex before
parsing it.

## 6. Verified and still unverified

**Verified on Preprod before the ledger 9 upgrade (SDK 1.2.0, ledger 8):**

- `cold-transfer` builds, signs and finalizes offline with the stub services, and the proof stub is never called for an
  unshielded NIGHT transfer.
- The exported `publicKey`, `addressHex` and `address` are plain strings, and the hot machine can watch the address from them.
- The Blockfrost endpoints work with these scripts on Preprod.
- The whole flow: the public key goes to the hot machine and the sponsor is funded and registered for DUST. The hot machine's
  snapshot reaches the cold machine via Python scanner on Tails. The cold machine builds `tx.hex` and the hot machine submits.
- A tampered `tx.hex` is rejected, and a `tx.hex` submitted after its `TTL_MINUTES` is rejected.

**Verified on Preprod after the ledger 9 upgrade (SDK 2.0.0, ledger 9), 11 November 2026:**

- Sponsor first sync from scratch: ~9.5 h on Preprod. Shielded and DUST wallets crossed to ledger 9 on their own.
  Protocol phase after: `{"_tag":"Settled","version":"2000000"}`, 5000 DUST.
  **Note on protocol versions:** `cold-transfer` will always print "settled at protocol version 2000000" because
  the `assumeLedger9` probe hardcodes `V9NativeForkVersion` (2000000) rather than querying the network. The
  snapshot's `protocolVersion` field records the actual live network version (e.g. `2001100`). Both are ledger 9
  (≥ 2000000); the transaction format is the same; the discrepancy is expected and harmless.
- Full transfer flow end to end: `hot-watch` → `cold-transfer` → `sponsor-submit` → submit.
  Transaction `00ecd050673404bf3a25b187265858ccfa3b880df279d86c9259bb567ca74b6407` confirmed on-chain.
- Sponsor pipeline: `adoptTransaction`, `validateTransaction`, `estimateTransactionFee`, `balanceFinalizedTransaction`,
  `signRecipe`, `finalizeRecipe`, `submitTransaction`.
- `serializeState` / `restore` round-trip: state saved after the first sync and resumed on subsequent runs.
- QR transfer: `receiver.html` on ArchLinux (both directions), Python scanner on TailsOS (hot→cold snapshot).
- All `SDK2-UNVERIFIED` lines now cleared. `keys.ts:59` (same addresses): verified by the working end-to-end run.
  `keys.ts:73` (seed wipe): verified programmatically — `@scure/bip32` hashes the seed via HMAC-SHA512 on entry;
  the original buffer is never stored, so zeroing it has no effect on the derived keys.

**Still unverified:**

- **BIP-39 passphrase** on a wallet created elsewhere. Compare the address `cold-export-public` prints with the
  original wallet's before funding anything (section 3).
- **Custom tokens** (`--token`). The code path exists but nothing has sent one.
- **Networks other than Preprod.** For `undeployed` and `mainnet` only the wrong-network refusals were seen. On `preview`,
  a sponsor wallet's first sync was run (T60); nothing has been submitted there.
  Mainnet also needs its own DUST registration path (section 2).
- **T6, T8, T9, T10, T13, T14, T16, T17–T23** (see the test table). Key ones: stale snapshot (T9), sponsor failure
  modes (T13), duplicate submission (T14), network cross-checks (T17–T19).
- **What `sponsor-submit` shows (T20–T22):** the plan display ran on the successful transaction, but T20 (independent
  comparison with `cold-transfer` output) and T22 (stale snapshot warning) were not explicitly checked.
- The sponsor's DUST cap and regeneration rate lines read wallet internals and may not appear if the internal shape changes.
- What 1AM means by "fee 1 DUST" (section 9).
- **The cold page (`dist/cold-page.html`, sections 10 and 15): merged on 2026-12-01 and not yet run on a network or on
  Tails (T58).** The unshielded flow keeps the old page's code and checks (`coldpage/core.ts`), and `test:page` runs the old
  page's steps on it; what follows was verified with the old unshielded page. Three transfers verified, the rest not. The third, on 2026-11-30 with the current page (wallet SDK 2.0.1 build), landed too (T31). On 2026-11-13 two NIGHT transfers
  built and signed by the page on Tails (Tor Browser) were submitted by `sponsor-submit` and landed on Preprod (T30–T32), the
  second with the snapshot loaded as a file, the recipient address worked out from that wallet's recovery phrase (the page
  warned about it on the review), and `tx.hex` returned by QR with the same SHA-256 shown by the page and by `qr-decode`. The
  large clock and the emptying of fields on reload were tried on Tails and looked right. Still not run on a real network: a non-NIGHT token, the refusals on real files (T33), camera
  input, other browsers, and mainnet. The page builds the transaction with the ledger 9 package directly, not
  through the wallet SDK; after any SDK or ledger upgrade run `npm run test:sdk` and repeat T31.
- **The hot page (`tools/hot_server.py`, `dist/hot-page.html`, section 11): not yet run on a real network.** Tested only with
  stand-in scripts that copy prepared files and ask `sponsor-submit`'s question; the plan shown comes from the real
  `hot-inspect` reading a real ledger 9 transaction. Not run: a real `hot-watch` or `sponsor-submit` under the server (long
  first sync, real output, the real prompt), the landing check against the chain, camera input, Firefox (only Chromium tried),
  and mainnet (T34–T37).
- **Cold shielded spend (section 13): passed end to end on Preprod (2026-11-26).** Wallet A, as the cold wallet, sent
  wNIGHT to wallet B: `hot-zswap-feed` (T39), `cold-shielded-transfer` on the cold machine (about 7 minutes of proving,
  T41) and `sponsor-submit` (T42). Also passed: the cold core offline with a throwaway key (T41, T43); `--address` and funding (T40) and the spend from Tails
  (2026-11-28); the change coin found in the next feed and spent from Tails, proved in 5 min 51 s on a 2011 2-CPU laptop
  (2026-11-30, T41, T42). Not run: mainnet, coins received before the ledger 9 fork
  (refused by design), more than one input coin.
- **The operator's round: `bridge-plan`, `bridge-mint --lock`, `bridge-payout --burn`, `optical_cold.py settle` (section 16):
  passed over light on Preview and Preprod (T65, 2026-12-17).** Two rounds from Tails: one minting a lock, one minting,
  paying and marking; the books balanced against the real lock address both times, and the hot side's wait for a call
  to land held between acts. Not run yet: a round with the books off (tested with stand-ins only), `--max-payouts`, a
  mark left for the next round (the payout was listed in time), a round stopped halfway and resumed. **Young locks
  passed over light (T66, 2026-12-17):** a settle 3 blocks after a lock counted it and balanced; the next round minted
  it. Not run: a young lock refused by `checkYoung` (a scan and payout input that disagree; unit tested only).
  **A tranche passed over light (G8, T67, 2026-12-18):** `bridge-fee-split`, `tranche-pay` of 2 held payouts, the
  submitter alone at each opening (each on chain with its window as signed: `invalid_before` = the opening), a lost
  `bridge-held.json` rebuilt from the hot report, and `settle` marking both. Not run: `bridge-payout --start-in` alone,
  a window missed (submitter stopped or asleep), a refused payout signed again, Preprod refusing a payout submitted
  before its window (the submitter waits, so it was not tried), and the windows of their own length, to the second
  (changed after T67: unit tests only).
- **A bridge's networks (section 16): a test bridge passed on Preprod and Preview with it (2026-12-18, T69).** Each bridge
  takes its Cardano and Midnight networks from its config; mainnet behind `ALLOW_MAINNET=1`. Mainnet itself (`addr1`
  addresses, its slot clock, the mainnet Demeter settings, `cardano-sign --network mainnet`): **one 5 ADA round trip
  passed on mainnet (2026-12-19, T71).** Not yet run on mainnet: the 50 and 500 ADA sizes, `tranche-pay`, `bridge-register`.
- **Byron payout addresses (section 16): not yet run (2026-12-19).** Burn recipients may be Byron (`Ddz…`, `Ae2…`) wallet
  addresses; unit and helper tests only (made-up addresses checked by CSL and tools/addresses.py).
- **The `ada` goal's `--encrypt`, a Byron recipient and `--network mainnet` (section 16): passed on mainnet over light
  (2026-12-19, T72, T73).** An encrypted message to a wallet of the owner's, then 1.1 ADA with an encrypted message to a
  Daedalus `Ddz…` address. Not yet run: a plain (unencrypted) `--message`, an `Ae2…` recipient, the `ada` goal's preprod
  path with a message. An output to a long address needs more than 1 ADA (1.051640 for a Daedalus one).
- **An ADA bridge (section 16): passed on Preprod and Preview over light (2026-12-18, T68)**: bridge 1, one lock of 5 ADA,
  its mint, a burn, the payout of exactly 5 ADA and its mark. Not yet run: the 50 and 500 ADA sizes, a payout that has to
  split a larger lock coin, `tranche-pay` on an ADA bridge. Mainnet comes after the networks change (section 16).
- **Several bridges, `bridge-register`, `bridge-discover` (section 16): recovery of bridge 0 passed on Preprod (2026-12-08,
  T64)**: registered, found again from the two phrases, and its config rebuilt identical apart from `bridgeIndex` and
  `deployedAt`. A second bridge (N = 1, its own account) ran end to end in T68; not run: its registration and recovery, and a bridge step from a rebuilt config.
- **`dust-watch` (section 12): the listing passed on Preprod (T38, 2026-11-13); the estimate is unconfirmed.** Blockfrost
  serves the `dustGenerations` subscription and ends the stream by itself. The estimate was consistent with the cap but has
  not been compared with the balance a wallet reports. Not run: an address with no registration, the other networks, mainnet.
- `qr_scan.py --clipboard`: used on Tails on 2026-11-13 to paste a snapshot into the cold page, which accepted it. Which
  clipboard tool it used there (`wl-copy`, `xclip`, `xsel` or the Tk window) was not noted; the other paths are checked only
  with fake tools.

## 7. QR transfer instead of a USB stick

With QR transfer, nothing that has touched the hot machine is ever plugged into the cold machine.
Data crosses the gap through a camera, as text frames that are checked before anything uses them.

**What the checks cover:** each frame must match a strict format, all frames must belong to one
transfer, the SHA-256 must match, decompression is capped (4 MiB by default), and `qr-decode`
checks the content type (`tx` must be hex, `snapshot` must be a JSON object).
**What they don't cover:** the snapshot still goes to the SDK's `restore`, which parses it. A
hostile snapshot should at worst make the transfer fail (see tests T9 and T10), but that parsing
is SDK code I have not audited.

`npm run build` also writes `dist/receiver.html`: one offline page with the QR decoder inlined.
Copy it to both machines. `qr-send` needs only the production dependencies (`qrcode-generator`
has none of its own), so it also works from the cold bundle.

**Cold to hot: the public key**

`cold-public.json` contains only the wallet's public key — no secrets. Copy it to the hot machine by USB or QR. For QR, any 1–12 letter kind label works (the receiver page labels the download with it):

```bash
# cold
node dist/qr-send.js pubkey cold-public.json --html public-key-qr.html
# open public-key-qr.html in the cold browser (or use --term)
# hot: open dist/receiver.html, Start camera, aim at the cold screen, download the file
node dist/qr-decode.js received-pubkey-XXXXXX.mqr cold-public.json
```

**Hot to cold: the snapshot**

```bash
# hot
node dist/qr-send.js snapshot cold-unshielded.snapshot.json --html snapshot-qr.html
# open snapshot-qr.html in a browser, full screen
# cold: open dist/receiver.html in the browser, press Start camera, aim at the hot screen
#       until every square is green, then download the file (received-snapshot-XXXXXX.mqr)
node dist/qr-decode.js received-snapshot-XXXXXX.mqr cold-unshielded.snapshot.json
```

**Cold to hot: the transaction**

```bash
# cold
node dist/qr-send.js tx tx.hex --html tx-qr.html      # open it in the cold browser (or use --term)
# hot: open dist/receiver.html, Start camera, aim at the cold screen, download the file
node dist/qr-decode.js received-tx-XXXXXX.mqr tx.hex
```

`qr-send` prints the first 16 hex characters of the file's SHA-256, and `qr-decode` prints the
same for the file it rebuilt. Compare them by eye; they must match. The cold page (section 10) shows the same value:
next to the QR codes it sends, and in the snapshot checks for frames it receives. `qr_scan.py` does not print it: it only
collects frames and never decompresses them, so the value appears where the frames are decoded (`qr-decode` or the page).

**Testing without a camera:** `qr-send ... --mqr frames.mqr`, then `qr-decode frames.mqr out`.
You can also paste the frames into the receiver page's paste box.

**Tips:** frames can arrive in any order and repeats are ignored, so just keep the camera on the
screen until all squares are green. Raise the screen brightness. Use the frame-time slider on the
sender page if frames are missed. `--chunk 200` makes smaller codes (easier in a terminal);
`--chunk 500` makes fewer, denser ones.

**Large files.** One transfer can hold up to 9,999 frames. Each frame carries about 225 bytes of data that cannot
be compressed at `--chunk 300`, or about 750 bytes at `--chunk 1000`, so the ceiling is roughly 2 MB for
random or already-compressed data. The decoder refuses output above 4 MiB unless you pass `--max-bytes`.
Being allowed is not the same as being practical:

- **Time.** At the default 2 frames per second, 8,892 frames is about 74 minutes for one pass of the sender.
- **A missed frame costs a whole pass.** The sender just loops, and the receiver has no way to ask for one frame
  again. With thousands of frames, nearly every pass misses a few. `receiver.html` outlines the frame it read last
  and says how many frames until the next missing one comes round, so you know how long to keep the camera on it.
- **Split big files instead.** Each part is a separate, checked transfer:

```bash
split -b 200K -d file.bin part-                  # creates part-00, part-01, ...
node dist/qr-send.js bin part-00 --html p00.html # send each part; decode each to its own file
cat part-* > file.bin                            # on the receiving machine, in order
sha256sum file.bin                               # must match the sender's file
```

For anything much larger, USB is the better tool.

**Verified (SDK 1):** public key and `tx.hex` cold→hot; snapshot hot→cold via Python scanner on Tails.
**Verified (SDK 2, 11 Nov 2026):** snapshot hot→cold via `receiver.html` on ArchLinux dev machine and Python scanner
on TailsOS; `tx.hex` cold→hot via `qr-send` HTML on cold and `receiver.html` on ArchLinux hot machine.
An offline machine's browser may not give `receiver.html` camera access (for example, Tails does not); use the Python scanner in that case (section 7b). USB still works as a fallback.

## 7b. Python scanner (when the browser cannot use the camera)

`receiver.html` needs the browser to allow camera access, and the offline machine's browser may not (for example, Tails does not allow this). `tools/qr_scan.py` does
the same job from the command line using OpenCV. You only need it on the machine that receives the
snapshot (hot to cold). The cold-to-hot direction can use `receiver.html` in an ordinary browser on the hot machine.

**1. Check the offline machine first**

```bash
python3 --version          # note the major.minor, for example 3.11
ls -l /dev/video*          # a device must be listed; if nothing is, the offline machine cannot see a camera
```

If the device exists but opening it later says "permission denied", check `groups` and who owns `/dev/video0`.

**2. Prepare the libraries on the online machine.** Set `PYVER` to the version from step 1. The ABI tag is derived
from it so the two cannot disagree (a mismatch makes NumPy "not found"):

```bash
PYVER=3.11; ABI=cp${PYVER//./}          # 3.11 -> cp311, 3.9 -> cp39
python3 -m pip download --only-binary=:all: --python-version "$PYVER" --implementation cp \
  --abi "$ABI" --abi abi3 --abi none \
  --platform manylinux_2_28_x86_64 --platform manylinux_2_27_x86_64 --platform manylinux2014_x86_64 \
  "opencv-python>=4.8,<5" numpy -d wheels
mkdir pylibs && for w in wheels/*.whl; do unzip -q "$w" -d pylibs; done
```

`fetch-python-QR-libs.sh` in the repo root automates the above for the current offline machine's platform. The steps inside are specific to that platform; treat it as a reference rather than a universal script if your offline machine differs.

Each backslash must be the last character on its line (no trailing space). If you type the command on one line,
leave the backslashes out. The `<5` keeps OpenCV on the 4.x series this was tested with; OpenCV 5 is untested.
If `python3 --version` on the offline machine reports 3.9, that is probably an old, unsupported Tails release: update Tails first.

A wheel is a zip file, so unzipping it is enough: nothing is installed and no install script runs. Use
`opencv-python-headless` instead of `opencv-python` if you do not need the `--preview` window; it is smaller
and has no GUI dependencies. OpenCV 4.8 or newer matters: it has the better QR detector the script prefers.
Copy `tools/qr_scan.py` and `pylibs/` into your cold bundle.
If the online machine runs the same Python version, check that the libraries load there:

```bash
PYTHONPATH=pylibs python3 -c "import cv2, numpy; print(cv2.__version__, hasattr(cv2, 'QRCodeDetectorAruco'))"
```

**3. On the offline (cold) machine**

```bash
PYTHONPATH=pylibs python3 tools/qr_scan.py --preview
# when it finishes:
node dist/qr-decode.js received-snapshot-XXXXXX.mqr cold-unshielded.snapshot.json
```

Open the sender page on the hot machine (`qr-send ... --html`), make it full screen, turn the brightness up, and hold
that screen so it fills the cold machine's camera view. The `--preview` flag opens a window showing what the camera
sees, which makes it easier to aim and confirm codes are being read. Without it the script prints
"Received N of M frames" for each new frame and "No QR code readable yet" every few seconds when it sees nothing.
Frames can come in any order and repeats are ignored, so keep it steady until it reports all of them.

Options: `--device /dev/video0` (or another index), `--out-dir`, `--timeout SECONDS`, `--preview`, `--clipboard`. If dense
codes are hard to read, make them smaller on the sender (`qr-send ... --chunk 200`) and give the camera more room.

`--clipboard` also puts the frames on the clipboard once the checksum passes, for pages that accept pasted MQR1
text (for example the DUST registration cold page). The `.mqr` file is written either way. It uses `wl-copy`
(Wayland), `xclip` or `xsel` if one is installed; otherwise it opens a small tkinter window that holds the
clipboard until you click *Done* (a Linux clipboard disappears when the program that owns it exits). If none of
these works, it says so and you load the `.mqr` file instead. The frames are not secret, but anything on the
clipboard can be read by other programs in the session.

**Security: this widens what the cold machine parses.** `receiver.html` runs inside a browser sandbox. This script
runs OpenCV's native image and QR code in a normal process. The script itself accepts only text that matches the
exact frame format, but the QR decoding underneath is a large C++ library handling images that the hot machine
controls. A crafted image could in principle exploit a bug in it. If it did, assume the whole offline session is
compromised, including any recovery phrase you type later in that session. Reasonable ways to handle that:

- Run the scanner before you enter any secret in that session, in a terminal where no secret variable is set.
  This helps less than it sounds, because the session is still the same one.
- Use it for test wallets and small amounts, and use USB (sections 3 to 5) for anything you cannot lose.
- Never run it as root, and keep `PYTHONPATH` pointing at libraries you downloaded and checked yourself.

**What was tested.** The frame logic, cross-checked against the Node implementation. OpenCV 4.13 reading generated
dense codes under rotation, blur and noise (the Aruco detector read every 77-module code except one under the heaviest blur
and noise, and the older detector, which the script uses only when Aruco is missing, missed a few in every case). The camera
loop against a simulated webcam, with the output decoded by `qr-decode` to the identical file. **Verified by you:** it works
with a real camera on a TailsOS cold machine (a 2011 CPU), with wheels downloaded for that machine's Python version.

## 8. Audible alerts and progress (`sponsor-sync`, `sponsor-register`, `sponsor-submit`)

Both scripts make sounds during long operations so you can step away and return when needed.

**`sponsor-register`**
- **First sync done:** three beeps once `waitForSyncedState` completes on a first-time run (whether or not the protocol check that follows succeeds). Subsequent runs that resume from a saved state do not beep here.

**`sponsor-submit`**
- **First sync done:** three beeps immediately after the wallet state is saved on a first-time run, before any further checks. Lets you know the long sync finished even if the script then exits early (e.g. expired `tx.hex`).
- **Prompt ready:** one beep when the `SUBMIT` prompt appears, then another every 20 seconds until you answer.
- **Finished:** two beeps when the submission (or dry run) completes.

All three sync the sponsor the same way (`syncAndSave` in `packages/hot/src/wallet.ts`, after the wnight project's sync):

- They say first whether they resume from a saved state (and when it was saved) or start from scratch.
- A progress line, printed whenever a part finishes and otherwise every `MIDNIGHT_SYNC_LOG_INTERVAL_MS` (15 s):
  `Sync (840 s): shielded done, unshielded 99.9%, dust 41.7% (update 5120)`. A quiet indexer sends nothing for minutes;
  the line is then repeated with "no new update". The percentage can dip briefly, as new blocks raise the target.
- What is synced so far is saved every `MIDNIGHT_WALLET_SAVE_INTERVAL_MS` (5 minutes), on Ctrl-C (and on the hot page's Stop),
  and if the sync fails. An interrupted first sync resumes from the last save. Ctrl-C twice quits without saving.
- **A fresh sponsor's DUST wallet starts at the ledger 9 fork.** The fork emptied the DUST state and re-issued live DUST as
  ledger 9 events, so the ledger 8 DUST history (most of the old ~9.5 h first sync) holds nothing the sponsor needs.
  `packages/hot/src/dustfork.ts` finds that point on the DUST event timeline once (about 20 s on Preprod through Blockfrost) and caches
  it in `.wallet-state/dust-fork-<network>-<indexer host>.json` (public chain data, checked against the chain on each use).
  A restored wallet resumes from its own cursor and is not affected. The shielded wallet still syncs from the start.
- **Done means all three parts strictly complete.** A sync that receives no update at all for `MIDNIGHT_SYNC_STALL_TIMEOUT_MS`
  (30 minutes) stops as stalled, after saving. The limit is per update, not for the whole sync, so a long first sync is never cut off.
- "Synced in N s (U updates)" when done, and the state is saved.
- **Where the state is saved:** `.wallet-state/<network>-<address>.json` in the folder (`MIDNIGHT_WALLET_STATE_DIR` to put it
  elsewhere), stamped with the indexer's host and a block. Before resuming, the script checks that this indexer still has that
  block; if not (another indexer, or a network reset), it syncs afresh. An older `wallet-state-<address>.json` in the folder is
  read once; the next save writes the new file and removes the old one. The wnight CLI (`packages/wnight-cli`) uses the same
  folder in the repository root, so a wallet synced by one side is resumed by the other.

| Setting | Effect |
|---|---|
| `NO_BEEP=1` | Turns all beeps off |
| `BEEP_CMD="..."` | Also runs this command at each beep, for when the terminal bell is muted |
| `MIDNIGHT_SYNC_LOG_INTERVAL_MS=60000` | Print a sync progress line at most this often (default 15000; a part finishing always prints) |
| `MIDNIGHT_WALLET_SAVE_INTERVAL_MS=600000` | Save sync progress this often (default 300000) |
| `MIDNIGHT_SYNC_STALL_TIMEOUT_MS=3600000` | Stop a sync that gets no update for this long (default 1800000, at least 60000) |
| `MIDNIGHT_WALLET_STATE_DIR=...` | Where saved states and the DUST fork cache go (default `.wallet-state` in the folder) |
| `DUST_FORK_SEARCH=off` | A fresh sponsor replays the ledger 8 DUST history, as before (slow) |
| `DUST_FORK_PROBE_TIMEOUT_MS` | How long one indexer request of the fork search may take (default 120000, 3 tries each) |
| `LOG_VERBOSE=1` | Show the full SDK log output instead of collapsing `Wallet.Sync` / `API-WS` lines. Applies to all scripts, including `cold-transfer`. |

```bash
NO_BEEP=1 npm run hot:sponsor-submit
BEEP_CMD="paplay /usr/share/sounds/freedesktop/stereo/complete.oga" npm run hot:sponsor-submit
LOG_VERBOSE=1 node dist/cold-transfer.js ...    # see the full SDK connection error details
```

`BEEP_CMD` runs through your shell, so only set it yourself, in your own terminal. The beep is the
terminal bell character, so if you hear nothing, check that your terminal's bell is enabled (in GNOME
Terminal, in the profile preferences). The beep is written only when output goes to a terminal.

**Why the script is slow, and what to look at:**

- **No saved state.** The first run syncs the whole chain (the DUST part from the ledger 9 fork only). Running
  `sponsor-sync` or `sponsor-register` to completion saves the state; `sponsor-submit` then resumes from it. If the startup line says "No saved state"
  after a completed register run, the state file name differs between the two scripts; report it.
- **A stale saved state.** Only the gap since the last save needs syncing, so this should be quicker.
- **Blockfrost sync lag.** The docs say that on an idle subscription the indexer reports unshielded sync
  progress less often, backing off to about 4 minutes (up to about 5 with jitter). So the wallet's "fully
  synced" signal can lag a few minutes behind, even with a fresh saved state. Part of the wait may be this,
  and not something to fix.
- **Proving after you type `SUBMIT`.** The sponsor's DUST spend is proved on the proof server. The docs
  say proving can take several minutes in the worst case; a proof server on another machine adds
  network time.

`cold-transfer` does not beep: its prompt appears immediately.

## 9. Reading the `sponsor-submit` output

**UTXOs.** A UTXO is one coin in a wallet, and the wallet's balance is the sum of its coins. The `UTXOs:` list shows the From
wallet's coins (from the snapshot file). `[spent]` marks the coins this transaction uses up and `[kept]` the ones it leaves
alone. The short id is the first eight characters of the transaction that created the coin, then its output number. Without a
usable snapshot only the spent coins are listed, from the transaction itself, and the rest of the wallet is unknown.

**Change.** When a coin is larger than what you send, the rest returns to the sender as a new coin: that is the change.
`cold-transfer` has no option for a different change address. The SDK's `transferTransaction` takes the outputs, the keys, a
`ttl` and `payFees`, and I found no setting for one. The `Change` line only labels the output that goes back to the From address.

**"Fallible".** A Midnight transaction has a guaranteed part, which always applies once the transaction is included, and fallible
parts, which can fail without cancelling the whole transaction. The fee is taken in the guaranteed part. The SDK puts the
recipient's output of a plain transfer in a fallible part by default, which is why you saw `[fallible section]` next to `To:`.
It is now a single note instead of a tag on that line. If that part failed (for example, a coin had already been spent), the
fee would still be taken but the transfer would not happen; I read in the Manage DUST guide that the indexer reports this as a
partial success. Nothing for you to do: it is the normal shape of a transfer from this SDK.

**The DUST fee.** It comes from the sponsor wallet, the only wallet holding DUST. The cold wallet pays nothing in DUST because
it builds with `payFees: false`. Its address is the `Sponsor DUST address` line. Your run:

| Figure | What it is | Value |
|---|---|---|
| Declared fee | What the wallet takes from its DUST. A DUST spend gets no refund | 0.300000000000001 DUST |
| of which overhead | `ADDITIONAL_FEE_OVERHEAD` in `config.ts` | 0.300000000000000 DUST |
| of which price and margin | What the ledger charges, and what block explorers show | 1 SPECK |

One DUST is 10^15 SPECK, so 1 SPECK is far too small to notice. The explorer's "1 SPECK" is the ledger's price. It never sees the
overhead, which is the part the sponsor really pays.

**Why the sponsor's balance did not move.** Your sponsor held exactly 30,000 DUST. My inference is that this is its cap, because
the cap is 5 DUST per registered NIGHT, which would mean 6,000 NIGHT registered. A wallet below its cap regenerates DUST
continuously, at about 0.0496 DUST per second for a 30,000 cap if the fill time is the 604,815 seconds I used. At that rate 0.3
DUST is earned back in about six seconds, so by the time you looked the balance was full again. The script reads the real cap
and rate when it can and prints them, along with the refill time.

**1AM showing "1 DUST".** I cannot see how 1AM computes it. The number equals the explorer's raw 1 SPECK, so my best guess is the
same value shown with the wrong unit. The authority is the transaction itself: the `Declared fee in the final transaction` line
comes from the DUST spends inside it. Because the sponsor refills so fast, even a true 1 DUST would not show in its balance, so
the balance cannot settle this; the declared fee can.

**Lowering the overhead.** Each transfer costs the sponsor the whole 0.3 DUST overhead. You can change
`ADDITIONAL_FEE_OVERHEAD` in `config.ts`. It is a safety margin: if the fee the ledger requires rose above what was declared,
the transaction would be rejected. I have not tested a lower value, and with a full 30,000 DUST that refills in seconds there
is little reason to change it.

**`Wallet.Sync: [object CloseEvent]`.** The WebSocket connection to the indexer dropped while syncing. The SDK reconnects and
carries on, and your run still reached "Synced". It matters only if the sync never finishes.

**Tokens in logs.** Your log contained your Blockfrost token because the node library prints its connection URL when it
disconnects. The scripts now redact it (section 2). Revoke any token that has been posted anywhere.

## 10. Cold page: the cold side in a browser

`npm run build` also writes `dist/cold-page.html`: one self-contained file (about 28 MB) that does what `cold-export-public`,
`cold-transfer`, `cold-shielded-transfer`, `cold-deposit` and `cold-redeem` do, in a browser, with no Node on the cold
machine. Until phase 6 the unshielded transfer had a page of its own (about 15 MB, ledger only); the two were merged into
this one (owner's choice, 2026-12-01). **Status: the merged page is tested offline only (`test:page`, T54 to T57). The old
unshielded page made two NIGHT transfers on Tails that landed on Preprod (T30–T32, 2026-11-13); the merged page has not yet
run on Tails or on a network.** Section 15 has the shielded flows; this section the page and the unshielded transfer.

**What it is.** The page holds the ledger 9, zkir v2 and zkir v3 WebAssembly modules, the onchain runtime v4,
`compact-runtime` and the wnight contract (inlined only if its hash is the pinned one in `core/wnightpins.ts`), and a few
plain-JavaScript libraries: `@scure/bip39`, `@scure/bip32` and the SDK's HD package for the keys, `fflate` and
`@noble/hashes` for QR frames, `qrcode-generator` and `jsqr` for the codes. The build prints the list and the file's
SHA-256. It does **not** contain the wallet SDK's wallets or its network code. It builds an unshielded transfer with the
same ledger calls the SDK makes with `payFees: false` (`packages/cold/src/coldpage/core.ts`; `cold-transfer.ts` is the
reference), and the shielded flows with the Node scripts' own code (section 15). The proving key files are not inside it:
an unshielded transfer needs none.

**No network.** Nothing is loaded from outside the file, and its security policy (`connect-src 'none'`) makes the browser refuse
any connection the page might attempt. `test:page` checks both. The policy is a second lock: the machine should still be offline.

**Using it on Tails.** Tor Browser can only open files in `~/Tor Browser/`, and WebAssembly needs security level Standard.
The key files are only needed for the shielded flows (section 15).

```bash
cd ~/cold-bundle/cold-crossing
sha256sum dist/cold-page.html                   # compare with the build's
(cd prover-keys && sha256sum -c SHA256SUMS) && (cd wnight && sha256sum -c SHA256SUMS)
mkdir -p ~/"Tor Browser"/cold
cp dist/cold-page.html ~/"Tor Browser"/cold/
find prover-keys wnight -type f ! -name SHA256SUMS -exec cp {} ~/"Tor Browser"/cold/ \;
ls ~/"Tor Browser"/cold/                        # the page and 15 key files
```

Both folders have a `SHA256SUMS`, so only the key files go into the one folder; the page checks each file against its
own pins anyway. Files from the hot machine (snapshot, feeds) go into the same folder before you load them.

1. **Your wallet:** open `~/Tor Browser/cold/cold-page.html`, choose the network, type the recovery phrase and passphrase,
   press *Derive addresses*. Compare both addresses with the ones you know. The first time, take `cold-public.json` to the
   hot machine (download, or QR kind `pubkey`) for `hot-watch`: an unshielded transfer and a wrap need it.
2. **Key files:** only for a shielded send, a wrap or a redeem (section 15). Skip for an unshielded transfer.
3. **From the hot machine:** for an unshielded transfer, a fresh `cold-unshielded.snapshot.json` from `hot-watch` (hot page
   step 2a). Load or drop the file, paste it, paste the `.mqr` frames from `tools/qr_scan.py` (`--clipboard` puts them on the
   clipboard), or scan with the camera if the browser can use one (Tails cannot). The page tells a snapshot and the two
   feeds apart by content and says, for each, what it found.
4. **What to do:** *Unshielded transfer*: recipient, token, amount in the smallest unit (STAR for NIGHT), validity in
   minutes. If the recipient is another wallet of yours and you have its recovery phrase but not its address, open *Or work
   out the recipient address from the recipient wallet's recovery phrase*: the page fills in the address and clears the
   phrase. Only the address is worked out; nothing is signed with that phrase. A mistyped passphrase gives a different,
   empty wallet with no warning, so compare the address when you can.
5. **Review:** the plan, the coins it spends, and the cold machine's clock in large type: check it, because the expiry is
   counted from it. Type `SEND` and press *Sign*. The page signs, decodes its own result again and compares it with the plan.
6. **Take it to the hot machine:** `tx.hex` as text, as a download and as QR codes (kind `tx`). Run `sponsor-submit` as
   usual (or hot page steps 3 and 4).

**Checks it keeps for an unshielded transfer** (the same rules as `cold-transfer`, plus one): the snapshot must be for the
chosen network, for the derived address, and at protocol version 2000000 or above, and hold coins; pending coins give a
warning; the recipient must be an unshielded address of the chosen network; the amount is digits (or proper thousands
commas) and no more than the snapshot holds; mainnet needs a box ticked; nothing is signed without a typed `SEND`; the
prover the ledger is given only rejects. New: after signing, the bytes are decoded and refused unless they spend exactly the
planned coins with this wallet's key, pay exactly the planned outputs, carry the planned expiry, and contain nothing else.
QR input goes through the same frame checks as `qr-decode` (one session, SHA-256, 4 MB decompression limit).

**What it cannot check.** How old the snapshot is: a transfer built from a stale one is refused by the network (nothing is
lost). And the clock: the expiry is set from the cold machine's clock, which the page shows before you sign.

**Differences from the Node scripts.** The keys are held in the page's memory between *Derive addresses* and editing the
phrase, pressing *Clear everything* or closing the tab; the Node scripts hold them for a few seconds. A browser is a larger
program than Node with its own history and extensions: use a private window with no extensions, and close it afterwards.
The page stores nothing (no cookies, no local storage). On Tor Browser the "Safer" and "Safest" levels turn WebAssembly
off, and the page then says it could not start. It is about 28 MB and starts four WebAssembly modules, so it takes longer to
open than the old unshielded page did.

**Tests.** `npm test` covers the page's pure code (amounts, addresses, coin choice, snapshot checks, telling the inputs apart,
QR frames in both directions between Node and the page). `npm run test:sdk` builds the same unshielded transfer with the
page's code and with the SDK facade (random throwaway keys, made-up snapshots; NIGHT with change, several coins, exact
amount, another token) and compares them, checks keys, addresses and `cold-public.json` against the Node scripts, and the
wrap's NIGHT inputs against the SDK balancer. `npm run test:page` drives the built page in headless Chromium through two
unshielded transfers and a proved wrap and checks the output with the Node code. All three use fake data: none of them is
a run on a network.

**After a wallet SDK or ledger upgrade**, run `test:sdk` before trusting a new page: it is what notices if the SDK starts
building transfers differently from the page.

## 11. Hot page: the hot side in a browser

`python3 tools/hot_server.py` serves `dist/hot-page.html` on this computer only and starts the hot scripts for you.
**Status: built and tested with stand-in scripts only; not yet run on a real network (T34–T37).** The scripts it starts
(`hot-watch`, `sponsor-submit`) are the verified ones, unchanged; what is new is the server, the page and `hot-inspect`.
`sponsor-register` is not in the page: run it from the terminal as before.

**Starting it.** Use the terminal where you would run the hot scripts, with the same variables set the same way
(`read -rs`, one at a time, then `export`):

```bash
export MIDNIGHT_NETWORK=preprod
read -rs BLOCKFROST_PROJECT_ID; export BLOCKFROST_PROJECT_ID
read -rs SPONSOR_MNEMONIC; export SPONSOR_MNEMONIC          # and SPONSOR_PASSPHRASE if it has one
python3 tools/hot_server.py                                  # options: --dir <folder> --port 8765 --node <path>
```

It prints the network, the folder, the page's SHA-256 and a URL such as `http://127.0.0.1:8765/#<token>`. Open that whole
URL in a browser on the same machine. The proof server must be running for step 4, as for `sponsor-submit`. Stop the
server with Ctrl+C; a script that is still running is stopped with it. `--dir` is the folder the scripts run in:
`cold-public.json`, the snapshot, `tx.hex` and the sponsor's `.wallet-state/` live there (default: the current folder).

**The steps on the page**

0. **This server:** shows the sponsor's address, which the server learns once at start from `sponsor-sync --address`
   (derived from `SPONSOR_MNEMONIC`, offline, nothing saved; the terminal prints it as `Sponsor:`). It lists the saved
   wallet states in the folder (address and age, from the file names), the sponsor's first and marked "the sponsor's",
   any other as "another wallet's" (step 4 does not use those), and warns when the sponsor has none. *Sync the sponsor now* runs `sponsor-sync` (no arguments), so step 4 later only catches up; start it
   first. *Stop* saves what it has so far.

   **What are you doing on the cold machine?** Choose the goal, and the page shows only the steps it needs (*Show every
   step* is the default):

   | Goal | Steps | Files for the cold machine |
   |---|---|---|
   | Unshielded transfer | 1, 2a, 3, 4, 5 | `cold-unshielded.snapshot.json` |
   | Wrap | 1, 2a, 2b (contract feed), 3, 4, 5 | `cold-unshielded.snapshot.json`, `cold-contract.feed.json` |
   | Send shielded | 2b (zswap feed), 3, 4 | `cold-zswap.feed.json` |
   | Redeem | 2b (both feeds), 3, 4 | `cold-zswap.feed.json`, `cold-contract.feed.json` |

   All four are done on the one cold page (sections 10 and 15).

   A shielded send and a redeem need no `cold-public.json`: step 3 opens without it.
1. **Public key file:** receive `cold-public.json` from the cold page (QR kind `pubkey`, a file, or paste). Once per
   wallet.
2a. **Snapshot:** *Take a snapshot* runs `hot-watch` and shows its output. Then *Show as QR for the cold machine* (kind
   `snapshot`) or download it. The SHA-256 shown is the one the cold page shows when it reads the snapshot.
3. **Signed transfer:** receive `tx.hex` from the cold page (QR kind `tx`, a file, or paste). The page shows its SHA-256 and
   the same plan `sponsor-submit` prints (From, coins, To, Change, expiry).
4. **Submit:** *Start sponsor-submit* runs the script and shows its output as it comes, including the long first sync. When
   it asks, type `SUBMIT` on the page. *Dry run* passes `--dry-run`. *Cancel* at the question answers no.
5. **Landed?** *Take a fresh snapshot and check* runs `hot-watch` again. If none of the coins the transfer spent are in the
   new snapshot, the page says it landed. That snapshot is also the one for the next transfer.

**2b. Feeds** (section 15): *Make the zswap feed* runs `hot-zswap-feed --list cold-shielded-txs.txt
--out cold-zswap.feed.json`, *Make the contract feed* runs `hot-contract-feed` (the pinned contract). Each feed can then be
shown as QR codes (kinds `zswapfeed` and `contractfeed`) or downloaded. Both are public data and need no `cold-public.json`.
Step 3 takes the `tx.hex` of a shielded send, a wrap or a redeem like any other, and shows the plan `sponsor-submit` prints for a
shielded send or a wnight call.

**What protects it**

- **Secrets stay in the terminal.** The scripts inherit the server's environment and read the phrase and the token
  themselves. The server only checks whether they are set, to show a checklist; it never copies, logs or returns them, and
  nothing is typed into the page. Script output goes through the same redaction as in a terminal (`redact.ts`).
- **Only this computer, only this page.** The server listens on 127.0.0.1. Every request needs the token from the URL, and
  a request whose `Host` or `Origin` is not this server is refused, so another web page open in the same browser cannot
  drive it. The page's security policy lets it talk to this server and nothing else.
- **Fixed commands.** A request can only choose between `hot-watch`, `hot-zswap-feed`, `hot-contract-feed`, `sponsor-sync`
  and `sponsor-submit` (with or without `--dry-run`).
  File names and arguments are fixed; nothing from the page reaches a command line or the environment. One script runs at
  a time, and no file can be replaced while one runs.
- **Files from the cold machine are checked before they are written:** `cold-public.json` must have exactly the expected
  fields, `"sdk": 2`, this network and an unshielded address of this network; `tx.hex` must be one line of lowercase hex.
  QR frames go through the same checks as `qr-decode` (one session, SHA-256, 4 MB limit).
- **`SUBMIT` is tied to the transfer.** The server passes `SUBMIT` to the script only while the script is asking, only for
  the exact word, and only if the page is confirming the `tx.hex` the script started with. After `SUBMIT`, *Cancel* is
  refused: the script is left to finish, as stopping it mid-way could leave the sponsor's DUST locked until expiry.

**What it cannot do.** The landing check infers from the wallet's coins: it cannot tell "landed" from "those coins were
spent by another transaction". It does not query the chain for the transaction id. If a transfer empties the wallet,
`hot-watch` waits for a coin and stops after `WATCH_TIMEOUT_MINUTES` (10): the output says so. Anyone who can run programs
as your user on the hot machine can read the token from the browser or the terminal; the server is no protection against
that, and neither is a terminal.

**Tests.** `npm run test:server` (Python `unittest`, 18 tests) checks the file validation, the Host / Origin / token
refusals, that arguments are fixed, the question detection, the `SUBMIT` rules and that a made-up secret set in the
environment never appears in an answer. `npm run test:hotpage` drives the page in headless Chromium through all five
steps against a real server. Both use stand-ins for `hot-watch` and `sponsor-submit` (`tests-hot/fake-dist/`): no wallet,
no network. `hot-inspect` is the real one in the page test, reading a real transaction built with a throwaway key.

## 12. `dust-watch`: is NIGHT generating DUST for an address?

```bash
node dist/dust-watch.js mn_dust_preprod1...        # or: npm run hot:dust-watch -- mn_dust_preprod1...
```

Run on the hot machine with `MIDNIGHT_NETWORK` and `BLOCKFROST_PROJECT_ID` set as for `hot-watch`. It needs **no seed and no
secret key**: a DUST address is public. `sponsor-submit` prints the sponsor's as `Sponsor DUST address:`. **Status: the
listing passed on Preprod (T38); the estimate has not been compared with a real balance.**

It asks the indexer which NIGHT coins generate DUST for that address (the same public query the SDK's DUST wallet uses) and
prints each one: the NIGHT amount, since when, whether it is still generating or stopped because the NIGHT was spent, and
the transaction. No coins listed means no registration is generating for that address yet. With the block's DUST parameters
it also estimates what those coins have generated, using the ledger's own formula.

When a registered NIGHT coin is spent, its entry shows as *stopped* and its DUST decays at the rate it was generated, while
the change coin starts a new entry that grows at the same rate. Right after a spend the two together still add up to about
what the old coin held, which is why the total barely moves.

**It is not a balance.** DUST already spent on fees is not subtracted. Only a wallet holding the DUST secret key can see
what was spent: the ledger has a single DUST key that both reads and spends, with no view-only key. For the sponsor, the
real balance is the `Sponsor DUST balance:` line of `sponsor-submit`.

`DUST_WATCH_TIMEOUT_SECONDS` (default 120): how long to wait for the indexer to finish its answer before reporting what
arrived.

## 13. Shielded spend from the cold machine (zswap feed)

**Status: built 2026-11-25; the steps passed on Preprod as a prototype, the scripts themselves not yet (section 6).**

Sends a shielded token (for example wNIGHT) from the cold wallet's **shielded** address. Nothing secret leaves the cold
machine, not even a viewing key:

1. **Hot, no key:** `hot-zswap-feed` fetches public data from the indexer and writes `cold-zswap.feed.json`: the raw
   zswap events of the transactions that touched the cold wallet, a *collapsed update* for every range of the coin tree
   in between (279 bytes stood for all 71,782 Preprod positions), and the tip block's height, time and tree root. A few KB
   per transaction, so it fits a QR transfer. Before writing, it rebuilds the tree with a throwaway key and checks the root.
2. **Cold, offline:** `cold-shielded-transfer` validates the feed, rebuilds the coin tree with the wallet's own keys,
   finds its coins, checks the root against the tip's, shows the plan, and after `SEND` builds the transfer with the
   ledger directly and **proves it here** with the zkir WebAssembly prover from local key files (a spend's proof input
   holds the coin secret key, so it must not go to a proof server). The ledger's verifier checks the result, and
   `tx.hex` is written without a fee.
3. **Hot:** `sponsor-submit tx.hex` adds DUST and submits, as for unshielded transfers. For a shielded transfer it
   appends the transaction identifier to `cold-shielded-txs.txt`, because its change output is a cold coin the next feed
   must include.

**Which transactions go in the feed.** Every transaction that paid the cold wallet's shielded address, and every one of
its own shielded spends (those are added by `sponsor-submit`). Add payments in by hand, one hash per line, to
`cold-shielded-txs.txt` (or `COLD_TX_LIST`), or give them on the command line. The hot machine learns these hashes and
nothing else. A wrong or extra hash is harmless (the cold machine finds nothing in it). A missing one hides those coins;
if that makes the cold machine try to spend a coin that is already spent, the network refuses the transaction. Coins
received before the ledger 9 fork (9 Nov 2026 on Preprod) cannot be spent this way: their events are ledger 8.

**Time limit: one hour.** The ledger accepts a spend's coin-tree root for an hour after the block that produced it
(3600 s, `zswap/src/ledger.rs`). The feed's tip block starts that hour, so make the feed right before you go to the cold
machine. `cold-shielded-transfer` sets the expiry 10 minutes before the hour ends and refuses a feed that is already past
that by its own clock. Proving takes about two minutes per coin spent and per output (measured on an 8-core laptop:
214 s for 1 spend, the recipient's output and the change; a slower cold machine takes longer).

**Key files.** On the online machine, `npm run fetch:prover-keys` writes `prover-keys/` (8 public files, about 26 MB:
spend and output circuits, parameters for k = 14 and 15), each checked against the SHA-256 the wallet SDK pins. Copy the
folder to the cold machine and check it there with `sha256sum -c SHA256SUMS`. The cold script accepts files by hash
only.

```bash
# hot, first (its own terminal): sync the sponsor now, so the last step does not have to; a tx.hex expires ~50 min after its feed
npm run hot:sponsor-sync
# cold, once: the address to fund (shielded; give it to whoever pays you)
node dist/cold-shielded-transfer.js --address
# hot: after each payment in, add its transaction hash to cold-shielded-txs.txt; then, right before a spend:
npm run hot:zswap-feed                       # or: node dist/hot-zswap-feed.js <tx hash> ...
# cold (copy cold-zswap.feed.json and prover-keys/ over; amount in the token's smallest unit):
node dist/cold-shielded-transfer.js <recipient mn_shield-addr_...> <amount> --token <64 hex token type>
# hot (copy tx.hex back):
npm run hot:sponsor-submit
```

**By QR instead of USB** (section 7): send the feed as kind `feed` and the transaction as kind `tx`. `qr-decode` checks a
`feed` fully (the same `inspectFeed` check the cold script makes) and prints its summary before writing it. Measured with
`.mqr` files, not yet with a camera: a 2-transaction feed is 9 frames; a shielded `tx.hex` (1 spend, 2 outputs, 31 KB of
hex) is 75 frames at the default size, 38 with `--chunk 600`.

```bash
node dist/qr-send.js feed cold-zswap.feed.json --html feed-qr.html              # hot
node dist/qr-decode.js received-feed-<session>.mqr cold-zswap.feed.json         # cold, after qr_scan.py
node dist/qr-send.js tx tx.hex --html tx-qr.html --chunk 600                     # cold
```

Settings: `COLD_TX_LIST` (default `cold-shielded-txs.txt`), `FEED_FILE` (default `cold-zswap.feed.json`); options
`--list`, `--out` (hot), `--feed`, `--keys`, `--out` (cold). The feed and the list are wallet data: `.gitignore` and the
pre-commit hook keep them out of commits.

## 14. Wrap and redeem wNIGHT from the cold machine (wnight)

wnight is the 1:1 shielded wrapper for NIGHT (`packages/contract`). `deposit(amount, nonce)` locks NIGHT in the contract and
mints the same amount of wNIGHT to the caller's shielded key; `redeem(coin, recipient)` burns wNIGHT and pays the same
amount of NIGHT from the contract to an unshielded address. `cold-deposit` and `cold-redeem` make both calls from the cold
wallet, with its keys staying on the cold machine. Every proof that involves the cold wallet is made there, so a
compromised hot machine cannot change who gets the minted wNIGHT or the redeemed NIGHT. `MERGE-PLAN.md` phase 4
(`spike/phase4/README.md`) has the research behind it.

**What the hot machine provides.** Besides the usual `hot-watch` snapshot (deposit) or zswap feed (redeem), the contract
feed: `npm run hot:contract-feed` reads wnight's state, its zswap chain state and the ledger parameters at one block. All of
it is public. The cold scripts refuse a feed for any contract but the one pinned in `packages/core/src/wnightpins.ts`
(generated by `npm run pin:wnight` and committed), or whose verifier keys are not the pinned ones. A feed with false or
stale values cannot move funds: both calls are entirely in the transaction's guaranteed part, and the ledger rechecks
every value they read, so the whole transaction is rejected (no fee, nothing moved). Build the call within one sitting
of making the feed; any deposit or redeem by anyone in between makes it fail that way.

**What the cold machine needs.** The bundle's `wnight/` folder (the compiled contract and its proving keys, checked
against the pins by `npm run copy:wnight` and accepted by hash only by the cold scripts) and `prover-keys/` (the zswap
keys and the parameters for k = 14 and 15). The cold side builds the call with `compact-runtime` alone
(`packages/cold/src/coldcontract.ts`), not Midnight.js: 5 more packages in the bundle instead of about 25.
`tests-sdk/coldcontract.sdk.test.ts` checks it against Midnight.js.

```bash
# hot, first (its own terminal): sync the sponsor, so the last step only catches up
npm run hot:sponsor-sync

# WRAP 1 NIGHT
npm run hot:watch                                # cold-unshielded.snapshot.json
npm run hot:contract-feed                        # cold-contract.feed.json
# cold (copy both over; amount in STAR, 1 NIGHT = 1,000,000):
node dist/cold-deposit.js 1000000                # about 3 minutes of proving on a fast laptop, 3 1/2 on the Tails laptop
# hot (copy tx.hex back): shows the call, the NIGHT locked and the mint; lists it in cold-shielded-txs.txt
npm run hot:sponsor-submit

# REDEEM 1 wNIGHT (to the cold wallet's own unshielded address unless a recipient is given)
npm run hot:zswap-feed                           # cold-zswap.feed.json: must include the deposit (it does once listed)
npm run hot:contract-feed
# cold (copy both over; amount in wNIGHT's smallest unit, paid out as the same number of STAR):
node dist/cold-redeem.js 1000000 [mn_addr_...]   # about 10 minutes of proving on a fast laptop, 11 1/2 to 13 on the Tails laptop
# hot:
npm run hot:sponsor-submit
```

Proving takes memory as well as time: about 0.7 GiB for a deposit and 1.4 to 1.6 GiB for a redeem (phase 4), within the
Tails laptop's 3.2 GiB. A redeem's expiry comes from the zswap feed (spend within about 50 minutes of making it), so on a
slow machine make the feeds just before carrying them over. Options: `--feed`, `--snapshot` (deposit), `--zswap-feed`
(redeem), `--keys`, `--wnight`, `--out`; `TTL_MINUTES` for a deposit (default 60, at most 120).


## 15. Cold page: send shielded, wrap and redeem in a browser

The cold page (section 10) also does what `cold-shielded-transfer`, `cold-deposit` and `cold-redeem` do, with every proof
made in the browser. **Status: tested offline only (T54 to T57); not yet run on Preprod or on Tails.**

**What it adds for these flows.** It builds every transaction with the code the Node scripts use (`coldshielded.ts`,
`coldcontract.ts`, `wnightfiles.ts`) and proves it in the browser with the inlined zkir v2 and v3 provers. The key files
are not inside the page: you pick them, and each is accepted only if its SHA-256 is pinned (the wallet SDK's pins for the
zswap files and the public parameters, `wnightpins.ts` for the wnight ones).

**Using it on Tails.** Copy the page and the key files into `~/Tor Browser/cold/` as in section 10, then:

1. **Your wallet:** as in section 10. For a wrap, the hot machine needs `cold-public.json` (once per wallet and network)
   to take the snapshot.
2. *Load key files…*: select every key file in that folder (about 95 MB; the page hashes each one). The list says, for
   each flow, what it still needs.
3. Bring what the flow needs from the hot machine (hot page steps 2a and 2b, or `npm run hot:watch` /
   `hot:zswap-feed` / `hot:contract-feed`): a shielded send the zswap feed `cold-zswap.feed.json`; a wrap the contract feed
   `cold-contract.feed.json` and the snapshot `cold-unshielded.snapshot.json`; a redeem both feeds. Load or drop the
   files, paste them, or paste the frames `tools/qr_scan.py --clipboard` gives. The page tells them apart.
4. Choose *Send shielded*, *Wrap* or *Redeem*, fill in the amount (and the recipient), press *Review*.
5. Check the plan and the clock, type `SEND`, press *Build and prove*. **The page stops responding while it proves**:
   about 3½ minutes for a wrap, 11½ to 13 for a redeem and two minutes per coin and output for a send on the Tails laptop
   (Node's timings; the browser's are not measured yet). A redeem needs about 1.6 GiB of memory: close other tabs.
6. Take `tx.hex` to the hot machine (text, download, or QR kind `tx`) and run `sponsor-submit` (or hot page steps 3 and 4).

**Checks it keeps.** The same as the Node scripts: the feeds and the snapshot for this network and wallet; the contract feed
only for the pinned contract with the pinned verifier keys (a feed for another contract is refused before anything is
built); a spend's expiry inside the zswap feed's root lifetime; nothing built without a typed `SEND`. After proving, the
very bytes that leave the page are decoded and checked: the ledger's well-formedness check (signatures and zswap proofs;
the contract's proof is left to the node), the shielded part's net per token, and then the shape of the flow: one intent
with the planned expiry; for a send no call and nothing unshielded; for a wrap one `deposit` call at the pinned address,
one minted coin, exactly the planned NIGHT coins owned and signed by this wallet and the planned change; for a redeem one
`redeem` call, the planned spends, the burn, change if any and exactly the planned NIGHT payout.

**How a wrap's NIGHT gets in.** `cold-deposit` lets the wallet SDK's balancer add the NIGHT inputs and change to the proven
call and sign them. The page does the same with the ledger directly (`addNightInputs` in `coldpage/shielded.ts`): smallest
coins first, into the call's own intent, signed over that intent. `tests-sdk/coldpage-shielded.sdk.test.ts` checks it picks
the same coins and change as the SDK.

**Differences from the Node scripts.** As in section 10. compact-runtime's two uses of Node's `Buffer` (hex conversion) get
a hex-only stand-in (`coldpage/buffer-shim.ts`).

**Tests.** `npm run test:page` also accepts key files by hash only, reads the real (old) Preprod zswap feed of
`tests/fixtures`, refuses a contract feed for another contract, reads a contract feed sent as QR frames and a snapshot,
and builds and proves a whole wrap against a stand-in contract state at the pinned address, which Node then checks. Send
and redeem are not proved there (no coins in the fixture feed); their build code is the Node scripts', which passed on
Preprod (T41, T52).

## 16. Bridge: Cardano Preprod ↔ Midnight Preview, shielded on arrival

A two-way bridge for one Cardano token (tUSDM) run by a trusted operator: you. The design, its keys and its limits are in
`BRIDGE-DESIGN.md`; this section is how to run it. Tested on Cardano **Preprod** and Midnight **Preview**; a bridge's
config can name mainnet too ("A bridge's networks" below), untested and only with `ALLOW_MAINNET=1`.

**Keep the bridge in a folder of its own** (for example `~/bridge-work`), apart from the Preprod wallet's files: the scripts
read and write files in the current folder, and Preprod and Preview files side by side trip the network cross-checks. Run
the scripts there as `node <project>/dist/<script>.js`, and give the cold ones `--keys <project>/prover-keys` and
`--bridge <project>/bridge` (or the compiler's `packages/contract/src/managed/bridge`).

**Settings and secrets.** Cardano Preprod goes through Demeter: `DEMETER_CARDANO_PREPROD_URL` (without the key) and
`DEMETER_CARDANO_PREPROD_KEY` (sent only in a header, never printed). The phrases, each read with `read -rs` and exported
only for the step that needs it:

| Phrase | Machine | Used by |
|---|---|---|
| `BRIDGE_OPERATOR_MNEMONIC` | cold | bridge-operator, bridge-plan, bridge-mint, bridge-payout, bridge-mark-paid |
| `BRIDGE_HOT_MNEMONIC` (the hot share; its own address is the fee wallet) | hot | bridge-config, bridge-fee-wallet, bridge-fee-split, bridge-payout-prep, bridge-payout-submit, bridge-relay |
| `COLD_CARDANO_MNEMONIC` (your Cardano wallet) | cold | cardano-sign |
| `COLD_CARDANO_PASSPHRASE` (only if that wallet has a "25th word"; its UTF-8 bytes exactly, as `cardano-address key from-recovery-phrase Shelley --passphrase from-utf8`; compare `cardano-sign --address` with the wallet's own first address before using it) | cold | cardano-sign |
| `COLD_MNEMONIC` (your Midnight wallet) | cold | bridge-burn, cold-shielded-transfer |
| `SPONSOR_MNEMONIC` (pays Midnight fees) | hot | sponsor-submit |

For Midnight Preview runs of the hot scripts, set `MIDNIGHT_NETWORK=preview`. In the bridge's own folder the default file
names (`cold-shielded-txs.txt`, `cold-zswap.feed.json`, `tx.hex`) are the Preview files, so nothing else needs setting. If
the proof server runs on another machine, reach it
through `ssh -N -L 6300:127.0.0.1:6300 <host>`: a fee proof carries the sponsor's DUST key (section 2).

**Once per bridge.** `cold:bridge-operator --index N` (writes `bridge-operator.json`, public) → `hot:bridge-config --asset
<unit>` (the 2-of-2 lock address; `hot:cardano-balance` lists full units) → `bridge-deploy` (below) →
`npm run pin:bridge` and rebuild → `hot:bridge-fee-wallet` (shows the fee wallet; send it some tADA) → `hot:bridge-register`
(type SUBMIT; records the bridge on Cardano so it can be found again, below).

**Deploying a bridge contract** (`packages/bridge-deploy`, since 2026-12-18; bridges 0 and 1 were deployed by the
former `wnight-cli bridge-deploy`). Midnight.js lives in that workspace only, never in the cold bundle. Run it with `node` from the bridge's folder
(its launcher keeps the folder you are in; `npm --prefix` would not), after `hot:bridge-config` and `npm run build`:
```
read -rs SPONSOR_MNEMONIC; export SPONSOR_MNEMONIC
node <cold-crossing>/packages/bridge-deploy/bridge-deploy.mjs   # or give the config's path
```
The sponsor pays in DUST, resuming from the folder's `.wallet-state/` (run `hot:sponsor-sync` there first on a new
network). It shows the network, the bridge and who pays, then asks for `DEPLOY`. It writes the contract address and the
token color into the config, checks the operator commitment on chain, and writes the contract's **maintenance key** to
`maintenance-key.json` in the folder (mode 600; it refuses to run while one is there and never prints it). Whoever
holds that key can change the contract's circuits, so move it off the hot machine; it is the one secret a script
writes to disk, by the owner's choice (2026-12-18). Passed on Preview (T70); not yet run on mainnet.

**Several bridges, one pair of phrases.** Each bridge (one per token) has a number N: 0 for the first, then 1, 2, ... Both
shares are the Cardano key of account N' of their phrase, and the operator's other secrets are derived for N, so every
bridge has its own lock address, fee wallet, contract and folder, and nothing on chain links two of them. Bridge 0 is the
one there was before numbers existed (its files have no `bridgeIndex`; its keys are unchanged). The number is in
`bridge-operator.json` and `bridge-config.json`; every script takes it from there, and the cold ones accept only the
contract pinned for that number (`core/bridgepins.ts` pins one contract per number, all running the same compiled code).
Give each bridge its own folder (`~/bridge-work/bridge-1`, ...).

**An ADA bridge** (2026-12-18; passed on Preprod and Preview over light, T68). `hot:bridge-config --asset lovelace`
makes a bridge that moves ADA itself; its sizes default to 5, 50 and 500 ADA (`--sizes a,b,c` in lovelace, each at
least 2 ADA). The Midnight contract is the same code, deployed with ADA's asset id (SHA-256 of no bytes: ADA has no
policy id and no name) and those sizes. On Cardano everything is lovelace, so the scripts tell it apart this way: a lock
is exactly one size in ADA alone (no token beside it); a payout pays exactly the size from the lock coins (one of exactly
that size if there is one, so nothing goes back to the lock), and the fee and its change stay with the fee wallet; the
books count the lock address's lovelace. Sizes are named in whole units everywhere (`lock 50`, `burn 5`), from the
config, and the scripts name the unit (ADA, or the token's name). A token bridge is unchanged, apart from one thing for
both: `bridge-scan` now skips transactions that spend from the lock address (only both shares can sign one: they are
the operator's payouts), so a payout's leftover back to the lock is no longer listed as a rejected lock.

**A bridge's networks** (2026-12-18; a test bridge passed with it, T69; mainnet not yet run). Every bridge script takes
the Cardano and Midnight networks from the bridge's `bridge-config.json` (`cardano.network`, `midnight.network`), so a
test bridge and a mainnet bridge can sit side by side, each in its own folder. `hot:bridge-config` writes them:
Cardano preprod and Midnight preview by default, `--midnight preprod` for Midnight Preprod, `--cardano mainnet` for a
mainnet bridge (Midnight mainnet with it). Only these pairs are accepted: a test network with a test network, mainnet with
mainnet. **Mainnet needs `ALLOW_MAINNET=1`** on both machines: every script and both optical helpers refuse a mainnet
config without it, and the cold panel says `** MAINNET: real funds **`. What changes on mainnet:
- addresses are `addr1...` (the keys and the lock script are the same; only the address's network differs), and the
  slot clock is mainnet's (slot = Unix seconds - 1591566291, from the Shelley start: slot 4492800 at 2020-07-29 21:44:51 UTC);
- Demeter has one pair of settings per network: `DEMETER_CARDANO_MAINNET_URL` and `DEMETER_CARDANO_MAINNET_KEY` beside the
  preprod ones. Before its first call each script asks the endpoint which network it serves (`/genesis`, network magic
  764824073 for mainnet, 1 for preprod) and stops if it is the other one, so a preprod URL in the mainnet settings
  reads and sends nothing;
- `cardano-sign` signs for preprod unless given `--network mainnet` (and `ALLOW_MAINNET=1`): the cold machine's choice,
  never the file's. A transfer for the other network, an output or an expected address of the other network, or a
  signing wallet of the other network is refused. The cold helper passes the bridge's network, and for `ada` its own
  `--network` (preprod unless `--network mainnet`, which needs `ALLOW_MAINNET=1` on both machines);
- `cardano-build`, `cardano-balance` take the network from the addresses (`addr1...` is mainnet), `cardano-submit` from the
  unsigned file; `bridge-discover --cardano mainnet`; the registration names its contract's Midnight network;
- `bridge-deploy` deploys to the config's Midnight network (taken from the config; a `MIDNIGHT_NETWORK` that is set must match), and
  `npm run pin:bridge` pins the contract under that network.

**Byron-era payout addresses** (2026-12-19; not yet run). A burn's Cardano recipient may also be a Byron (legacy,
Base58) wallet address, such as Daedalus's `DdzFF…` or Icarus's `Ae2…`: `burn 5 <Ddz…>`, or a name in the address book
(`address-add <name> <Ddz…> --network mainnet`). The address book checks its CRC32 and protocol magic (no magic, or
764824073, is mainnet), keeps it exactly as written (Base58 is case-sensitive) and refuses Byron script and redeem
addresses; `bridge-burn` checks it again with CSL and seals its raw bytes. At most 78 bytes fit the seal: a Daedalus
address is about 76, an Icarus one about 43; a longer one is refused with its size. Payouts and the hot screens show it in
Base58 (CSL would make up an `addr1s…` string from it). The contract is unchanged: it stores only the sealed bytes. The
plain `ada` goal takes Byron wallet recipients too (below). Not yet run on any network: pay a small burn to a Byron
address of your own before paying someone else's, since a burn's destination cannot be changed once it is sealed.

**The `ada` goal: a message, Byron recipients, mainnet** (2026-12-19; passed on mainnet, T72 and T73). A plain ADA payment from the cold
Cardano wallet, with no bridge in between:

    python3 tools/optical_cold.py ada <recipient or name> <amount in ADA> [--message "<text>" [--encrypt]] [--network mainnet]

- `--message`: the transaction's CIP-20 message (metadata label 674, `{"msg": [lines]}`), which Eternl, Cardanoscan and
  most wallets show. At most 1024 bytes (UTF-8), split into 64-byte lines after a space where one is near; control
  characters, line breaks, zero-width and direction marks are refused, so what `cardano-sign` shows is what wallets show.
  `cardano-sign --expect-message` refuses a transfer without exactly that message; without `--message` it now refuses
  any transfer carrying metadata. **A message is public and permanent**, tied to the payment and to your wallet.
- `--encrypt`: the message is encrypted on the cold machine for **CIP-83** (`{"enc": "basic", "msg": [base64 lines]}`)
  by the new cold script `cardano-message --encrypt`, under a passphrase typed twice, hidden (or `MESSAGE_PASSPHRASE`
  from the terminal or the `--secrets` file, passed through unread). Only the ciphertext goes to the hot side and into
  the transaction; `cardano-sign --expect-encrypted-message` refuses any other ciphertext and shows it only as
  "encrypted". The recipient opens it in a wallet that supports CIP-83 (Eternl), or with
  `openssl enc -d -aes-256-cbc -pbkdf2 -iter 10000 -a -A` (it prints the lines as a JSON array), or with
  `MESSAGE_PASSPHRASE=… node dist/cardano-message.js --decrypt < ciphertext`. The format is OpenSSL's: checked against
  OpenSSL 4.1.0 both ways and against the CIP's own example. CIP-83 fixes 10,000 PBKDF2 rounds, weak against guessing:
  use a long random passphrase and give it to the recipient another way; its default, `cardano`, hides nothing.
  A second layer of your own (encrypt the text first, for example with
  `openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -a -A`, and give the one-line base64 as `--message`) needs a
  second passphrase to read; the 1024-byte cap leaves about 700 characters of text for it.
- The recipient may be a Byron wallet address (`Ddz…`, `Ae2…`) of the goal's network, checked as for burns and shown in
  Base58. The message is in the transaction itself, so a Byron address leaves it all its room (unlike a bridge payout,
  whose only channel is the 78 sealed bytes: payouts carry no message).
- `--network mainnet` (with `ALLOW_MAINNET=1` in the cold terminal, and on the hot side, which also needs the mainnet
  Demeter settings): run it in a folder whose `cold-cardano.json` is the mainnet wallet's, such as the cold bridge-mainnet
  folder. `cardano-sign` signs with `--network mainnet`.
- Privacy: this is a public payment from your Cardano wallet to theirs; only the bridge hides that link.

**If everything but the phrases is lost.** The numbers and files can be found again from public Cardano data:

1. Cold: `cold:bridge-operator --count 20` writes `bridge-operators.json` (public: bridges 0 to 19). Take it across
   (QR kind `boperators`).
2. Hot, with `BRIDGE_HOT_MNEMONIC` and the Demeter settings: `hot:bridge-discover [--gap 5] [--write]`. For each number it
   makes the lock address and fee wallet and reads their history; it stops after 5 unused numbers in a row. For each bridge
   used it shows its registration (token, sizes, Midnight contract), what the lock address holds, and the next free number.
   `--write` rebuilds `bridge-<N>/bridge-operator.json` and `bridge-<N>/bridge-config.json` for each registered bridge
   (never overwriting a file). Then `npm run pin:bridge bridge-<N>/bridge-config.json` for each, and rebuild.

Only a registration sent from the bridge's own fee wallet counts (anyone can send metadata to an address). A bridge used
but never registered is still found, with the tokens its lock address received, but its Midnight contract cannot be: so
register every bridge right after deploying it. The registration is public and links nothing new (the fee wallet already
pays that lock address's payouts).

**Cardano → Midnight.** `hot:bridge-lock --from <your addr_test1…> --size 1|10|100 --to-shielded <mn_shield-addr_preview1…>`
→ `cold:cardano-sign` → `hot:cardano-submit` → (10 blocks later) `hot:bridge-relay` → `cold:bridge-mint` (check the address
it shows; type MINT) → `sponsor-submit`.

**Midnight → Cardano.** `hot:bridge-relay` → `cold:bridge-burn <size> <your addr_test1…>` (type BURN) → `sponsor-submit` →
`hot:bridge-relay` (with `BRIDGE_HOT_MNEMONIC`) → `cold:bridge-payout` (check the address; type PAY) →
`hot:bridge-payout-submit` (type SUBMIT) → `hot:bridge-relay` → `cold:bridge-mark-paid` (type MARK) → `sponsor-submit`.

**The operator's round.** `cold:bridge-plan` (with the scan, a payout input and a contract feed; reads only) lists the
locks to mint, the burns to pay and those to mark, and checks the books: the token held on the lock address must equal
the units outstanding plus the pending mints plus the pending payouts, plus the young locks, or it exits 4 and nothing
should be minted or paid until the difference is understood. Young locks are valid locks fewer than the scan's depth
blocks deep: `bridge-scan` lists them apart, the plan counts each one only if the payout input's lock coins hold it (and
stops on one that is not there), and a later round mints them, so a round started minutes after a lock still runs. `cold:bridge-mint --lock <tx#i>` and `cold:bridge-payout --burn <id>` then take
a given item instead of the first. Over the optical link, `optical_cold.py settle [--max-payouts n]` runs the whole round
(OPTICAL-DESIGN.md, G7): the mints and payouts in random order, then the marks, each with its own word. Passed over
light on Preview and Preprod (T65, 2026-12-17); the young locks too (T66, the same day).
After a `lock`, the cold helper says when settle can mint it (10 blocks, about 4 minutes); a settle that finds only
young locks ends with how deep they are and when to run it again. A payout's destination is sealed in the burn, so the
payout scripts show it with its address-book name only if the helper can open the book: give `settle`, `payout` and
`tranche-pay` the same `--book` as `burn` (the helper passes the names for the bridge's Cardano network as
`BOOK_NAMES`, display only; without the book it says so once and shows the address alone). The names passed over
light in T69 (2026-12-18: the payout showed bob); the two reminders are helper-tested only (that run's lock and early
settles were on the bundle before them). A step that fails now reports its error message, not Node's version line.

**Payouts held for later** (G8; a tranche passed on Preprod, T67). `cold:bridge-payout --start-in <minutes>`
signs a payout the chain refuses until that many minutes after the payout input was read (up to 30 days), valid
`--valid-min` minutes from then; it spends one lock coin and one fee coin only, so several can wait at once without
spending the same coins. `hot:bridge-payout-submit` shows the window it reads from the transaction, stops before it
opens (exit 4, saying when), or with `--wait` takes SUBMIT now and submits when it opens. Each held payout needs a fee
coin of its own: `hot:bridge-fee-split [--count 4] [--each 3]` (ADA each; `BRIDGE_HOT_MNEMONIC`, type SUBMIT) splits the
fee wallet, paying only back to it. A payout whose coins are spent some other way first fails harmlessly and is signed
again.

**A tranche** (G8, passed on Preprod: T67). `cold:bridge-tranche-pay [--count n] [--first 30] [--last 2880] [--gap 20]
[--valid-min 360]` takes up to n burns waiting to be paid (all, up to 20; chosen at random when fewer), gives each a
window opening at a random second between --first and --last minutes ahead, at least --gap apart, valid for a length of
its own between --valid-min and twice that (at most 24 h; windows are public on Cardano, and one length for all, or
openings whole minutes apart, would group the tranche's payouts), and its own lock coin and fee coin; one summary, PAY once, then every payout is signed with the cold share and written to
`bridge-tranche.json`. `hot:bridge-tranche-submit [bridge-tranche.json] [--yes | --check]` (`BRIDGE_HOT_MNEMONIC`)
checks both shares' signatures, asks SUBMIT once (not with --yes) and submits each when its window opens; keep it
running (stopped and started again, it skips what is on chain). Over light: `optical_cold.py tranche-pay [same
options]`; the hot side checks the tranche and starts `bridge-tranche-submit --yes` in the background, its log in the
session folder (`tranche-submit.log`), and the cold side's receipt says HELD. Afterwards `settle` marks the burns paid.

**`bridge-held.json`** (cold bridge folder): every payout held for later, from `bridge-tranche-pay` or
`bridge-payout --start-in`, recorded before it leaves the cold machine. While its window can still open,
`bridge-plan` counts its burn as a pending payout (listed as Held), and neither `settle` nor `bridge-payout` pays it again
or spends its coins: that would pay the burn twice. An entry is dropped once its payout is on Cardano, or once both the
hot side's tip and the cold machine's clock are past its window. A damaged one stops every payout until it is restored.
**A lost one is rebuilt:** the hot side files every tranche it receives in `held-tranches/` (its bridge folder), and
`bridge-payout-prep` reports the payouts there that can still land in every payout input. The cold side keeps only those
carrying its own cold share's signature, reads the burn, amount, window and coins from the transaction, and writes
them back into `bridge-held.json` (`Held: n payout(s) … from the hot side's report`). So after a Tails power cut, the
first round already holds them. A burn can be paid twice only if the record is lost **and** the hot side leaves the
payout out of its report; even then the second payment goes to the burn's own address. A tranche submitted by hand
(`hot:bridge-tranche-submit` outside the optical helper) is reported only if its file is put in `held-tranches/`.

**What crosses between the machines**, as files or QR frames (`node dist/qr-send.js <kind> <file>`, any 1 to 12 lowercase
letters as the kind):

| File | Direction | QR kind |
|---|---|---|
| `bridge-operator.json` | cold → hot, once per bridge | `boperator` |
| `bridge-operators.json` (only to find lost bridges) | cold → hot | `boperators` |
| `bridge-config.json` | hot → cold, once | `bconfig` |
| `bridge-pending.json`, `bridge-payout-input.json` | hot → cold | `bpending`, `bpayin` |
| `cold-contract.feed.json`, `cold-zswap.feed.json` | hot → cold | `contractfeed`, `zswapfeed` |
| `cardano-unsigned.json` / `cardano-witness.json` | hot → cold / cold → hot | `cunsigned` / `cwitness` |
| `bridge-payout.json` | cold → hot | `bpayout` |
| `tx.hex` (mint, burn, markPaid) | cold → hot | `tx` |

**The hot page in bridge mode.** Start the hot server in the bridge's folder with `--bridge`, from a terminal where the
Demeter settings, `SPONSOR_MNEMONIC` and (for payouts) `BRIDGE_HOT_MNEMONIC` are exported:

```bash
cd ~/bridge-work
MIDNIGHT_NETWORK=preview python3 <project>/tools/hot_server.py --bridge --dir .
```

Its bridge section runs the relay and shows its files as QR codes (with the kinds in the table above), builds a lock from
three fields (checked by the server: a Cardano preprod address, a size, a Midnight preview shielded address), shows
`cardano-unsigned.json` as QR, receives `cardano-witness.json` and `bridge-payout.json` (camera, file or paste), and submits
the lock and the payout after a typed SUBMIT. The Midnight transactions (mint, burn, markPaid) go through steps 3 and 4 as
any `tx.hex`. The plain steps (public key file, snapshot, feeds, landing check) are hidden. `npm run test:hotpage-bridge`
drives it with stand-in scripts.

**Moving to a bridge folder** from a shared one: copy `bridge-config.json`, the sponsor's saved Preview state
(`.wallet-state/preview-<sponsor address>.json`, so it need not sync again) and the Preview list of the cold wallet's
transactions (here `preview-shielded-txs.txt`, renamed `cold-shielded-txs.txt`).

**Proving times** (this laptop, Node): mint 3½–4 min, burn 10–14 min (as a wNIGHT redeem), markPaid about 1 min. Not yet
run on Tails, nor through the cold or hot pages (the scripts only).

