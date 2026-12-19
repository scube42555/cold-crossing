// The bridge's payout on Cardano (preprod or mainnet, as the lock address is) (BRIDGE-DESIGN.md phase B4, step c): paying a burn out of the 2-of-2 lock
// address. Pure functions, no I/O; the CSL module is passed in (cardano.ts).
//
// Who does what. The hot side gathers public data (payout-input: the lock address's and the fee wallet's coins, the
// parameters, the tip, earlier payouts' metadata). The cold operator, who alone can open the burn's sealed destination,
// builds the transaction with buildPayout and signs it with the cold share. The hot side adds the hot share's signature
// (which also covers the fee wallet's input: the fee wallet is the hot share's own address) and submits it.
//
// The transaction: the lock address's coins holding the bridged token (largest first, enough for the amount), and the
// fee wallet's ADA coins; out: the amount of the token with its minimum ADA to the destination, any leftover token
// (with its minimum ADA) back to the lock address, ADA change to the fee wallet. Label 8546 carries the burn's id sealed
// to the operator, so a payout on chain is recognised by the operator only, and a burn is never paid twice.
import type * as CSLNode from '@emurgo/cardano-serialization-lib-nodejs';
import { SEALED_LENGTH } from './bridgeops.js';
import { bridgedIn, isAda, onlyBridged, unitsText } from './bridgeunit.js';
import { type CSL, type CardanoNetwork, type CardanoParams, type CardanoUtxo, CARDANO_NETWORKS, addressFromText, addressText, amountText, timeOf } from './cardano.js';

/** The network an address is on (its network id): how a payout knows its prefix and slot clock from the lock address. */
export const networkOfAddress = (csl: CSL, address: string): CardanoNetwork =>
  addressFromText(csl, address).network_id() === CARDANO_NETWORKS.mainnet.id ? 'mainnet' : 'preprod';

export const PAYOUT_METADATA_LABEL = 8546;

/** A payout's metadata: { v: 1, b: the burn id sealed to the operator, as four hex strings }. */
export const payoutMetadata = (sealedBurnId: Uint8Array): { v: number; b: string[] } => {
  if (sealedBurnId.length !== SEALED_LENGTH) throw new Error('A payout carries exactly one sealed burn id (128 bytes).');
  const h = Buffer.from(sealedBurnId).toString('hex');
  return { v: 1, b: [0, 64, 128, 192].map((i) => h.slice(i, i + 64)) };
};

export const sealedFromPayoutMetadata = (json: unknown): Uint8Array => {
  const m = json as { v?: unknown; b?: unknown };
  if (m?.v !== 1 || !Array.isArray(m.b) || !m.b.every((x) => typeof x === 'string')) throw new Error('Not a bridge payout (label 8546, version 1).');
  const h = (m.b as string[]).join('');
  if (!/^[0-9a-f]{256}$/.test(h)) throw new Error('A bridge payout whose sealed burn id is not 128 bytes of hex.');
  return Uint8Array.from(Buffer.from(h, 'hex'));
};

/** bridge-payout-input.json: hot → cold, public. */
export type PayoutInput = {
  kind: 'bridge-payout-input';
  version: 1;
  contractAddress: string;
  lockAddress: string;
  lockScriptHex: string;
  asset: string;
  feeAddress: string;
  params: CardanoParams;
  tipSlot: number;
  lockUtxos: CardanoUtxo[];
  feeUtxos: CardanoUtxo[];
  /** Earlier payouts from the lock address: their transaction and sealed burn id (label 8546). */
  payouts: { txHash: string; sealedHex: string }[];
  /**
   * G8: the payouts held for later that the hot side keeps (its tranche files), not on Cardano yet and not expired by
   * its tip. The cold side believes none of it: it keeps only those carrying its own cold share's signature and reads
   * everything else from the transaction (heldFromReport). Lets a cold side that lost bridge-held.json rebuild it.
   */
  held?: { txHex: string; coldWitnessHex: string }[];
};

/** bridge-payout.json: cold → hot. The transaction (body, metadata, the lock script; no signatures) and the cold share's signature. */
export type PayoutSigned = {
  kind: 'bridge-payout';
  version: 1;
  burnIdHex: string;
  destination: string;
  amount: string;
  txHex: string;
  bodyHashHex: string;
  coldWitnessHex: string;
};

const valueOf = (csl: CSL, amount: { unit: string; quantity: string }[]): CSLNode.Value => {
  const v = csl.Value.new(csl.BigNum.from_str(amount.find((a) => a.unit === 'lovelace')?.quantity ?? '0'));
  const others = amount.filter((a) => a.unit !== 'lovelace');
  if (others.length) {
    const ma = csl.MultiAsset.new();
    for (const a of others) {
      const p = csl.ScriptHash.from_hex(a.unit.slice(0, 56));
      const assets = ma.get(p) ?? csl.Assets.new();
      assets.insert(csl.AssetName.new(Buffer.from(a.unit.slice(56), 'hex')), csl.BigNum.from_str(a.quantity));
      ma.insert(p, assets);
    }
    v.set_multiasset(ma);
  }
  return v;
};
const tokenOf = (u: CardanoUtxo, asset: string): bigint => bridgedIn(u.amount, asset);

/** The bridged unit an output of a built transaction holds (the token's quantity, or its lovelace for an ADA bridge). */
export const bridgedInOutput = (csl: CSL, o: CSLNode.TransactionOutput, asset: string): bigint => {
  if (isAda(asset)) return BigInt(o.amount().coin().to_str());
  const q = o.amount().multiasset()?.get_asset(csl.ScriptHash.from_hex(asset.slice(0, 56)), csl.AssetName.new(Buffer.from(asset.slice(56), 'hex')));
  return q ? BigInt(q.to_str()) : 0n;
};

/** An output's value as a map for amountText: lovelace, and the token if the bridge has one. */
export const outputTotals = (csl: CSL, o: CSLNode.TransactionOutput, asset: string): Map<string, bigint> => {
  const m = new Map<string, bigint>([['lovelace', BigInt(o.amount().coin().to_str())]]);
  if (!isAda(asset)) {
    const q = bridgedInOutput(csl, o, asset);
    if (q !== 0n) m.set(asset, q);
  }
  return m;
};

/** The payout for `amount` of the token to `destination`, as described in the header. Unsigned; the lock script is in the witness set. */
export const buildPayout = (
  csl: CSL,
  input: PayoutInput,
  opts: {
    amount: bigint;
    destination: string;
    sealedBurnId: Uint8Array;
    ttlSlot: number;
    /** A pre-signed payout (G8): the chain refuses it before this slot. Without it, valid from now. */
    validFromSlot?: number;
    /**
     * Coins ("txHash#index") that other payouts signed with this one already spend: left out here. Given (even empty),
     * the payout takes one fee coin, not up to ten, so that several payouts held for later spend different coins.
     */
    reserved?: Set<string>;
  },
): { txHex: string; bodyHashHex: string; lines: string[]; spent: string[] } => {
  const p = input.params;
  const config = csl.TransactionBuilderConfigBuilder.new()
    .fee_algo(csl.LinearFee.new(csl.BigNum.from_str(String(p.min_fee_a)), csl.BigNum.from_str(String(p.min_fee_b))))
    .pool_deposit(csl.BigNum.from_str(p.pool_deposit))
    .key_deposit(csl.BigNum.from_str(p.key_deposit))
    .max_value_size(Number(p.max_val_size))
    .max_tx_size(p.max_tx_size)
    .coins_per_utxo_byte(csl.BigNum.from_str(p.coins_per_utxo_size))
    .ref_script_coins_per_byte(csl.UnitInterval.new(csl.BigNum.from_str(String(Math.round(Number(p.min_fee_ref_script_cost_per_byte ?? 15)))), csl.BigNum.from_str('1')))
    .build();
  const builder = csl.TransactionBuilder.new(config);
  const script = csl.NativeScript.from_hex(input.lockScriptHex);
  const lockAddr = csl.Address.from_bech32(input.lockAddress);
  const net = networkOfAddress(csl, input.lockAddress);
  for (const [what, a] of [['fee wallet', input.feeAddress], ['destination', opts.destination]] as const) {
    if (networkOfAddress(csl, a) !== net) throw new Error(`The ${what} ${a.slice(0, 20)}… is not on ${CARDANO_NETWORKS[net].label}, as the lock address is.`);
  }
  if (lockAddr.payment_cred()?.to_scripthash()?.to_hex() !== script.hash().to_hex()) throw new Error('The lock script does not match the lock address.');
  const feeAddr = csl.Address.from_bech32(input.feeAddress);
  const feeKey = feeAddr.payment_cred()?.to_keyhash();
  if (!feeKey) throw new Error('The fee wallet is not a key address.');
  const dest = addressFromText(csl, opts.destination); // a Byron-era destination too (Base58)
  if (opts.validFromSlot !== undefined && !(Number.isInteger(opts.validFromSlot) && opts.validFromSlot >= 0 && opts.validFromSlot < opts.ttlSlot)) {
    throw new Error('A payout window must open before it closes.');
  }
  const free = (u: CardanoUtxo) => !opts.reserved?.has(`${u.txHash}#${u.index}`);

  // Lock coins: only those holding just the bridged unit (and ADA beside a token), largest first, enough for the amount.
  // An ADA bridge takes a coin of exactly the amount if there is one: then nothing goes back to the lock, and no
  // leftover can fall below a coin's minimum ADA. (A token bridge keeps the order it was verified with.)
  const ada = isAda(input.asset);
  const lockCoins = input.lockUtxos
    .filter((u) => free(u) && u.address === input.lockAddress && onlyBridged(u.amount, input.asset) && tokenOf(u, input.asset) > 0n)
    .sort((a, b) => (tokenOf(b, input.asset) > tokenOf(a, input.asset) ? 1 : -1));
  const exact = ada ? lockCoins.find((u) => tokenOf(u, input.asset) === opts.amount) : undefined;
  const chosen: CardanoUtxo[] = [];
  let have = 0n;
  for (const u of exact ? [exact] : lockCoins) {
    if (have >= opts.amount) break;
    chosen.push(u);
    have += tokenOf(u, input.asset);
  }
  if (have < opts.amount) {
    const held = ada ? unitsText(have, input.asset) : `${have} of the token`;
    const wanted = ada ? unitsText(opts.amount, input.asset) : `${opts.amount}`;
    throw new Error(`The lock address holds ${held}${opts.reserved?.size ? ' not spent by the other payouts signed here' : ''}, less than the ${wanted} to pay.`);
  }
  const inputs = csl.TxInputsBuilder.new();
  for (const u of chosen) {
    inputs.add_native_script_input(csl.NativeScriptSource.new(script), csl.TransactionInput.new(csl.TransactionHash.from_hex(u.txHash), u.index), valueOf(csl, u.amount));
  }
  // Fee wallet coins: plain ADA only. A payout held for later takes one (the largest left), so the others keep theirs.
  const feeCoins = input.feeUtxos
    .filter((u) => free(u) && u.address === input.feeAddress && u.amount.every((a) => a.unit === 'lovelace'))
    .sort((a, b) => (BigInt(b.amount[0]!.quantity) > BigInt(a.amount[0]!.quantity) ? 1 : -1));
  if (feeCoins.length === 0) {
    throw new Error(opts.reserved?.size
      ? `The fee wallet ${input.feeAddress} has no plain ADA coin left that the other payouts signed here do not spend: split it into more coins first (hot:bridge-fee-split).`
      : `The fee wallet ${input.feeAddress} holds no plain ADA coin: fund it first.`);
  }
  const feeUsed = feeCoins.slice(0, opts.reserved ? 1 : 10);
  for (const u of feeUsed) inputs.add_key_input(feeKey, csl.TransactionInput.new(csl.TransactionHash.from_hex(u.txHash), u.index), valueOf(csl, u.amount));
  builder.set_inputs(inputs);

  const dataCost = csl.DataCost.new_coins_per_byte(csl.BigNum.from_str(p.coins_per_utxo_size));
  const tokenOut = (address: CSLNode.Address, q: bigint) => {
    const v = valueOf(csl, [{ unit: 'lovelace', quantity: '0' }, { unit: input.asset, quantity: q.toString() }]);
    v.set_coin(csl.min_ada_for_output(csl.TransactionOutput.new(address, v), dataCost));
    return csl.TransactionOutput.new(address, v);
  };
  // An ADA bridge: the destination gets exactly the amount, the leftover goes back to the lock in ADA alone, and the lock
  // coins pay no fee and no minimum (the fee wallet does): what leaves the lock address is exactly what is paid.
  const adaOut = (address: CSLNode.Address, q: bigint) => {
    const o = csl.TransactionOutput.new(address, csl.Value.new(csl.BigNum.from_str(q.toString())));
    if (q < BigInt(csl.min_ada_for_output(o, dataCost).to_str())) {
      throw new Error(`${unitsText(q, input.asset)} is below a coin's minimum ADA: this payout cannot be built from these lock coins.`);
    }
    return o;
  };
  const out = ada ? adaOut : tokenOut;
  const toDest = out(dest, opts.amount);
  builder.add_output(toDest);
  const leftover = have - opts.amount;
  if (leftover > 0n) builder.add_output(out(lockAddr, leftover));
  const md = csl.GeneralTransactionMetadata.new();
  const list = csl.MetadataList.new();
  for (const s of payoutMetadata(opts.sealedBurnId).b) list.add(csl.TransactionMetadatum.new_text(s));
  const map = csl.MetadataMap.new();
  map.insert(csl.TransactionMetadatum.new_text('v'), csl.TransactionMetadatum.new_int(csl.Int.new_i32(1)));
  map.insert(csl.TransactionMetadatum.new_text('b'), csl.TransactionMetadatum.new_list(list));
  md.insert(csl.BigNum.from_str(String(PAYOUT_METADATA_LABEL)), csl.TransactionMetadatum.new_map(map));
  const aux = csl.AuxiliaryData.new();
  aux.set_metadata(md);
  builder.set_auxiliary_data(aux);
  builder.set_ttl_bignum(csl.BigNum.from_str(String(opts.ttlSlot)));
  if (opts.validFromSlot !== undefined) builder.set_validity_start_interval_bignum(csl.BigNum.from_str(String(opts.validFromSlot)));
  builder.add_change_if_needed(feeAddr);
  const body = builder.build();
  const ws = csl.TransactionWitnessSet.new();
  const scripts = csl.NativeScripts.new();
  scripts.add(script);
  ws.set_native_scripts(scripts);
  const tx = csl.Transaction.new(body, ws, aux);
  const bodyHashHex = csl.FixedTransaction.from_hex(tx.to_hex()).transaction_hash().to_hex();

  const outs = body.outputs();
  const lines = [`From lock: ${chosen.length} coin(s) at ${input.lockAddress}, ${ada ? unitsText(have, input.asset) : `${have} of the token`}`];
  for (let i = 0; i < outs.len(); i++) {
    const o = outs.get(i);
    const a = addressText(csl, o.address(), CARDANO_NETWORKS[net].prefix);
    const m = outputTotals(csl, o, input.asset);
    const role = a === opts.destination ? 'Pay to:  ' : a === input.lockAddress ? 'Back to lock:' : a === input.feeAddress ? 'Fee change:' : 'OTHER:   ';
    lines.push(`${role} ${a}  ${amountText(m)}`);
  }
  lines.push(`Fee:       ${(Number(body.fee().to_str()) / 1e6).toFixed(6)} ADA, from the fee wallet ${input.feeAddress}`);
  const at = (slot: number) => `slot ${slot}, ${timeOf(net, slot).toISOString().replace('.000Z', 'Z')}`;
  if (opts.validFromSlot !== undefined) lines.push(`Opens:     ${at(opts.validFromSlot)} (the chain refuses it before then)`);
  lines.push(`Expires:   ${at(opts.ttlSlot)}`);
  return { txHex: tx.to_hex(), bodyHashHex, lines, spent: [...chosen, ...feeUsed].map((u) => `${u.txHash}#${u.index}`) };
};

/** One share's signature on the payout's body. */
export const signPayout = (csl: CSL, txHex: string, key: CSLNode.PrivateKey): string =>
  csl.make_vkey_witness(csl.FixedTransaction.from_hex(txHex).transaction_hash(), key).to_hex();

/**
 * The payout with every signature on: each must verify against the body, and together they must cover the lock script's
 * signers (hot and cold shares) and every key input (the fee wallet: the hot share). The body's bytes are kept exactly.
 */
export const assemblePayout = (csl: CSL, txHex: string, witnessHexes: string[]): { signedHex: string; txHashHex: string } => {
  const fixed = csl.FixedTransaction.from_hex(txHex);
  const tx = csl.Transaction.from_hex(txHex);
  const hash = fixed.transaction_hash();
  const signedBy = new Set<string>();
  const vkeys = csl.Vkeywitnesses.new();
  for (const h of witnessHexes) {
    const w = csl.Vkeywitness.from_hex(h);
    if (!w.vkey().public_key().verify(hash.to_bytes(), w.signature())) throw new Error('A payout signature does not verify against this transaction.');
    const k = w.vkey().public_key().hash().to_hex();
    if (!signedBy.has(k)) vkeys.add(w);
    signedBy.add(k);
  }
  const scripts = tx.witness_set().native_scripts();
  const need = new Set<string>();
  for (let i = 0; i < (scripts?.len() ?? 0); i++) {
    const s = scripts!.get(i).get_required_signers();
    for (let j = 0; j < s.len(); j++) need.add(s.get(j).to_hex());
  }
  const missing = [...need].filter((k) => !signedBy.has(k));
  if (missing.length) throw new Error(`The payout lacks the signature of ${missing.map((k) => k.slice(0, 12) + '…').join(', ')}: both shares must sign.`);
  fixed.add_vkey_witness(vkeys.get(0));
  for (let i = 1; i < vkeys.len(); i++) fixed.add_vkey_witness(vkeys.get(i));
  return { signedHex: Buffer.from(fixed.to_bytes()).toString('hex'), txHashHex: hash.to_hex() };
};

/** A payout's validity window, read from its transaction (not from what a file says about it). */
export const payoutWindow = (csl: CSL, txHex: string): { fromSlot?: number; ttlSlot?: number } => {
  const body = csl.Transaction.from_hex(txHex).body();
  const from = body.validity_start_interval_bignum();
  const ttl = body.ttl_bignum();
  return { fromSlot: from ? Number(from.to_str()) : undefined, ttlSlot: ttl ? Number(ttl.to_str()) : undefined };
};

/**
 * Split the fee wallet into `count` coins of `each` lovelace (and the change), so that payouts held for later (G8) each
 * have a fee coin of their own. Spends every plain ADA coin of the fee wallet and pays only back to it; the hot share
 * signs it alone (the fee wallet is its address). Unsigned.
 */
export const buildFeeSplit = (
  csl: CSL,
  opts: { params: CardanoParams; feeAddress: string; feeUtxos: CardanoUtxo[]; count: number; each: bigint; ttlSlot: number },
): { txHex: string; bodyHashHex: string; spent: bigint; fee: bigint } => {
  if (!(Number.isInteger(opts.count) && opts.count >= 1 && opts.count <= 20)) throw new Error('The fee wallet is split into 1 to 20 coins.');
  if (opts.each < 2_000_000n) throw new Error('Each fee coin holds at least 2 ADA (a payout takes its fee and part of the minimum ADA from it).');
  const p = opts.params;
  const builder = csl.TransactionBuilder.new(
    csl.TransactionBuilderConfigBuilder.new()
      .fee_algo(csl.LinearFee.new(csl.BigNum.from_str(String(p.min_fee_a)), csl.BigNum.from_str(String(p.min_fee_b))))
      .pool_deposit(csl.BigNum.from_str(p.pool_deposit))
      .key_deposit(csl.BigNum.from_str(p.key_deposit))
      .max_value_size(Number(p.max_val_size))
      .max_tx_size(p.max_tx_size)
      .coins_per_utxo_byte(csl.BigNum.from_str(p.coins_per_utxo_size))
      .ref_script_coins_per_byte(csl.UnitInterval.new(csl.BigNum.from_str(String(Math.round(Number(p.min_fee_ref_script_cost_per_byte ?? 15)))), csl.BigNum.from_str('1')))
      .build(),
  );
  const addr = csl.Address.from_bech32(opts.feeAddress);
  const key = addr.payment_cred()?.to_keyhash();
  if (!key) throw new Error('The fee wallet is not a key address.');
  const coins = opts.feeUtxos.filter((u) => u.address === opts.feeAddress && u.amount.every((a) => a.unit === 'lovelace'));
  const spent = coins.reduce((t, u) => t + BigInt(u.amount[0]!.quantity), 0n);
  if (spent < BigInt(opts.count) * opts.each + 1_000_000n) {
    throw new Error(`The fee wallet holds ${Number(spent) / 1e6} ADA in plain coins: not enough for ${opts.count} coin(s) of ${Number(opts.each) / 1e6} ADA and the fee. Fund it first.`);
  }
  const inputs = csl.TxInputsBuilder.new();
  for (const u of coins) inputs.add_key_input(key, csl.TransactionInput.new(csl.TransactionHash.from_hex(u.txHash), u.index), valueOf(csl, u.amount));
  builder.set_inputs(inputs);
  for (let i = 0; i < opts.count; i++) builder.add_output(csl.TransactionOutput.new(addr, csl.Value.new(csl.BigNum.from_str(opts.each.toString()))));
  builder.set_ttl_bignum(csl.BigNum.from_str(String(opts.ttlSlot)));
  builder.add_change_if_needed(addr);
  const body = builder.build();
  const tx = csl.Transaction.new(body, csl.TransactionWitnessSet.new());
  return { txHex: tx.to_hex(), bodyHashHex: csl.FixedTransaction.from_hex(tx.to_hex()).transaction_hash().to_hex(), spent, fee: BigInt(body.fee().to_str()) };
};

/**
 * The hot side's report of held payouts (PayoutInput.held), checked by the cold side: each must carry a valid signature
 * of this cold share over its own body, a window, and a sealed burn id that opens with this operator's key; the burn,
 * the amount (the token paid away from the lock), the window and the coins are read from the transaction, never from
 * the hot side. Anything else is left out and named in `refused`: a forged entry can only fail to count.
 */
export const heldFromReport = (
  csl: CSL,
  report: { txHex: string; coldWitnessHex: string }[],
  opts: { coldKeyHashHex: string; lockAddress: string; asset: string; openBurnId: (sealed: Uint8Array) => Uint8Array; feeAddress?: string },
): { held: { burn: string; txHash: string; amount: string; fromSlot: number; ttlSlot: number; spent: string[] }[]; refused: string[] } => {
  const held: { burn: string; txHash: string; amount: string; fromSlot: number; ttlSlot: number; spent: string[] }[] = [];
  const refused: string[] = [];
  for (const [i, r] of report.entries()) {
    try {
      const fixed = csl.FixedTransaction.from_hex(r.txHex);
      const hash = fixed.transaction_hash();
      const w = csl.Vkeywitness.from_hex(r.coldWitnessHex);
      if (w.vkey().public_key().hash().to_hex() !== opts.coldKeyHashHex || !w.vkey().public_key().verify(hash.to_bytes(), w.signature())) {
        throw new Error('not signed by this cold share');
      }
      const tx = csl.Transaction.from_hex(r.txHex);
      const body = tx.body();
      const from = body.validity_start_interval_bignum();
      const ttl = body.ttl_bignum();
      if (!from || !ttl) throw new Error('no window');
      const md = tx.auxiliary_data()?.metadata()?.get(csl.BigNum.from_str(String(PAYOUT_METADATA_LABEL)));
      if (!md) throw new Error('no sealed burn id');
      const burn = Buffer.from(opts.openBurnId(sealedFromPayoutMetadata(JSON.parse(csl.decode_metadatum_to_json_str(md, csl.MetadataJsonSchema.NoConversions))))).toString('hex');
      if (isAda(opts.asset) && !opts.feeAddress) throw new Error('an ADA bridge needs the fee wallet to tell the payout from the change');
      let amount = 0n;
      const outs = body.outputs();
      for (let j = 0; j < outs.len(); j++) {
        const o = outs.get(j);
        const to = addressText(csl, o.address(), CARDANO_NETWORKS[networkOfAddress(csl, opts.lockAddress)].prefix);
        // Back to the lock is not paid out; with ADA the fee wallet's change is lovelace too, and is not paid out either.
        if (to === opts.lockAddress || (isAda(opts.asset) && to === opts.feeAddress)) continue;
        amount += bridgedInOutput(csl, o, opts.asset);
      }
      const spent: string[] = [];
      const ins = body.inputs();
      for (let j = 0; j < ins.len(); j++) spent.push(`${ins.get(j).transaction_id().to_hex()}#${ins.get(j).index()}`);
      held.push({ burn, txHash: hash.to_hex(), amount: amount.toString(), fromSlot: Number(from.to_str()), ttlSlot: Number(ttl.to_str()), spent });
    } catch (e) {
      refused.push(`held payout ${i + 1} in the hot side's report: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { held, refused };
};
