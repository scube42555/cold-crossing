# Phase 4 spike: proving wnight's deposit and redeem on the cold machine

`MERGE-PLAN.md` section 5 asks four questions before any cold wrap or redeem is built. This folder holds the throwaway
code that answers them and the answers. Nothing here is part of the cold bundle or of `dist/`.

`prove-contract.ts` runs offline and holds no secret. It draws throwaway keys, makes the contract state by running the
compiled constructor (and, for redeem, one deposit) in the runtime, and registers the two verifier keys as a deploy
would. It then builds the call with Midnight.js's `createUnprovenCallTxFromInitialStates`, the same function a cold
script would use with a contract state feed. Finally it proves the call in-process with the contract's own key files and
the zk parameters from `prover-keys/`:

```bash
PATH=<node 22.23.4>/bin:$PATH
unshare -rn node_modules/.bin/tsx spike/phase4/prove-contract.ts deposit      # or redeem; SKIP_PROVE=1 stops before proving
```

## Verdict: go (2026-11-30)

Cold contract proving works. A deposit and a redeem were each built and proved offline under `unshare -rn` from public
feeds, given DUST by `sponsor-submit`, and accepted on Preprod. Wallet A went 39 → 40 → 39 wNIGHT and
14897 → 14896 → 14897 tNIGHT. Proving takes about 5 minutes (deposit) and 15 to 18 minutes (redeem) on the Tails laptop,
within its memory. The recommended design of `MERGE-PLAN.md` section 5 holds: the cold machine builds and proves
everything it spends or signs, so the hot machine cannot change the mint's owner or the redeem's recipient. Phase 5 can
start; the list for it is under question 4.

## Answers (2026-11-30)

### 1. Proving time and memory: yes, both fit the cold machine

Measured offline under `unshare -rn`, with Node 22.23.4 on the hot laptop (i7-7820HQ, 8 logical CPUs; proving used one
core). The Tails column scales by 1.64, the ratio measured for the zswap spend (1 spend + 2 outputs: 214 s here, 351 s on
Tails on 30 Nov, README T41).

| Call | Proofs in the transaction | Here | Peak RSS | Tails laptop (estimate) |
|---|---|---|---|---|
| `deposit` | contract `deposit` (k=14), zswap output for the minted coin (k=14) | **140 s** (177 s in the Preprod run) | 710 MiB | about 4 to 5 min |
| `redeem`, as Midnight.js builds it | contract `redeem` (k=15), burn output (k=14), transient for the contract's coin (spend k=15 + output k=14) | **378 s** | 1.38 GiB | about 10 min |
| `redeem`, complete, as `cold-redeem.ts` builds it | the above, plus the wallet's own wNIGHT spend, and its change output when there is change | **553 s** with no change (Preprod run), **645 s** with change (dry run) | 1.43 / 1.59 GiB | about 15 / 18 min |

The deposit adds no zswap spend: the NIGHT it locks comes from unshielded inputs, which need only signatures. The cold
machine has 3.2 GiB; 1.4 GiB fits.

**Two provers are needed.** The contract was compiled with compactc 0.36.1 to **zkir v3**
(`midnight:ir-source[v3-generic]`), but the zswap circuits in `prover-keys/` are **zkir v2**. The prover picks the runtime
from each circuit's header, as the wallet SDK's `WasmProver` does. `@midnightntwrk/zkir-v3` 3.2.1 is already in the root
lockfile (through `wallet-sdk-prover-client`), but not yet in the cold bundle: it would be a new cold dependency to review.

**Key locations.** The ledger asks for contract keys as `contract:<address>/<circuit>?vk=<verifier key hash>`, and for
zswap keys as `midnight/zswap/spend|output`. The cold side would pin `deposit.prover`, `redeem.prover` (22.5 MB and
45 MB), their verifiers and `.bzkir` by SHA-256, as it pins `prover-keys/`. The parameters for k=14 and k=15 are already
in `prover-keys/`.

### 2. Finding the minted coin: by decryption, like any received coin

The plan expected that minted coins carry no ciphertext, so the cold wallet would have to watch for them. That is not
the case when the call is built by Midnight.js with the wallet's encryption key, as `createUnprovenCallTxFromInitialStates`
requires. Applying the deposit's offer to an empty `ZswapLocalState` with the caller's keys finds the coin (value and
wNIGHT type); with other keys it finds nothing. So `cold-shielded-transfer`'s rebuild from a feed already finds it once
`sponsor-submit` appends the deposit's identifier to `cold-shielded-txs.txt`. No `watchFor` is needed.

### 3. Stale contract state: the call fails whole, harmlessly

Both calls put everything in the transaction's **guaranteed** part: the contract call has a guaranteed transcript and no
fallible one, and the minted output, the burn and the NIGHT payout are in the guaranteed section. The transcript records
every contract read with the value it expects (`popeq`): 4 checks for `deposit`, which reads the `deposits` counter and both totals, and 8 for `redeem`, which also reads
the `redeemed` set. The ledger re-runs it against the state at inclusion. So any
deposit or redeem by anyone between the feed and inclusion makes the guaranteed part fail. The whole transaction is then
rejected, with no fee taken and nothing moved. The deposit's mint nonce depends on the counter as well, so the coin
itself would differ.

How often this happens: only the owner's wallets call this deployment. A stale feed costs a new feed and a new proof
(4 or 15 minutes on the cold machine), never funds. The same rule as the zswap feed applies: build the feed, prove and
submit within one sitting. A contract with other users would need retries.

### 4. Does `sponsor-submit` balance it with DUST only? Yes, for both (Preprod, 30 Nov 2026)

**Deposit.** `cold-deposit.ts` (offline under `unshare -rn`, wallet A as the cold wallet) built deposit(1 NIGHT) from a
`hot-contract-feed.ts` feed, proved it in 2 min 57 s, let the wallet SDK add and sign one NIGHT input (4839 in, 4838
change) from the `hot-watch` snapshot with `tokenKindsToBalance: ['unshielded']` (its proving stub was not called), and
wrote a 12,241-byte `tx.hex`. `sponsor-submit` added DUST only, as for any cold transaction, and submitted
`0005d8518c6a…cb410b` (fee 0.878 DUST). Afterwards the wnight CLI showed wallet A at 14896 tNIGHT (from 14897) and 40
wNIGHT (from 39): the SDK wallet found the minted coin by its normal sync, which confirms answer 2 on chain.

**Redeem.** With the deposit's identifier added to `cold-shielded-txs.txt`, a new `hot-zswap-feed` and a new contract
feed, `cold-redeem.ts` (offline, wallet A) found 40 wNIGHT in 2 coins and redeemed 1 wNIGHT. For that it chose the coin
the deposit had minted, so no change was needed: answer 2 confirmed from the cold side too. It built 1 spend, 1 output
(the burn), 1 transient and the call, proved them in 9 min 13 s (peak 1,427 MiB), and wrote 27,261 bytes. Nothing
unshielded is signed: the NIGHT comes from the contract. `sponsor-submit` added DUST only and submitted
`0095c1d9ae9a…53d725` (fee 1.305 DUST), and appended it to `cold-shielded-txs.txt`. Afterwards wallet A showed 14897
tNIGHT and 39 wNIGHT.

**One fix was needed in `sponsor-submit`.** The wallet SDK's `validateTransaction` checks against `LedgerState.blank`,
which holds no contracts, so it refuses every contract call: `call to non-existant contract`. The first try stopped
there, before any fee. `sponsor-submit` now runs the ledger's own `wellFormed` for a transaction with contract actions,
with signatures and zswap proofs verified and the contract proof left to the node (`verifyContractProofs = false`), with
the block's real parameters for the final check. Transactions without contract actions go through the SDK as before.

**Found for phase 5:**
- `sponsor-submit`'s plan does not understand contract calls. For a deposit it shows the NIGHT locked in the contract as
  an imbalance ("inputs and outputs of NIGHT differ by 1000000") and its "After" line ignores it. For a redeem it
  shows "From: (no unshielded inputs)", a snapshot warning and "differ by -1000000". It should name the call, what the
  contract receives or pays, and to whom.
- `sponsor-submit` appends a transaction to `cold-shielded-txs.txt` only when it spends shielded coins. A cold deposit
  must be appended too, or `hot-zswap-feed` will not show the cold wallet its new wNIGHT.
- The feed is not yet checked against the chain on the cold side, and the contract's key files are read by name. Both
  should be pinned as the zswap feed and `prover-keys/` are.

- Both scripts run from the repository: the cold bundle carries neither Midnight.js nor `@midnightntwrk/zkir-v3`, and
  the contract's key files (deposit 22.5 MB, redeem 45 MB) would join `prover-keys/`. Review both dependencies for the
  cold machine, and measure the bundle's growth.
- `cold-redeem` sets the zswap spend's expiry from the feed but Midnight.js dates the call's intent from the clock; on the
  cold machine they must agree (they did here). Use one expiry for both.
- Tails timings are estimates (×1.64 from the zswap spend); measure them in phase 5.
