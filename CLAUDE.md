# CLAUDE.md

New session? `README.md` is the user manual and the record of what has been tested.
`MIGRATION-LEDGER9.md` has the SDK 2 findings; read only the sections you need.

## What this is

Scripts that send **unshielded** NIGHT (or another unshielded token) from a wallet whose seed lives only on an **offline "cold" machine**. An **online "hot"
machine** syncs, pays the fee and submits. Midnight wallet SDK **2.0.1** (ledger 9, `ledger-v9` 1.0.2; 2.0.0 until 2026-11-26), TypeScript, Node 22, ES modules.

Flow: the hot machine watches the cold address with its **public key only** (`hot-watch`) and writes a snapshot of its coins. The cold machine restores it, builds,
signs and finalizes the transfer **itself, offline** (`payFees: false`) and writes `tx.hex` (`cold-transfer`). A separate **sponsor wallet** adds DUST and submits
(`sponsor-submit`). Files cross the air gap by USB or QR codes. **Shielded spends** use the zswap-feed design (README section 13, owner-approved 2026-11-25): the hot
machine fetches only public data (the cold wallet's listed transactions plus collapsed tree updates) and never any key, not
even a viewing key; the cold machine rebuilds its coins, proves **locally** in WebAssembly and writes `tx.hex`. Keep it that way.

## Layout

| Path | Role |
|---|---|
| `packages/contract`, `packages/wnight-cli` | wnight, merged in 2026-11-26 with its history (`MERGE-PLAN.md`, phase 1): the wNIGHT contract with its vitest simulator tests, and its **online** developer CLI (keys on that machine, `.env` in its own folder). npm workspaces; never part of the cold bundle. Root scripts `wnight:*`, `contract:*`. Since phase 3 the CLI is built on the hot wallet layer: it imports the compiled `dist/` as `cold-crossing/*.js` (its `tsconfig.json` `paths`), so its scripts build the root first (`tsc -b ../..`). Only the Midnight.js provider (`balanceTx`, `submitTx`) and the A/B helpers stay in `src/wallet.ts`, `wallets.ts`. |
| `packages/bridge-deploy` | `npm run bridge:deploy` (2026-12-18): deploys a bridge contract for one `bridge-config.json`, paid by the sponsor from the bridge folder's `.wallet-state/` (run from that folder with `node packages/bridge-deploy/bridge-deploy.mjs`, which keeps the current folder). Its own Midnight.js dependencies (hot only, never in the cold bundle); built on the hot wallet layer like wnight-cli. Writes the contract's maintenance key to `maintenance-key.json` (mode 600, never printed): the one secret a script writes, by the owner's choice. |
| `packages/core`, `packages/cold`, `packages/hot` | The scripts, split in phase 1 of `MERGE-PLAN.md`. `core`: shared by both machines (config, keys, formats, checks). `cold`: the offline scripts and the cold page. `hot`: online only. Three TypeScript projects (`tsc -b`, `tsconfig.json` at the root) that all compile into the one root `dist/`, so every script keeps its path. cold and hot may import core, never each other: their `rootDirs` list only themselves and core, so such an import does not compile. `scripts/packages-src.mjs` does the same lookup for the esbuild page builds. Tests import the built files as `cold-crossing/<name>.js` (`dist/`, typed by `dist-types/`). |
| `packages/core/src/config.ts` | Network (`MIDNIGHT_NETWORK`), endpoints, wallet config, the chain-version probe. **Its first import must stay `./redact.js`.** |
| `packages/core/src/keys.ts` | Reads secrets from the environment, derives `WalletSeeds` and the keystore (`deriveAndWipe`). Roles: `COLD_*`, `SPONSOR_*`. |
| `packages/cold/src/cold-export-public.ts`, `cold-transfer.ts`, `probe-cold-era.ts` | Cold machine. `cold-transfer` is offline: stub prover and submission, wallets start from seeds. |
| `packages/hot/src/hot-watch.ts`, `sponsor-register.ts`, `sponsor-sync.ts`, `sponsor-submit.ts`, `wallet.ts`, `walletstate.ts`, `dustfork.ts`, `funding.ts`, `wasmprover.ts`, `indexer.ts` | Hot machine; none may be imported by a cold script. `wallet.ts` is **the one wallet layer** for the sponsor scripts and the wnight CLI (`MERGE-PLAN.md` phase 3): `buildWallet` (fresh or restored; a fresh DUST wallet starts at the ledger 9 fork from `dustfork.ts`), `syncAndSave` (progress lines, periodic and Ctrl-C saves, done only when all three parts are strictly complete, a stall timeout per update). `walletstate.ts`: **one saved state**, `.wallet-state/<network>-<address>.json`, stamped with the indexer host and a block and checked before a restore; reads the old `wallet-state-<address>.json` and wnight's seed-hash files once, and the next save replaces them (unit tested). `funding.ts`: the wnight funding gate (NIGHT, DUST registration, enough DUST). `wasmprover.ts`: `MIDNIGHT_PROVER=wasm` for the wnight CLI. |
| `packages/core/src/syncprogress.ts`, `packages/core/src/syncnotice.ts` | The sync progress format and the "sync the sponsor early" notice. `syncprogress.ts` is pure (unit tested); `syncnotice.ts` reads file names and ages only, never a state file's contents, so cold scripts may import it. |
| `packages/hot/src/proofcheck.ts` | Is the proof server there: `GET /version` with a timeout, and the help text. sponsor-submit calls it before the sync and before SUBMIT. Never prints the URL (unit tested). |
| `packages/core/src/snapshot.ts`, `txinfo.ts`, `timefmt.ts`, `redact.ts`, `hex.ts`, `mqr.ts`; `packages/hot/src/crosscheck.ts`; `packages/cold/src/qr-render.ts` | **Pure modules, no SDK imports.** Keep them that way: it is what makes them testable here. |
| `packages/cold/src/qr-send.ts`, `qr-decode.ts`, `receiver/`, `tools/qr_scan.py` | QR transfer. `scripts/build-receiver.mjs` is build-time only. |
| `packages/core/src/mqr-core.ts` | The MQR1 frame pattern, splitting and joining: pure, shared by `mqr.ts` (Node) and `mqr-web.ts` (both pages). |
| `packages/cold/src/coldpage/`, `cold-page/cold-page.template.html`, `scripts/build-cold-page.mjs`, `scripts/test-cold-page.mjs`, `scripts/cdp.mjs` | **Cold page** `dist/cold-page.html` (README sections 10 and 15): the cold side in a browser, all four flows: unshielded transfer (signed; `core.ts`, built on the ledger 9 package directly, no SDK wallets, `cold-transfer.ts` is the reference) and shielded send, wrap and redeem (proved in the browser; reuses `coldshielded.ts`, `coldcontract.ts`, `wnightfiles.ts`). `shielded.ts` adds shielded addresses, input detection, the wrap's NIGHT inputs (as the SDK balancer adds them) and per-flow checks on the result; `keys.ts` / `shieldedkeys.ts` use the SDK's HD package; `ui.ts` is browser-only; `buffer-shim.ts` is a hex-only `Buffer` for compact-runtime. An ES module page: each WebAssembly module (ledger, zkir v2 and v3, onchain runtime v4) is started by a top-level await before compact-runtime and the pinned contract (inlined only if its hash is pinned) load. Merged from two pages on 2026-12-01 (owner's choice); the old unshielded page passed two NIGHT transfers on Preprod from Tails (T30–T32); the merged page is tested offline only (T54–T58). |
| `tools/hot_server.py`, `packages/hot/src/hotpage/`, `hot-page/hot-page.template.html`, `scripts/build-hot-page.mjs`, `packages/hot/src/hot-inspect.ts` | **Hot page** (README section 11): a stdlib-Python server on 127.0.0.1 that serves `dist/hot-page.html` and starts `hot-watch` / `sponsor-submit` with fixed arguments. Secrets stay in the server's environment for the scripts to read; the server must never copy, log or return them. `hot-inspect` is read-only (no sync, no secret). Not yet run on a real network. |
| `packages/hot/src/dust-watch.ts`, `packages/hot/src/dustgen.ts` | `dust-watch <DUST address>` (README section 12): public indexer query for the NIGHT generating DUST for an address, plus an estimate; no seed. `dustgen.ts` is pure (message parsing). The listing passed on Preprod (T38); the estimate is not yet compared with a real balance. |
| `packages/core/src/zswapfeed.ts`, `packages/cold/src/coldshielded.ts`, `packages/cold/src/cold-shielded-transfer.ts`, `packages/hot/src/hot-zswap-feed.ts` | **Cold shielded spend** (README section 13). `zswapfeed.ts` is pure (feed format and checks, unit tested); `coldshielded.ts` takes the ledger and zkir as parameters (rebuild, plan, build, prove, check). `cold-shielded-transfer` is offline and proves with local key files only; `hot-zswap-feed` needs no key. `sponsor-submit` appends shielded spends to `cold-shielded-txs.txt`. Prototype passed on Preprod; the scripts are not yet run end to end (T40-T42). |
| `packages/core/src/contractfeed.ts`, `wnightpins.ts`; `packages/cold/src/coldcontract.ts`, `wnightfiles.ts`, `wnightcold.ts`, `cold-deposit.ts`, `cold-redeem.ts`; `packages/hot/src/hot-contract-feed.ts`, `contractplan.ts`; `scripts/pin-wnight.mjs`, `copy-wnight.mjs` | **Cold wrap and redeem** (README section 14, `MERGE-PLAN.md` phase 5). `coldcontract.ts` builds a wnight call with **compact-runtime alone, never Midnight.js on the cold side** (the owner's choice: +5 bundle packages instead of ~25); `tests-sdk/coldcontract.sdk.test.ts` must keep it equal to Midnight.js's call. `wnightpins.ts` is **generated** (`npm run pin:wnight`) and committed: the SHA-256 of the compiled contract and its key files, and the pinned Preprod contract address (public); the cold side refuses anything else. Contract circuits are zkir v3, zswap's v2: `wnightfiles.ts` routes each proof by the circuit's header. `sponsor-submit` checks contract calls with the ledger's own `wellFormed` (the SDK's validator uses a blank ledger and refuses every call) and shows them through `contractplan.ts`, not `txinfo.ts` (shared with the cold page). |
| `packages/cold/src/proverlab/`, `prover-lab/`, `scripts/{build,test}-prover-lab.mjs`, `fetch-prover-keys.mjs`, `prover-lab-*.mjs` | **Prover lab, experiment** (`prover-lab/README.md`): `dist/prover-lab.html` proves one shielded output in the browser with the zkir WebAssembly prover, offline, for a throwaway key, and times it. Not part of the cold flow; separate build, so `dist/cold-page.html` is unchanged. Passed in headless Chromium and Node (~1 minute) and on Tails 5.12 in Tor Browser at security level Standard (112 s, 2 CPUs; 2026-11-28). |
| `.githooks/pre-commit`, `.gitignore`, `.gitmessage`, `CONTRIBUTING.md` | Keep secrets and wallet data out of commits. |

## Commands

`npm ci --ignore-scripts`, then `npm run build` (tsc, `dist/receiver.html`, `dist/cold-page.html` and `dist/hot-page.html`). **Scripts run from `dist/`, not from the sources in `packages/`:** rebuild after every edit. Typecheck with `npm run typecheck`.
Run scripts with `node dist/<name>.js` or the npm scripts (`cold:export-public`, `hot:watch`, `cold:transfer`, `hot:sponsor-register`, `hot:sponsor-sync`, `hot:sponsor-submit`, `probe:cold-era`).
**npm swallows flags:** write `npm run <script> -- --dry-run`. Env: `MIDNIGHT_NETWORK` (default `preprod`), `BLOCKFROST_PROJECT_ID`, `PROOF_SERVER_URL`,
`COLD_MNEMONIC`/`COLD_PASSPHRASE`, `SPONSOR_MNEMONIC`/`SPONSOR_PASSPHRASE`, plus `ASSUME_LEDGER9`, `TTL_MINUTES`, `SNAPSHOT_FILE`, `COLD_PUBLIC_FILE`,
`ALLOW_MAINNET` and others listed in the README.

## Rules that must not be broken

**Secrets.** Never print, log, write or commit a seed, phrase, passphrase, secret key or Blockfrost token. Secrets come from the environment, are deleted from
`process.env` after reading, and the master seed is wiped (`deriveAndWipe`). `redact.ts` strips `project_id=` and the token from all output, including the SDK's own
log lines; do not print endpoint URLs. **Never ask for, accept or run anything with a real recovery phrase.** Use throwaway wallets (`npm run keygen`) on a test
network; the owner runs secret-bearing steps in their own terminal.

**The cold machine is offline and holds the seed.**
- `cold-transfer` must never succeed in reaching a network: every endpoint is an unreachable placeholder, submission is a stub that rejects, and the prover stub
  rejects. Its `facade.start(seeds)` is required by SDK 2 and starts a sync that fails; the `Wallet.Sync` / `API-WS` error lines are expected and harmless.
- Cold scripts must not import `wallet.ts` or need an indexer or node. `cold-shielded-transfer` must also never use a proof server: a spend's proof input holds the coin secret key. The hot machine never receives the cold seed, passphrase or any secret key.
- The cold bundle installs from `packages/cold/bundle/` (its own `package.json` and lockfile, the root `dependencies` only), never from the root lockfile, which also holds wnight's test kit (Docker and SSH clients). Keep the two in step as CONTRIBUTING.md says, with Node 22.23.4's npm; `tests/boundary.test.ts` checks it, and that core and cold import no network module and nothing from hot.
- Production dependencies are copied to the cold machine and can read the seed. Add few, pin exact versions, prefer zero-dependency pure JS, avoid native add-ons.
  `msgpackr-extract` native files currently ship; whether to drop them is the owner's decision (`--omit=optional` is untested).

**Everything crossing the air gap is untrusted input.** Validate before parsing: `tx.hex` plain hex; snapshots via `inspectSnapshot`; zswap feeds via `inspectFeed` (and the rebuilt root must equal the tip's); QR frames strict regex, one
session, SHA-256 check, decompression cap. Do not weaken the cross-checks: `cold-transfer` refuses a snapshot for another network or address, one holding less than
the amount, or one with **protocol version below 2000000** (`assertLedger9`), and stops unless the facade is `Settled` on ledger 9 (a ledger 8 transaction is refused
by the network); hot scripts stop if `cold-public.json` names another network. The amount is digits only, smallest unit (1 NIGHT = 1,000,000 STAR). Mainnet needs
`ALLOW_MAINNET=1` and is untested.

## SDK 2 / ledger 9: what is known

- Wallets and the facade start from seeds (`WalletSeeds.fromMasterSeed`); transaction methods take no secret keys; signers are async (`keystore.signDataAsync`).
  Transactions are `WalletTransaction` handles: `serialize()` gives the bytes for `tx.hex`, `facade.adoptTransaction(bytes, 'Finalized')` reads them back and refuses
  the other ledger's bytes. The inner ledger transaction is hidden: decode the bytes with `@midnightntwrk/wallet-sdk/ledger/v9` to display it.
- **Chain-version probe** (`assumeLedger9`, on by default): without it a wallet stays on the ledger 8 variant (offline facade settled at protocol version 0; a snapshot
  came out `written by v1` at 1000300). **Only for wallets with nothing to sync: the cold machine and the unshielded wallet** (its events are JSON). **Never on a shielded or
  DUST wallet that syncs from genesis**: it fails on the ledger 8 history with "Could not deserialize ledger event". The sponsor sets `assumeLedger9: false` for the facade
  and gives it to the unshielded wallet only. `forks.v9 = MinSupportedVersion` is refused by the SDK. Snapshots must come from `hot-watch` of this version (`written by v2`).
- Ledger 9's proving provider has three methods (`prove`, `check`, `lookupKey`). An unshielded transfer needs no proof: the cold stub is never called.
- `hot-watch` and the sponsor's first sync start from scratch and can take over an hour; state is saved right after the sync, so later runs resume. A snapshot goes stale
  after any spend: take a fresh one before every transfer.
- **DUST fee.** The sponsor declares the ledger price plus `ADDITIONAL_FEE_OVERHEAD` (0.3 DUST) and gets nothing back. Explorers show only the price (1 SPECK). A full wallet
  refills in seconds, so its balance may not visibly move. `sponsor-submit` shows an SDK **estimate** before the prompt, balances only after `SUBMIT`, then reads the declared
  fee from the final bytes. Change always returns to the sender (no change-address option); the recipient output sits in a "fallible" part by default.
- Preprod and mainnet go through Blockfrost; Midnight-hosted endpoints there were retired. Run the proof server locally (9.0.0); it sees secret keys inside proof requests.
- Use `read -rs` for secrets, one step at a time. A wrong passphrase silently gives a different empty wallet: compare the address before funding.
- **QR frame format `MQR1`** exists three times and must agree (`mqr-core.ts`, the receiver page, `qr_scan.py`; same regex, `MAX_FRAMES = 9999`). On Tails the browser cannot use
  the camera; use `tools/qr_scan.py` (OpenCV `>=4.8,<5`, wheels matching Tails' Python).
- Do not guess SDK 2 signatures silently: read `node_modules/@midnightntwrk/*/dist/*.d.ts` or ask the owner, and mark unavoidable assumptions `SDK2-UNVERIFIED`
  (`grep -rn SDK2-UNVERIFIED src`). Do not call anything working on ledger 9 unless README section 4 shows it passed on Preprod; entries marked SDK 1.2 are history.

## Conventions

- TypeScript strict, `NodeNext`: relative imports need `.js`. Comments say why, not what; error messages say what to do next.
- Scripts that move money show what will happen and require a typed confirmation (`SEND`, `SUBMIT`). Every script shows `Network:` before it acts (`cold-transfer` on its review screen); keep that.
- New behaviour gets a README entry: the test table (section 4), "Verified and still unverified" (section 6), new environment variables. **Verified means run on a real
  network**; code that passed tests on fake data is "not yet run".
- The cold bundle is `dist/`, production `node_modules`, `package.json` and the README (README section 5). Build-only files do not go to the cold machine.

## Version control (full rules in `CONTRIBUTING.md`)

- **Do not commit, push, tag or rewrite history unless asked.** Stage named files, never `git add -A`; read `git status` first. Wallet data (`*.snapshot.json`, `tx.hex`,
  `cold-public.json`, `.wallet-state/` (and the older `wallet-state-*.json`), `.env`, `*.mqr`, `received-*`, and wnight's `midnight-level-db/`, `.deployment.json`) is never staged and its `.gitignore` entries never loosened.
- **Never bypass `.githooks/pre-commit`** (`--no-verify`, or `allow-secret` to force a commit through). If it blocks, stop and tell the owner what it flagged.
- Commits: `type(scope): summary` plus honest trailers `Verified:` (`not run`, `tsc only`, `unit tests`, `preprod T3-T5`) and `Touches-cold: yes|no`. Cold-side files:
  `cold-*`, `keygen`, `qr-send`, `qr-decode`, `config`, `keys`, `hex`, `mqr`, `mqr-core`, `qr-render`, `redact`, `snapshot`, `tools/qr_scan.py`, the production dependencies,
  and the cold page: `packages/cold/src/coldpage/`, its template and build script, `txinfo`, `timefmt`, and every package the build lists as inlined.
  Dependency changes get their own `build(deps)` commit with the lockfile.

## Testing

- `npm test`: SDK-free unit tests in `tests/` (pure modules, fake data). Keep them SDK-free.
- `npm run test:sdk`: `tests-sdk/`, the only tests that import the SDK. They compare the cold page's code with the SDK facade
  offline, with random throwaway keys and made-up snapshots. Run after any SDK or ledger upgrade and any change to `packages/cold/src/coldpage/`.
- `npm run test:page`: drives the built `dist/cold-page.html` in headless Chromium (`scripts/test-cold-page.mjs`); build first.
- `npm run test:server` (Python `unittest`, `tests-hot/`) and `npm run test:hotpage` (`scripts/test-hot-page.mjs`, Chromium):
  the hot page and its server with stand-in scripts in `tests-hot/fake-dist/`. Run after any change to `tools/hot_server.py`,
  `packages/hot/src/hotpage/` or the wording of `sponsor-submit`'s question (`PROMPT` in the server must match it).
- The SDK-dependent scripts are checked by `tsc` and the manual plan in `README.md`. Passing these tests is not "verified":
  that word means run on a real network. Never verify a script or the page with a real seed.
- **The hot server must keep its rules:** 127.0.0.1 only, token plus `Host` and `Origin` checks on every request, fixed argv,
  no request data in a command line or environment, `SUBMIT` only at the prompt and bound to the `tx.hex` the run started with.
  The hot page reuses `coldpage/mqr-web.ts` but repeats the cold page's QR and camera glue on purpose, so the cold page's bytes
  do not change when the hot page does.
- **The cold page must stay unable to reach a network:** nothing loaded from outside the file, `connect-src 'none'` in the
  template, no storage. It must keep every check `cold-transfer` makes, and `verifyBuilt` on the bytes it shows.

## Midnight docs

`docs.midnight.network`: `sdks/official/wallet-developer-guide`, `guides/node-server-wallet` (still shows ledger 8 code), `guides/manage-dust`, `guides/dust-sponsorship`,
`guides/networks-and-environments`, `guides/local-proving`, `relnotes/ledger-9`, `api-reference/ledger/`. Re-read a page when a claim about the SDK matters.
