# Bridge design: Cardano Preprod ↔ Midnight Preview, shielded on arrival

Status: **in progress** (2026-12-05). The round trip works: B4 done (1 tUSDM burned on Midnight Preview and paid out on Cardano Preprod from the 2-of-2, marked paid). B0 done (O1–O3 answered, `spike/bridge-b0/README.md`); B1 done (`packages/contract/src/bridge.compact`, 12 simulator tests); B2 done (a Cardano Preprod transfer built hot, signed offline, submitted through Demeter); B3 done (1 tUSDM locked on Cardano Preprod and minted shielded on Midnight Preview, found by the cold wallet). Test networks only.

## 1. What it is

A two-way bridge for one Cardano native token, first **tUSDM** on **Cardano Preprod**, to and from **Midnight Preview**,
run by a trusted operator: you. Since 2026-12-18 a bridge can also move **ADA itself** (`cardano.asset` "lovelace";
README section 16, "An ADA bridge"): the same contract, deployed with ADA's asset id and sizes in lovelace. What is new compared with VIA's USDM bridge and the official NIGHT bridge:

- **Shielded on arrival.** The Midnight side mints **shielded** coins straight to the recipient. No unshielded stop and
  no wrap step.
- **No long-lived hot wallet key holds value.** The operator's keys are split, so nothing moves without the cold
  machine: a 2-of-2 lock address on Cardano (one hot share, one cold share), and a Midnight mint key held only on the
  cold machine. The user's own keys (Cardano and Midnight) are cold as well.
- **The relay can go offline.** Pending requests wait on chain, and nothing is done twice (section 6).

It is **not** trustless: the operator could refuse to mint or pay, and knows which lock became which mint. A trustless
bridge, with each chain checking the other's proofs, is out of scope.

Terms: **lock** (user → Cardano lock address), **mint** (operator → shielded coin on Midnight), **burn** (user gives a
shielded coin back on Midnight), **payout** (lock address → user on Cardano). "wUSDM" below means the shielded token
the bridge contract mints. Its token type is `tokenType(domain, contract address)`, as for wNIGHT.

## 2. The flows

### 2.1 Cardano → Midnight (lock, then mint)

1. **Cold, user:** choose an amount (one of the fixed sizes, section 7) and a **fresh** shielded address to receive it
   (its coin key and encryption key: O1 showed both are needed). Draw a random 32-byte `mintSeed`. Encrypt
   `{recipient shielded address, mintSeed}` to the operator's encryption key. Sign a Cardano transaction that sends the tUSDM to the lock address, with the ciphertext as
   metadata (built unsigned on the hot machine, section 4).
2. **Hot:** submit the signed lock transaction to Cardano Preprod.
3. **Hot, relay:** when the lock has enough confirmations (k blocks, 2.1a), write it to a `bridge-pending.json`
   request file: the lock's transaction id and output index, amount, and ciphertext. Lock data is public.
4. **Cold, operator:** check each request against an independent Cardano snapshot of the lock address (the UTxO
   exists, has the right token and amount, and was not already minted). Decrypt the destination, then build and **prove**
   `mint` on the cold page with the operator's secret as a witness. The result is a `tx.hex`.
5. **Hot:** the sponsor balances it (pays DUST) and submits it, as `sponsor-submit` does today.
6. **Cold, user:** the wallet finds the coin by itself: the operator's builder encrypts the coin's note to the recipient's
   encryption key (section 3.3, answered by O1). The coin arrives through the zswap feed like any other.

2.1a Confirmation depth on Cardano Preprod: start with k = 10 blocks (about 3–4 minutes), adjustable. Mainnet would need
much more.

### 2.2 Midnight → Cardano (burn, then payout)

1. **Cold, user:** on the cold page, build and prove `burn(coin, destCiphertext)`. This is like wnight's `redeem`: the
   transaction creates a fresh wUSDM coin for the contract, and the contract burns it. `destCiphertext` is the Cardano
   address to pay, encrypted to the operator.
2. **Hot:** the sponsor balances and submits it.
3. **Hot, relay:** when the burn shows up in the contract's state, draft a Cardano payout from the lock address
   (selected UTxOs → the user's address, change back to the lock address), with the burn's id in the metadata, encrypted
   to the operator so that only the operator can match the payout to the burn. It is saved as an unsigned transaction.
4. **Cold, operator:** check the draft against the contract state (the burn exists and is not already paid; the amount
   and destination match the decrypted request), then add the **cold** witness.
5. **Hot:** add the **hot** witness and submit.

Both operator keys sign every payout, so the hot share alone cannot release anything.

### 2.3 Refunds (version 2)

If the operator disappears, locked tUSDM is stuck. A refund path needs the lock to be a script with a timelock:
"operator 2-of-2, **or** the user's key after slot S". Native scripts support that (`all`/`any`/`after`), so no Plutus is
needed. But it makes a lock address per user, and the relay would have to watch many addresses. Version 1 uses one
shared 2-of-2 address with no refund, which is acceptable while you are both operator and user. Version 2 adds it:
designed in `REFUND-DESIGN.md` (2026-12-08: per-lock refundable addresses, a sweep into the shared address before
each mint, choosing S), and **deferred** by the owner as a possible future update.

## 3. The Midnight contract (`bridge.compact`)

### 3.1 State

| Ledger field | What it holds |
|---|---|
| `operator: Bytes<32>` | Commitment to the operator's mint key: `persistentHash(domain, operatorSecret)`. Set in the constructor. |
| `minted: Set<Bytes<32>>` | Keyed hashes of the Cardano locks already minted for: `persistentHash(opSalt, lockTxId ‖ index)`. Refuses a second mint for the same lock, without saying publicly which lock it was. |
| `burns: Map<Bytes<32>, Burn>` | Burn id → `{ amount, dest }`, waiting for a payout. `dest` is the Cardano address encrypted to the operator, padded to a fixed 128 bytes. |
| `paid: Set<Bytes<32>>` | Burn ids already paid (set by `markPaid`, see 3.2). |
| `totalMinted: Uint<128>` | wUSDM minted minus burned. |
| `mints: Counter` | Mixed into each mint nonce, as wnight's `deposits` is. |
| `size1`, `size2`, `size3` | The allowed amounts (section 7), sealed at deployment. |
| `cardanoAsset: Bytes<32>` | A hash of the Cardano asset's policy id and name, sealed at deployment. No circuit checks it (Midnight cannot see Cardano); it tells the relay and the cold page which token the locks must carry. |

### 3.2 Circuits

- `mint(lockKey, amount, recipient, mintSeed)`. Only the operator can call it: the circuit takes `operatorSecret` as a
  **witness** and checks that its commitment equals `operator`. It also checks that `amount` is an allowed size and that
  `lockKey` (the keyed hash) is not in `minted`. Then it mints wUSDM with
  `mintShieldedToken(domain, amount, evolveNonce(mints, mintSeed), left(recipient))`, adds `lockKey` to `minted`, and
  updates the totals.
- `burn(coin, destCiphertext)`. Anyone holding wUSDM can call it. As in wnight's `redeem`: `receiveShielded(coin)`,
  then `sendImmediateShielded(coin, shieldedBurnAddress(), …)`. It records `burns[id] = { coin.value, destCiphertext }`
  with `id = coin.nonce`, which is fresh and random, and is also what refuses a replay.
- `markPaid(burnId)`. Operator only (witness check). It moves the burn from `burns` to `paid`. It deliberately does
  **not** record the payout's Cardano transaction: that would publish the burn-to-payout link for every observer. The
  payout's metadata carries the burn id only in encrypted form (2.2 step 3).

### 3.3 How the recipient finds the minted coin

A shielded coin is only spendable by a wallet that knows its description (color, value, nonce) and can find its
commitment in the chain's Merkle tree. wnight's deposit works today because the depositor builds the transaction
themselves. Here the operator builds it, so:

- the **nonce** is `evolveNonce(mints, mintSeed)`. The user chose `mintSeed`, and `mints` is public, so the user's cold
  page can recompute it;
- **color and value** are known (the contract, the amount);
- the **commitment** is found the way the cold page already finds coins: the mint transaction goes into
  `cold-shielded-txs.txt`, and `hot-zswap-feed` carries it.

**O1, answered (B0):** the note is added by the transaction's builder, not the contract, and the recipient's wallet
finds the coin by itself when the note is encrypted to its encryption key. Midnight.js does that when given the key
(`additionalCoinEncPublicKeyMappings`) and refuses to build otherwise. So the lock carries the recipient's full shielded
address. The `mintSeed` recompute below stays only as an optional cross-check.

The question as first asked: on chain, a shielded coin is only a commitment (a hash), and a wallet cannot tell from it that
the coin is its own. In a wallet-to-wallet payment the sender also attaches an **encrypted note** (the coin's value and
nonce) that only the recipient can read; the recipient's wallet decrypts notes while it syncs, and so finds its coins
by itself. Does a contract's `mintShieldedToken` to someone else's key attach such a note too? If it does, the
recipient's wallet finds the minted coin on its own, and the recompute above is only a cross-check. If it does not, the
recompute is how the recipient finds the coin. A spike on the local chain settles it (phase B0).

## 4. Cardano side

- **Lock address:** a native script, `all[ hotKeyHash, coldKeyHash ]`, which gives a testnet (`addr_test1…`) script
  address on Cardano Preprod. It needs no Plutus.
- **Library:** one that builds and signs Cardano transactions **offline**, in Node on the hot machine and in the
  browser on the cold page (Tails, no network). Candidates: Lucid Evolution, or Mesh with CML (Cardano Multiplatform
  Lib, WASM). Settled in a spike (O3) by size, offline use, and whether it runs in Tor Browser.
- **Hot builds, cold signs:** the hot machine needs the UTxOs and protocol parameters to build a transaction. The cold
  machine signs only the body hash and returns a **witness**. It checks first that the body's outputs are what the user
  or operator asked for: the cold page decodes the transaction and shows it, as for `tx.hex` today.
- **Chain access (hot):** Cardano Preprod through **Demeter** (Kupo for UTxOs and Ogmios for submission and protocol
  parameters, or Demeter's Blockfrost-compatible port). Blockfrost's Cardano Preprod closes on 2026-12-30. The Demeter
  key stays on the hot machine, like the Blockfrost Midnight key today.
- **Metadata:** Cardano metadata strings are at most 64 bytes, so a ciphertext is stored as an array of chunks. Label:
  one fixed number for the bridge.
- **Encryption to the operator:** X25519 plus an authenticated cipher (for example a sealed box), with the operator's
  public key in the bridge config.

## 5. Keys

| Key | Where | Used for | If stolen |
|---|---|---|---|
| Sponsor (Midnight) | hot, as today | DUST fees, submitting | Only its tNIGHT and DUST, as today |
| Operator Cardano share **H** | hot | second signature on payouts; its own address is the fee wallet and signs the registration | Nothing on its own (2-of-2); its fee wallet's tADA |
| Operator Cardano share **C** | cold | first signature on payouts | Nothing on its own |
| Operator mint secret | cold | proves `mint`, `markPaid` | Unbacked wUSDM could be minted. Never on the hot machine. |
| `opSalt` | cold, derived from the operator secret | keyed hashes in `minted` | Would reveal which lock was which mint |
| Operator encryption key | cold | reads destinations | Would reveal destinations (privacy, not funds) |
| User Cardano key | cold | signs locks | The user's tUSDM on Cardano |
| User Midnight keys | cold, as today | receives, spends, burns | The user's wUSDM |
| Demeter API key | hot | Cardano Preprod access | Quota only |

All operator secrets come from one operator recovery phrase on the cold machine, by separate derivation paths. The hot
share **H** is derived from a different phrase, kept on the hot machine.

**Several bridges (one per token) from the same two phrases** (added 2026-12-08, not yet run on a network). Bridge N's
shares are the CIP-1852 keys of account N' (`m/1852'/1815'/N'/0/0`) and its other operator secrets add ", bridge N" to
their HKDF labels; bridge 0 keeps the original labels and account 0', so the bridge deployed on 2026-12-05 is bridge 0. N
is not secret. Each bridge records itself once on Cardano (label 8547, a transaction from its fee wallet to itself: token,
sizes, Midnight contract, token color), so `hot:bridge-discover` can rebuild every bridge's files from the two phrases
alone by walking N = 0, 1, 2, ... until several numbers in a row are unused (README section 16).

## 6. Relay

A hot script, run when wanted (not a daemon). On each run it:

1. reads the lock address's UTxOs from Demeter and the contract state from the Midnight Preview indexer, from the last
   saved cursor;
2. lists locks older than k blocks that are not yet minted, and burns that are not yet paid;
3. writes `bridge-pending.json` for the cold machine (public data only), and any unsigned payout drafts;
4. after a cold round trip, submits the mint `tx.hex` files (through the sponsor) and the payouts (adding the H witness).

Nothing is done twice:

- a mint is refused if its lock's keyed hash is already in `minted`;
- a payout is refused if its burn id is in `paid`, or if a Cardano transaction from the lock address already carries
  that burn id (the relay decrypts the payouts' metadata to check). The burn moves to `paid` only after its payout is
  on Cardano, so a crash between the two is caught by the second check.

A crash or a second run in the middle is safe. Offline for days is fine. Requests wait on chain, and transactions are
built fresh, so no expiry runs out while the relay is away.

The hot page gets a bridge section: run the relay, show pending items, and show QR codes or files for the cold machine.

## 7. Privacy

What an outside observer can link, and what this design does about it:

| Link | Mitigation |
|---|---|
| The record kept against replays | Keyed hash with `opSalt`, which outsiders cannot match to a Cardano transaction |
| Amounts (lock of X, mint of X; totals change by X) | **Fixed sizes** only: 1, 10 and 100 tUSDM (1,000,000, 10,000,000 and 100,000,000 units, if tUSDM has 6 decimals), chosen 2026-12-05; larger amounts as several transfers |
| Destination in the lock's metadata | Encrypted to the operator; a **fresh** shielded address for each transfer |
| Timing (a mint shortly after a lock) | The relay runs occasionally and handles everything pending in one go, in mixed order |
| Payout to a Cardano address | The destination is encrypted in the burn; the payout itself is public on Cardano (unavoidable) |

Limits:

- **The operator sees everything.** It decrypts every destination and knows each lock-to-mint link. It is trusted for
  privacy as well as funds.
- **One user hides nothing.** With one user on a test network there is one possible match for every transfer. Privacy
  needs many transfers of the same size.
- **The shielded part is the gain.** Between mint and burn, holdings and transfers are shielded, as with wNIGHT.

**One asset, one size (the owner's direction, 2026-12-14; the size itself not chosen yet).** The full-cycle bridge
carries a single token at a single size S. Until S is chosen the bridge keeps 1, 10 and 100. With one size every
unit is like every other, so the bridge is a pool of identical units: a lock puts one in from a public Cardano
address A, a payout takes one out to a public address B.

- **What is left to link is A with B,** by totals and timing. Amount is gone as a fingerprint, and so is transaction
  size (every mint, burn and payout has the same shape). Which lock coin a payout spends reveals nothing either:
  any unit pays any burn.
- **Totals stay public.** Everyone sees "A locked N units" and, with one payout address, "B received N units".
  Shielding cuts the path, not the sums: with one A and one B, the totals match unless the pool holds others' units
  and the exit is long and irregular, or the exit total differs (some units kept and spent shielded).
- **Where units wait, and who controls it:** pending mint (operator, about 10 Cardano confirmations; helps little, a
  mint reveals nothing the lock did not); **outstanding, shielded (the holder: the main lever**, the gap between A
  and B that lets other locks be the source); pending payout (operator; some blur after the burn, whose time is
  public). The operator's rounds run on its own schedule in random order (G7 `settle` in `OPTICAL-DESIGN.md`).
- **One unit per action, time varied, amount never.** Several units: lock as convenient (A and its total are public
  anyway), hold, then burn one unit at a time at irregular times (G8 tranches). Bursts are the fingerprint that is
  left. Extra shielded transfers between one's own addresses add nothing: a burn does not show which coin it spends.
- **Payout addresses:** all addresses of one Cardano account share its stake key and are linked at a glance; separate
  accounts (own stake keys) are separate. Not pursued for now (the owner, 2026-12-14).
- **Cost per size:** each unit is its own mint (about 4 min of proving), burn (10–14 min), payout and mark (about
  1 min). 1000 tokens are 100 burns at S = 10 (about 20 h on Tails), 10 at S = 100, 1 at S = 1000; a size few others
  use hides nothing. A size where a typical amount is a handful of units is the balance.
- **Changes when S is chosen:** the cold and hot checks accept only S; `cardano-sign --expect-lock` requires exactly
  the minimum ADA beside the unit (today up to 5 ADA, which would tell locks apart); `settle` checks the books
  first: lock coins held = units outstanding + pending mints + pending payouts.
- **Limit unchanged:** none of this hides anything with one user on a test network; it is for a bridge with others.

## 8. What crosses between the machines

| File | Direction | Content |
|---|---|---|
| `cardano-unsigned.cbor` | hot → cold | Unsigned Cardano transaction (lock or payout), with the UTxOs it spends |
| `cardano-witness.cbor` | cold → hot | The cold signature |
| `bridge-pending.json` | hot → cold | Pending locks and burns (public data) |
| `cardano-lock.snapshot.json` | hot → cold | The lock address's UTxOs, for the cold page to check against |
| `tx.hex` | cold → hot | A proved `mint`, `burn` or `markPaid` |
| feeds | hot → cold | The existing zswap and contract feeds, extended to the bridge contract |

All of these travel as MQR1 frames, files or paste, like everything today. The cold page decodes and shows each one
before signing anything.

## 9. Open questions (spikes before building)

O1, O2 and O3 were answered by spike B0 on 2026-12-05 (all yes; details in `spike/bridge-b0/README.md`):

- O1: yes, with the note encrypted to the recipient's key by the builder.
- O2: yes, the witness check compiles, and a real offline proof took 213.5 s.
- O3: yes, with CSL inlined in an offline page, in headless Chromium and in Tor Browser on Tails.

The questions as first written:

- **O1: Does the recipient's wallet find a minted coin by itself?** Does a contract's shielded mint to someone else's
  key attach an encrypted note that the recipient's wallet decrypts while syncing, as a wallet-to-wallet payment does,
  or only the commitment? With a note, the wallet finds the coin by itself. Without one, the `mintSeed` recompute (3.3)
  is how the recipient finds it. Local chain spike.
- **O2: How does `mint` check that the caller is the operator?** A Midnight contract cannot ask who sent a transaction
  or check a signature, as a Cardano script can. The usual way: the contract stores a hash of the operator's secret at
  deployment. `mint` takes the secret as a **private input** (a witness), supplied by the machine that makes the proof,
  here the cold machine. It hashes the secret and compares the result with the stored hash. The secret never appears on
  chain. To check: that this is the right way with Compact 0.36 on ledger 9, and that the cold page's prover can supply
  a private input (wnight's circuits have none, so the page has never had to).
- **O3: Can the cold page sign Cardano transactions offline?** `cardano-cli` cannot run inside a page (it is a native
  program, not JavaScript), so the question is whether a JavaScript/WASM Cardano library can, inside the cold page and
  offline in Tor Browser on Tails: decode the unsigned transaction and show its inputs, outputs and metadata; derive the
  Cardano key from the recovery phrase; and sign. Also how much it adds to the page, and whether its WASM runs there.
  Fallback: `cardano-cli` as a separate tool on Tails, like `qr_scan.py`. That means a binary to carry over and check by
  hash, and signing outside the page; it can sign, but showing what the transaction does would need separate work.
- **O4:** tUSDM on Cardano Preprod: its policy id and asset name, from the faucet's output, and its decimals. Partly
  answered (B2, 2026-12-05): policy `e675b46e…`, asset name `0014df10` + "tUSDM" (a CIP-68 fungible token, label 333);
  the faucet paid 1,000,000,000 units per claim. Decimals still to confirm (6, like USDM, would make that 1,000 tUSDM).
- **O5:** Cost on Midnight Preview: deploying and calling the contract (DUST), and proving time for `mint` and `burn` on
  the cold machine, compared with wrap's measured times.
- **O6:** Metadata: confirm the chunking and size limits for the ciphertext.

## 10. Phases

| Phase | Content | Network |
|---|---|---|
| B0 | Spikes O1, O2, O3 | local chain (`undeployed`), Node |
| B1 ✓ | `bridge.compact` with simulator tests: mint (operator only, sizes, no repeat), burn, markPaid, totals. Done 2026-12-05: 12 tests; proving keys the size of wnight's (mint ≈ deposit 22.5 MB, burn ≈ redeem 45 MB, markPaid 11 MB) | local |
| B2 ✓ | Cardano library in hot and cold: build, cold-sign and submit a plain Cardano Preprod transfer of tADA with a cold key. Done 2026-12-05: `cardano-build`, `cardano-sign` (under `unshare -rn`), `cardano-submit`; 5 tADA sent, fee 0.168757 ADA, transaction `df8c6f18…a71f2d` in block 5494046. Signed with the scripts; signing on the cold page comes with B3 | Cardano Preprod |
| B3 ✓ | Lock and mint end to end. The user's tUSDM from the faucet, to a cold Cardano address. Steps: **(a) ✓** operator keys from one cold phrase, the 2-of-2 lock address (hot share from a second phrase), keyed lock hashes, sealing to the operator (`packages/core/src/bridgeops.ts`, 5 tests); **(b) ✓** `cold:bridge-operator` (writes `bridge-operator.json`, public) and `hot:bridge-config` (the 2-of-2 lock address `addr_test1wpp6egxzv0fjguc2eycaefucxcncxv7l3zzpx39p4cte9askd4wkn`, token tUSDM `e675b46e…0014df10745553444d`, sizes 1/10/100 tUSDM); **(c) ✓** `bridge.compact` deployed on Midnight Preview on 2026-12-05 at `f6f44df6feb21adcf3201747a1b780e7a8034cd2d3b67bc9e0eb0d11ade4fa7d` (bridged token color `af393781…a0f0d6`) by `wnight-cli bridge-deploy`, which checked the operator commitment on chain; **(d) ✓** the lock (`hot:bridge-lock`): 1 tUSDM to the lock address with the destination sealed as metadata, built hot, signed by `cold:cardano-sign`, submitted 2026-12-05 as `d43959fbd1500797bedc3e1936c6b8c9e8d76f8d14b9d6596ea5bb7268422e40` (block 5494289). The seal uses only the operator's public key, so the cold signer cannot read it: a hot machine could swap the destination unseen at lock time; the operator shows the decrypted destination at mint time, which is where it is checked; **(e) ✓** the relay's scan (`hot:bridge-scan`): the lock address's history through Demeter, every lock at least 10 blocks deep (one allowed size, the bridged token only, valid label-8545 metadata), others listed as rejected → `bridge-pending.json`. The hot side cannot tell which locks are minted (keyed hashes): the cold side skips those; (f) the operator's mint (`cold:bridge-mint`): picks the first lock not minted (keyed hash not in `minted`), checks the phrase against the contract's operator, opens and shows the destination, and after a typed MINT proves `mint` with the operator's secret as the witness and the coin's note encrypted to the destination; the sponsor submits it. Proved offline first against a local state (3 min 28 s), then live on 2026-12-05: proved in 3 min 47 s, submitted by the sponsor (0.774 DUST) as `0046f54715c0b23c9edd554185150d56a888a80d8fffbc5fe93cc9ada5ab9d8a4f`; the contract shows 1 mint, 1,000,000 units out; **(g) ✓** the cold wallet's `cold-shielded-transfer` found the coin (1,000,000 units of `af393781…a0f0d6`, 1 coin) in a Preview zswap feed holding the mint. **B3 passed 2026-12-05.** Lessons: keep the bridge's files in their own working folder (Preprod and Preview files in one folder trip the network cross-checks; `COLD_PUBLIC_FILE` stepped aside this time); reach a LAN proof server through an SSH tunnel, as a fee proof carries the sponsor's DUST key | Cardano Preprod → Midnight Preview |
| B4 ✓ | Burn and payout end to end, with the 2-of-2. **Passed 2026-12-05**: burn `00177b67a1f24a80dce5701e167fafff5548a3182c28243bb534034c49df9adf9d` (proved cold in 14 min 24 s, sponsor fee 1.19 DUST); fee wallet funded with 20 tADA (`0ea106fd…`); payout `af05910c37f46194a78374810e03f92e09c811e3f7f1095eafc0b5fecd13339a` (1 tUSDM and 1.18 ADA to the burner's Cardano address, fee 0.193 ADA from the fee wallet, both shares signed, block 5494519); markPaid `00cdbcc9456bab8dadca9c09e8870d9878dee7119c9209339132e74c1febe4c19b` (proved in 58 s, 0.42 DUST). The contract ends at 1 mint, 0 units out, 0 burns waiting, 1 paid. markPaid needs the k = 13 parameters, which fetch-prover-keys now also fetches. Steps: (a) the burn (`cold:bridge-burn <size> <Cardano address>`: the cold wallet's bridged coin given back, the Cardano address sealed to the operator; built and proved cold, as cold-redeem; the sponsor submits); (b) the payout's fee wallet: the hot share's own key address, holding some tADA, pays Cardano fees and tops up the minimum ADA (one hot signature covers its input and the script's hot half); (c) the payout, built cold in one round trip: the hot side gathers the lock address's coins, the fee wallet's coins, parameters, the tip and earlier payouts' metadata; the operator picks a burn not paid, opens its destination, builds the Cardano transaction (tokens and minimum ADA to the destination, leftover tokens back to the lock address, the burn id sealed in label 8546), signs with the cold share; the hot side adds the hot share's signature and submits; (d) `markPaid`, proved cold once the payout is on Cardano. A payout on Cardano not yet marked paid is caught by the sealed burn ids in earlier payouts | Midnight Preview → Cardano Preprod |
| B5 | Relay and hot page section; QR flows; README test rows. Done 2026-12-05: `hot:bridge-relay` (one command for the hot side's files); the hot page's bridge mode (`hot_server.py --bridge`: relay, lock from three server-checked fields, QR codes for every file the cold machine needs, receiving the witness and the payout, the two Cardano submits after a typed SUBMIT; server tests and `test:hotpage-bridge`); README section 16 and T61–T63. Still to do: the cold steps on Tails from a bundle with `bridge/`; bridge flows on the cold page | both |
| B6 (later) | Refund path (2.3): designed in `REFUND-DESIGN.md`, deferred (2026-12-08); more than one token: bridge numbers, one bridge per token, done 2026-12-08 (README T64); deciding whether to go beyond test networks at all | — |

Each phase ends with tests passing and a short entry in the README test log, as for phases 1–6. Mainnet is **not** a
goal of this plan.

## 11. Not in scope

- Trustless verification of either chain.
- Mainnet, and real funds.
- Bridging NIGHT itself (the official bridge exists for that).
- Running several operators. A federation is the natural next step after a single operator, but not here.
