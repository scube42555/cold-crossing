# Bridge refunds (version 2): design note

Status: **deferred: a possible future update** (owner's decision, 2026-12-08). Nothing here is built, and version 1 (no
refunds) stays the bridge. Kept as the plan for when someone other than the operator locks tokens. It expands
`BRIDGE-DESIGN.md` section 2.3 and is phase B6's refund part. Test networks only: Cardano **Preprod**, Midnight **Preview**.
The decisions in section 11 are open until then.

## 1. The problem

In version 1 a lock sends the token straight to bridge N's shared 2-of-2 address. Only the operator's two shares can move
it. If the operator disappears, loses a phrase, or just never mints, the user's tokens are stuck for good. The same goes for
a lock the relay rejects (wrong size, bad metadata): it waits for "a manual decision" that only the operator can make.

Version 2 gives every lock a way back to its user after a deadline, slot **S**, without giving the user any way to take
tokens that already back minted wUSDM.

## 2. Summary

1. **Per-lock address.** A lock goes to its own native-script address: "the operator's 2-of-2, **or** the user's key from
   slot S on". It needs no Plutus.
2. **Sweep before mint.** Before minting, the operator moves the lock into the bridge's shared 2-of-2 address, the
   **reserve** (today's lock address, unchanged). The mint waits until the sweep is k blocks deep. Once swept, the refund
   branch is gone, so a token can never be both refunded and minted.
3. **S is a convenience, not a safety parameter.** Because the mint waits for the sweep, every race between sweep and refund
   is safe: whichever lands first wins, and a mint happens only if the sweep won. S only decides how long a user waits for a
   refund and how long the operator has to act.

The Midnight contract does not change. Burns and payouts do not change: payouts already come from the reserve.

## 3. The lock script

```
any [
  all [ sig(H_N), sig(C_N) ],     -- the operator: hot and cold share of bridge N (as today)
  all [ sig(U), after(S) ]        -- the user's payment key, from slot S on
]
```

- `H_N`, `C_N`: bridge N's shares (account N', `bridgeops.ts`). `U`: the payment key hash of the user's own Cardano wallet,
  the key that signs the lock. `S`: an absolute slot (Preprod: one slot per second, `preprodSlotOf`).
- The address is the script hash as an enterprise address, as `lockScript` makes today. A different `U` or `S` gives a
  different address, so in practice **one address per lock**.
- `after(S)` is a native-script `TimelockStart`: a transaction satisfies it only if its validity interval starts at or
  after S (`set_validity_start_interval_bignum(S)`). CSL 17 has every part: `new_script_any`, `new_script_all`,
  `new_timelock_start` (checked in `node_modules`, 2026-12-08).
- Spending needs the script in the witness set, as the payouts already do (`add_native_script_input`, `set_native_scripts`
  in `bridgepayout.ts`).

## 4. The lock (version 2)

The hot machine builds it; the user's cold wallet signs it with `cardano-sign --expect-lock`, as today. Changes:

- **Output:** the token, of one allowed size, to the per-lock address, with the minimum ADA **plus a cushion of 0.5 tADA**
  (proposed). The cushion pays the later transaction's fee: the refund (the user's), or the sweep (the operator's). So a
  refund spends the lock alone and needs no other coin of the user's.
- **Metadata, label 8545 version 2:** `{ v: 2, d: [sealed destination], u: U, s: "S" }`. Here `d` is unchanged from
  version 1, `U` is 56 hex characters, and `S` is a decimal string, because the metadata helper writes numbers as 32-bit
  integers. `U` and `S` are public anyway: the lock is sent from the user's address, and the script shows both once spent.
- **What the cold signer must add to its checks** (`cardano-sign --expect-lock`, version 2):
  - `U` is **the signer's own** payment key hash. Otherwise a hostile hot machine could put its own key in the refund
    branch and take the tokens after S.
  - The output address is the one the script gives for the config's `H_N`, `C_N`, this `U` and this `S`. The signer
    rebuilds the script itself and does not take the address from the hot machine.
  - `S` lies within `[now + T_min, now + T_max]` (section 7), so the hot machine can neither lock the tokens away for
    months nor make the operator give up at once.
  - The seal is the one made cold (`bridge-seal`), as today.

## 5. Finding the locks

Every lock is now at a fresh address, so reading one address's history (`bridge-scan` today) finds none. Two sources:

1. **The metadata label (primary).** Blockfrost's `/metadata/txs/labels/8545` lists every transaction carrying the label.
   **Demeter serves it** (checked 2026-12-08: it returned the B3 lock `d43959fb…` for 8545 and today's registration
   `5a1e825e…` for 8547). The label is public and anyone may use it, so the relay keeps only those it can verify: version 2,
   a valid `U` and `S`, and an output to the address that `H_N`, `C_N`, `U` and `S` give. Locks for other bridges or other
   operators simply do not match. It is a scan over all of Preprod's uses of the label, which is small today. Pages and a
   saved cursor keep it cheap later.
2. **A list file (fast path).** `bridge-lock` appends the lock it submitted to `bridge-locks.txt`, as `sponsor-submit`
   does with `cold-shielded-txs.txt`. Nothing depends on it: the label scan finds the same locks after a loss, and
   `bridge-discover` uses the label scan.

The relay reports each lock as **unswept** (still at its own address: shows S and time left), **swept** (at depth d in
the reserve, waiting for its mint), **refunded**, or **rejected** (refundable after S, never swept).

## 6. The sweep

### 6.1 Why it is needed

Cardano cannot see Midnight, so no script can say "refundable unless minted". The only way to end the refund branch is to
spend the lock UTxO into an address without one. The sweep does that.

### 6.2 Sweep first, then mint

There is no atomic step across two chains, so one order must carry the risk:

| Order | If the operator stops between the two steps | Who loses |
|---|---|---|
| Mint, then sweep | The user holds wUSDM **and**, after S, refunds the lock: the token is counted twice | Every wUSDM holder: the reserve backs less than `totalMinted` |
| **Sweep, then mint** | The lock is in the reserve, but no wUSDM was minted for it | That one user, for that one lock, until the operator mints |

**Sweep first.** The bad case is that of version 1 for every lock (operator trusted to mint), shrunk to the locks caught
between the sweep and the mint, a window of minutes when the operator works normally. It never breaks the reserve.

### 6.3 Mechanics

- **Built hot** (`bridge-sweep-prep`, or part of the relay). Inputs: every lock to sweep (each with its script), at most
  a size limit's worth per transaction. One output: all their tokens and ADA to the reserve address, less the fee, which
  the cushions pay.
  - **Validity upper bound (TTL) at most S − M** of the earliest S swept (M in section 7). A sweep that has not landed by
    then expires, and the user's refund is clean.
- **Signed cold** by the operator's cold share. The cold side rebuilds each input's script from the pending file's `U`
  and `S` and the config's `H_N`, `C_N`. It checks the spent value against the hot file's claim, as payouts check theirs
  (`bridgepayout.ts`; the chain refuses a wrong input value anyway). It checks that the only output is the reserve, with
  exactly the tokens of the inputs.
- **Hot share added and submitted** on the hot machine, as `bridge-payout-submit` does.
- **Round trips.** The sweep needs a cold signature, so a mint now takes two crossings instead of one. They pipeline: one
  cold session signs the sweep of the new locks **and** mints the locks whose sweep the hot side reports k blocks deep.
  With steady traffic that is one crossing per round, as today.

### 6.4 The mint after the sweep

`bridge-mint` takes from `bridge-pending.json` only locks marked swept, with the sweep's transaction id and its depth
(≥ k). The keyed hash in `minted` stays that of the **original lock** (`lockTxId#index`). The contract is unchanged and the
"never twice" rule still holds.

**Trust:** the cold side relies on the hot side's claim that the sweep is k deep, as it already relies on the hot side's
claim that a lock exists (`BRIDGE-DESIGN.md` 2.1 step 4 names an independent check that is not built). A false "swept"
claim would let a lock be minted and later refunded. In the owner's setup the user and the operator are the same person,
and a hostile hot machine gains nothing from the user's refund. With outside users, a hot machine colluding with one
would. That is one more reason to build the independent check before outside users.

## 7. Choosing S

The quantities, with proposed values for Preprod:

| Name | Meaning | Proposed |
|---|---|---|
| k | Depth of a lock before the relay lists it, and of a sweep before the mint (as 2.1a) | 10 blocks (~3–4 min) |
| T | How far ahead `bridge-lock` sets S by default: S = tip slot + T | 72 h |
| T_min, T_max | What the user's cold signer accepts for S − now | 6 h, 30 days |
| M | The operator sweeps a lock only while S − now ≥ M; a sweep's TTL is at most S − M | 2 h |

**What bounds S from below.** The operator needs time to see the lock (k blocks), run the relay (by hand, "when wanted"),
make a cold crossing to sign the sweep, and submit before S − M. With one person as user and operator, a day is ample. 72 h
leaves room for a weekend. **T_min = 6 h** is the floor under which the operator will almost surely give up, so the lock
becomes a delayed refund.

**What bounds S from above.** The time a user waits for a refund if the operator vanishes. **T_max = 30 days** keeps a
hostile hot machine from setting S years ahead.

**Why S cannot break safety.** Before S only the operator can spend the lock. From S on both branches can, and the first
transaction to land wins:

- The sweep wins → no refund is possible any more; the mint follows after k blocks.
- The refund wins → the sweep is invalid (its input is spent) and nothing is minted.
- Neither lands → the user refunds whenever they like after S.

The mint never comes before a confirmed sweep, so no ordering gives both. M is there to avoid wasted fees and confusing
races, not for safety. The remaining risk is a Cardano rollback deeper than k that undoes a sweep after the mint. Version 1
has the same risk for locks, and the answer is the same: k = 10 on Preprod, far more on mainnet.

**Example timeline** (T = 72 h, M = 2 h): lock at Monday 10:00 → S = Thursday 10:00. The relay lists it from about 10:04.
The operator may sweep until Thursday 08:00, and the sweep's TTL is at most Thursday 08:00. The mint comes after the sweep
is 10 blocks deep. If nothing has happened by Thursday 10:00, the user's cold wallet signs the refund.

## 8. The refund

- **Built hot** (`bridge-refund-prep <lock>`): it spends the lock UTxO alone, with its script in the witness set and a
  validity start of S (at or after it). Its one output, the whole value less the fee, goes to the user's own address.
- **Signed cold** by the user's Cardano wallet (`cardano-sign --expect-refund`). It checks:
  - the script's refund branch names **its own** key;
  - the only output is to its own address;
  - the fee is within `MAX_FEE_LOVELACE`.
- **Submitted hot** (`cardano-submit`). Before S the chain refuses it (outside the validity interval), so the hot side
  refuses to build it early and says when it becomes possible.
- **Rejected locks** (wrong size, bad seal) are refunded the same way: version 2 removes the "manual decision" of version 1.

## 9. What changes where

| Part | Change |
|---|---|
| `bridge.compact` | **None.** Mint keyed by the original lock, sizes, burns, `markPaid`: as today. |
| `core/bridgeops.ts` | `refundableLockScript(H, C, U, S)`, lock metadata v2 (build and parse), checks. Pure, unit tested. |
| `bridge-lock` (hot) | Per-lock address, cushion, metadata v2, S = tip + T; appends to `bridge-locks.txt`. |
| `cardano-sign` (cold) | `--expect-lock` v2 checks (own U, rebuilt address, S bounds); new `--expect-refund`. |
| Relay (`bridge-scan`) | The label scan and list file; the per-lock states (section 5); sweep candidates. |
| New: sweep | `bridge-sweep-prep` (hot), the operator's signature (cold, `bridge-sweep` or part of `bridge-mint`), `bridge-sweep-submit` (hot). |
| `bridge-mint` (cold) | Only swept locks, at depth k. |
| New: refund | `bridge-refund-prep` (hot), `cardano-sign --expect-refund` (cold), `cardano-submit`. |
| Payouts, `markPaid`, burns | **None:** they use the reserve, today's lock address. |
| `bridge-discover` | Also lists unswept version 2 locks per bridge (label scan). Registration unchanged. |
| Hot page, optical link | New goals: sweep (with the mint), refund. The QR kinds for the sweep's files. |

**Version 1 locks** (straight to the reserve) can stay valid: they are simply locks that need no sweep. Keeping them
costs nothing in the contract. Whether `bridge-lock` should still offer them is an open question (section 11).

## 10. Phases

| Phase | Content | Where |
|---|---|---|
| R0 | Spike: a token locked to a refundable address with S = now + 15 min; a refund before S is refused by the chain and accepted after it; a second lock swept before S, after which a refund is refused. Fees measured. | Preprod, throwaway keys |
| R1 | `bridgeops.ts`: the script, metadata v2, checks; unit tests (script shape, addresses per U and S, metadata limits, parse refusals). | offline |
| R2 | Lock v2: `bridge-lock`, `cardano-sign --expect-lock` v2. | Preprod |
| R3 | Relay: the label scan, list file, states; sweep prep, cold signature, submit. | Preprod |
| R4 | Mint after the sweep; the pipelined round. One full lock → sweep → mint. | Preprod → Preview |
| R5 | Refund: prep, `--expect-refund`, submit; one lock refunded after S, one rejected lock refunded. | Preprod |
| R6 | `bridge-discover`, hot page, optical goals, README rows. | |

## 11. Decisions for the owner

1. **Go ahead with version 2 at all?** With you as both user and operator, version 1's risk is your own. Version 2 matters
   once anyone else locks tokens.
2. **T, T_min, T_max, M:** 72 h, 6 h, 30 days, 2 h as proposed?
3. **The cushion:** 0.5 tADA per lock, paying the refund or the sweep fee? Whatever the sweep fee leaves goes to the
   reserve as ADA.
4. **Version 1 locks:** keep accepting them (no refund), or have `bridge-lock` make only version 2 locks?
5. **Sweep signing:** in `bridge-mint`'s session (one cold command signs the sweep and mints what is ready), or its own
   `cold:bridge-sweep`?
6. **The independent check of hot claims** (lock exists, sweep k deep): before version 2, with it, or later?
