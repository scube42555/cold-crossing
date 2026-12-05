# Bridge spike B0: open questions O1, O2, O3

From [BRIDGE-DESIGN.md](../../BRIDGE-DESIGN.md) section 9. All three were run offline on 2026-12-05, with no chain, no
network and no real keys; every key was a throwaway drawn by the test. The answers are **yes** to all three, with one
condition on O1.

## O1: does the recipient's wallet find a minted coin by itself?

**Yes, if the transaction's builder encrypts the coin's note to the recipient's encryption key.**

- A contract's `mintShieldedToken` records only the coin and the recipient's **coin** key, so the circuit never sees an
  encryption key. The note is added later, by whoever turns the call into a transaction:
  `ZswapOutput.new(coin, segment, coinKey, encryptionKey)` in the ledger.
- `o1-o2.mjs` mints to Alice's coin key from an operator call. Then:
  - with the note encrypted to Alice's encryption key, applying the offer to Alice's empty local state gives her
    **1 spendable coin**;
  - Bob's keys see nothing;
  - a note encrypted to someone else's key leaves Alice with nothing.
- The coin's commitment is the same whichever key the note uses, so the contract's transcript accepts any note.
- **Midnight.js** encrypts a third party's note when given the key (`additionalCoinEncPublicKeyMappings`: coin key →
  encryption key). Without it, it **refuses** to build (`ZswapOutputResolutionError`) rather than encrypt the coin to
  the caller. `o2-prove.ts` checks this: Alice can read the note, and the operator (the caller) cannot.

**Consequence for the design:** the user gives a **full shielded address** (coin key and encryption key, as
`mn_shield-addr_…` carries), encrypted in the lock's metadata. The operator's mint builder uses both keys. The `mintSeed`
recompute (design 3.3) is no longer needed to find the coin. It stays only as an optional cross-check.

## O2: can `mint` check that the caller is the operator?

**Yes, with the operator's secret as a private input (a witness) and a hash of it in the ledger.**

- `opmint.compact` compiles with Compact 0.36.1 as written:
  - `witness operatorSecret()`;
  - `operatorCommitment(secret) = persistentHash([domain, secret])`, stored at deployment;
  - `assert(disclose(operatorCommitment(operatorSecret()) == operator))` in `mint`. Only the comparison's result is
    disclosed.
- `o1-o2.mjs` (simulator):
  - a wrong secret is refused ("Not the operator") and the right one mints;
  - the same lock cannot be minted twice;
  - the public state holds the commitment, not the secret.
- `o2-prove.ts` (real proof, under `unshare -rn`, so no network):
  - Midnight.js builds the call with the secret in the private state;
  - a wrong secret fails while the call is built, before any proof;
  - the WASM provers prove it in **213.5 s** (peak RSS 741 MiB), on the same machine where a wrap takes about
    200–220 s;
  - the proved transaction is 11,834 bytes once bound, and the secret's bytes are not in it.
- The cold page's contract builder (`packages/cold/src/coldcontract.ts`) already passes the call's
  `privateTranscriptOutputs` to the ledger. That's where a witness's values go, so the page needs a way to supply the
  witness, not a new proving path.

## O3: can the cold page sign Cardano transactions offline?

**Yes, with CSL (`@emurgo/cardano-serialization-lib-browser` 17.0.0), inlined the way the cold page inlines the
Midnight WASM.**

- Its WASM has the same wasm-bindgen layout as the Midnight packages, so `scripts/build-cold-page.mjs`'s
  `startedModule` approach works unchanged: instantiate from embedded bytes, no fetch, CSP `default-src 'none'`.
- `o3/` builds a test page of **4.63 MB**: CSL's WASM is 2.79 MB of it, plus about 0.9 MB of glue. Added to the cold
  page (27.85 MB today), it would make about 32.5 MB.
- `o3/hot.mjs` (Node, CSL nodejs build):
  - the CIP-1852 derivation (m/1852'/1815'/0'/0/0, stake at 2/0) gives the **published test vector's** first testnet
    address for "test walk nut penalty …";
  - it builds an unsigned transaction: 2 tADA plus 100 of a tUSDM-like token, a fee, a validity slot, and 150 bytes of
    "ciphertext" metadata in five 64-character chunks.
- `o3/run.mjs` opens the page from `file://` in headless Chromium **with the network emulated offline**. Results:
  - the page starts in about 0.5 s;
  - it derives the same address as Node;
  - it shows exactly what Node decodes (input, output with the token, fee, ttl, metadata);
  - it signs;
  - the witness verifies against the body hash, made by the key that owns the input's address;
  - the signed transaction assembles;
  - no request is made besides the page itself, and there is no script error.

**Tor Browser on Tails: passed** (2026-12-05). `o3/work/o3-page.html` and `o3/work/unsigned.json` (a throwaway phrase,
nothing else) were copied to Tails and the JSON loaded in the page. It showed the transaction and ended with
`matches true` and a witness. To repeat it: rebuild with `node hot.mjs && node build.mjs`, copy both files, open the
page, and load the JSON.

## Files

| File | What |
|---|---|
| `opmint.compact` | The spike contract: operator-only shielded mint to a named coin key |
| `o1-o2.mjs` | O1 and O2 in the simulator, plus the note test with the ledger's local state |
| `o2-prove.ts` | O2 with a real proof (Midnight.js call plus WASM provers), offline |
| `o3/` | O3: `hot.mjs` (keys, unsigned transaction), `build.mjs` (offline page), `run.mjs` (sign in Chromium, check in Node); its own `package.json` |

To run, from the repository root (Node 22):

```
(cd spike/bridge-b0 && compact compile +0.36.1 opmint.compact managed/opmint)
node spike/bridge-b0/o1-o2.mjs
unshare -rn npx tsx spike/bridge-b0/o2-prove.ts
(cd spike/bridge-b0/o3 && npm install --ignore-scripts && node hot.mjs && node build.mjs && node run.mjs)
```

`managed/` and `o3/work/` are ignored by git: compiler output, and the run's throwaway phrase and page.
