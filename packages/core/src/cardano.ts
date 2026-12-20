// Cardano transactions for the bridge (BRIDGE-DESIGN.md section 4, phase B2): keys from a recovery phrase (CIP-1852),
// a plain transfer built on the hot machine, checked and signed on the cold machine, and put together again on the hot
// machine. Pure functions: every one takes the CSL module (cardano-serialization-lib 17) as its first argument, so the
// same code runs on the Node build (the scripts) and the browser build (the cold page, later). No network here.
//
// What the cold side can and cannot know. A Cardano transaction names the outputs it spends (transaction id and index),
// not their contents. The amounts and addresses of the inputs come from the hot machine (`inputs` in the unsigned file),
// and the cold machine cannot check them against the chain. That is safe because:
// - the cold side signs only when every input is its own address (a lie about an input's owner gives a transaction the
//   chain refuses: the witness would not match);
// - every output is shown and checked (only the recipient and change to its own address), so nothing can be sent
//   elsewhere;
// - the ledger refuses a transaction whose inputs do not equal its outputs plus the fee exactly, so a lie about an
//   input's amount makes the transaction invalid; it cannot move more than the outputs show.
// Anything other than a plain transfer (certificates, withdrawals, minting, scripts, collateral, governance) is refused.

import type * as CSLNode from '@emurgo/cardano-serialization-lib-nodejs';
import { CIP83_METHOD, encryptedLines, isEncryptedMessage } from './cip83.js';

/**
 * The network of a Cardano address by its prefix, for scripts given only an address: addr_test1… is preprod, addr1… is
 * mainnet (with `allowMainnet` only). Undefined for anything that is not shaped like either.
 */
export const networkOfAddressText = (address: string | undefined, allowMainnet: boolean, csl?: CSL): CardanoNetwork | undefined => {
  if (!address) return undefined;
  if (/^addr_test1[0-9a-z]+$/.test(address)) return 'preprod';
  if (/^addr1[0-9a-z]+$/.test(address)) return cardanoNetworkOf('mainnet', allowMainnet);
  // A Byron-era address (Base58), when the caller can decode one: its network from its protocol magic.
  if (csl?.ByronAddress.is_valid(address)) return csl.ByronAddress.from_base58(address).network_id() === 1 ? cardanoNetworkOf('mainnet', allowMainnet) : 'preprod';
  return undefined;
};

/** The CSL module: the Node build's types; the browser build has the same API. */
export type CSL = Omit<typeof CSLNode, 'default'>;

/**
 * The Cardano networks the scripts know. Preprod is the default everywhere; mainnet only where a caller asks for it (the
 * bridge, from its bridge-config.json, and only with ALLOW_MAINNET=1: cardanoNetworkOf). Each one's network id, address
 * prefix and slot clock (Shelley-era slots of 1 s: slot = Unix seconds - offset).
 */
export type CardanoNetwork = 'preprod' | 'mainnet';
export const CARDANO_NETWORKS: Record<CardanoNetwork, { id: number; prefix: 'addr_test' | 'addr'; slotOffset: number; label: string }> = {
  // Preprod's Shelley era starts at slot 86400, Unix 1655769600: offset 1655683200.
  preprod: { id: 0, prefix: 'addr_test', slotOffset: 1_655_683_200, label: 'Cardano preprod' },
  // Mainnet's Shelley era starts at slot 4492800, Unix 1596059091 (2020-07-29 21:44:51 UTC): offset 1591566291.
  mainnet: { id: 1, prefix: 'addr', slotOffset: 1_591_566_291, label: 'Cardano MAINNET' },
};
/** The default network, and what the scripts that know no other use. */
export const CARDANO_NETWORK = 'preprod' as const;
export const CARDANO_NETWORK_ID = 0;
export const slotOf = (net: CardanoNetwork, d: Date): number => Math.floor(d.getTime() / 1000) - CARDANO_NETWORKS[net].slotOffset;
export const timeOf = (net: CardanoNetwork, slot: number): Date => new Date((slot + CARDANO_NETWORKS[net].slotOffset) * 1000);
export const preprodSlotOf = (d: Date): number => slotOf('preprod', d);
export const preprodTimeOf = (slot: number): Date => timeOf('preprod', slot);

/**
 * A network name from a file (bridge-config.json `cardano.network`, an unsigned transaction's `network`), checked:
 * preprod, or mainnet when `allowMainnet` (the environment's ALLOW_MAINNET=1, read by the caller). Anything else throws.
 */
export const cardanoNetworkOf = (name: unknown, allowMainnet: boolean): CardanoNetwork => {
  if (name === 'preprod') return 'preprod';
  if (name === 'mainnet') {
    if (!allowMainnet) throw new Error('This is for Cardano mainnet, which moves real funds: set ALLOW_MAINNET=1 to go on (only after the Preprod tests have passed).');
    return 'mainnet';
  }
  throw new Error(`Not a Cardano network these scripts know: ${JSON.stringify(name)?.slice(0, 20)} (preprod or mainnet).`);
};

/** A sanity cap on the fee the cold side signs: a plain transfer costs about 0.17–0.2 ADA. */
export const MAX_FEE_LOVELACE = 2_000_000n;

const harden = (n: number): number => 0x80000000 + n;

export type CardanoAccount = {
  /** The payment key at m/1852'/1815'/<account>'/0/0 (account 0 unless asked). */
  paymentKey: CSLNode.PrivateKey;
  paymentKeyHashHex: string;
  /** The base address (payment key 0/0, stake key 2/0), as Lace, Eternl and the CIP-19 test vectors make it. */
  address: string;
};

/**
 * CIP-1852 keys and base address from BIP-39 entropy. `passphrase` is the "25th word" (empty by default, as most
 * wallets use): its UTF-8 bytes, exactly as given (spaces count, no Unicode normalization), as `cardano-address key
 * from-recovery-phrase Shelley --passphrase from-utf8` takes them (checked 2026-12-14 with a throwaway phrase against
 * cardano-address 4.0.2 and cardano-wallet v2026-09-16; tests/cardano.test.ts keeps the reference). The address is a
 * test-network one unless `mainnet` is asked for: that is only for writing another wallet's address in the address book
 * (cold-address-book derive); nothing here signs for mainnet, and checkTransfer refuses any mainnet output. `accountIndex`
 * is the CIP-1852 account (hardened), as a wallet's "account 2" is; the bridge uses one per bridge (bridgeops.ts).
 */
export const deriveCardanoAccount = (csl: CSL, entropy: Uint8Array, mainnet = false, accountIndex = 0, passphrase = ''): CardanoAccount => {
  if (!Number.isInteger(accountIndex) || accountIndex < 0 || accountIndex >= 0x80000000) throw new Error('A CIP-1852 account index is a whole number below 2^31.');
  const root = csl.Bip32PrivateKey.from_bip39_entropy(entropy, new TextEncoder().encode(passphrase));
  const account = root.derive(harden(1852)).derive(harden(1815)).derive(harden(accountIndex));
  const payment = account.derive(0).derive(0);
  const stake = account.derive(2).derive(0);
  const paymentHash = payment.to_public().to_raw_key().hash();
  const address = csl.BaseAddress.new(
    mainnet ? 1 : CARDANO_NETWORK_ID,
    csl.Credential.from_keyhash(paymentHash),
    csl.Credential.from_keyhash(stake.to_public().to_raw_key().hash()),
  )
    .to_address()
    .to_bech32(mainnet ? 'addr' : 'addr_test');
  return { paymentKey: payment.to_raw_key(), paymentKeyHashHex: paymentHash.to_hex(), address };
};

/**
 * A Cardano address from its text: Shelley (Bech32, addr1… / addr_test1…) or Byron-era (Base58, Ddz… / Ae2…, still
 * payable on mainnet). Throws on anything else, or on a broken checksum.
 */
export const addressFromText = (csl: CSL, text: string): CSLNode.Address =>
  csl.ByronAddress.is_valid(text) ? csl.ByronAddress.from_base58(text).to_address() : csl.Address.from_bech32(text);

/** Whether an address is a Byron-era one. */
export const isByronAddress = (csl: CSL, address: CSLNode.Address): boolean => csl.ByronAddress.from_address(address) !== undefined;

/**
 * An address as text: Base58 for a Byron-era address (Bech32 would make up an addr1s… string nobody can pay or check),
 * else Bech32 with the network's prefix. Every address shown or compared goes through this.
 */
export const addressText = (csl: CSL, address: CSLNode.Address, prefix: string): string =>
  csl.ByronAddress.from_address(address)?.to_base58() ?? address.to_bech32(prefix);

/**
 * A wallet address a payout may go to: on `network`, and paid to a key (a Shelley key address, or a Byron one; Byron
 * script and redeem addresses are refused). Returns the address; throws saying what is wrong.
 */
export const payableAddress = (csl: CSL, text: string, network: CardanoNetwork): CSLNode.Address => {
  const a = addressFromText(csl, text);
  if (a.network_id() !== CARDANO_NETWORKS[network].id) throw new Error(`not a ${CARDANO_NETWORKS[network].label} address`);
  const byron = csl.ByronAddress.from_address(a);
  if (byron) {
    if (byron.byron_address_kind() !== csl.ByronAddressType.ATPubKey) throw new Error('a Byron script or redeem address, not a wallet\'s');
  } else if (a.payment_cred()?.to_keyhash() === undefined) {
    const prefix = CARDANO_NETWORKS[network].prefix;
    throw new Error(`not a key address (a wallet address ${prefix}1q... or ${prefix}1v..., or a Byron Ddz.../Ae2...)`);
  }
  return a;
};

/**
 * A transfer's recipient (the ada goal): on `network`; a Shelley address of any kind, or a Byron wallet address (a
 * Byron script or redeem address is refused). Returns the address; throws saying what is wrong.
 */
export const recipientAddress = (csl: CSL, text: string, network: CardanoNetwork): CSLNode.Address => {
  let a: CSLNode.Address;
  try {
    a = addressFromText(csl, text);
  } catch {
    throw new Error(`${text.slice(0, 20)}… is not a Cardano address.`);
  }
  if (a.network_id() !== CARDANO_NETWORKS[network].id) throw new Error(`${text.slice(0, 20)}… is not a ${CARDANO_NETWORKS[network].label} address.`);
  const byron = csl.ByronAddress.from_address(a);
  if (byron && byron.byron_address_kind() !== csl.ByronAddressType.ATPubKey) throw new Error('a Byron script or redeem address, not a wallet\'s.');
  return a;
};

/** The key hash that must sign to spend from `address` (its payment credential), or undefined for a script address. */
export const paymentKeyHashOf = (csl: CSL, address: string): string | undefined =>
  csl.Address.from_bech32(address).payment_cred()?.to_keyhash()?.to_hex();

// ---------------------------------------------------------------- the files that cross

/** One output being spent, as the chain API reports it ("lovelace" or policy id + asset name hex as `unit`). */
export type CardanoUtxo = {
  txHash: string;
  index: number;
  address: string;
  amount: { unit: string; quantity: string }[];
};

/** cardano-unsigned.json: hot → cold. */
export type CardanoUnsigned = {
  kind: 'cardano-unsigned';
  version: 1;
  network: CardanoNetwork;
  /** The transaction, without witnesses. */
  txHex: string;
  /** What each input holds, as the hot machine read it from the chain (see the header: not trusted for safety). */
  inputs: CardanoUtxo[];
};

/** cardano-witness.json: cold → hot. */
export type CardanoWitness = {
  kind: 'cardano-witness';
  version: 1;
  network: CardanoNetwork;
  /** The transaction body's hash: which transaction this signature is for. */
  bodyHashHex: string;
  /** One vkey witness (public key and signature), CBOR hex. */
  witnessHex: string;
};

// ---------------------------------------------------------------- amounts

type Totals = Map<string, bigint>; // unit -> quantity; "lovelace" for ADA

const add = (t: Totals, unit: string, q: bigint): void => {
  t.set(unit, (t.get(unit) ?? 0n) + q);
};

const totalsOfValue = (v: CSLNode.Value): Totals => {
  const t: Totals = new Map();
  add(t, 'lovelace', BigInt(v.coin().to_str()));
  const ma = v.multiasset();
  if (ma) {
    const policies = ma.keys();
    for (let i = 0; i < policies.len(); i++) {
      const p = policies.get(i);
      const assets = ma.get(p)!;
      const names = assets.keys();
      for (let j = 0; j < names.len(); j++) {
        const n = names.get(j);
        add(t, p.to_hex() + Buffer.from(n.name()).toString('hex'), BigInt(assets.get(n)!.to_str()));
      }
    }
  }
  return t;
};

const ada = (lovelace: bigint): string => {
  const s = lovelace.toString().padStart(7, '0');
  return `${s.slice(0, -6)}.${s.slice(-6)} ADA`;
};

/** CIP-68's asset name labels: a 4-byte prefix in front of the name (tUSDM on Cardano preprod is a 333, fungible). */
const CIP68: Record<string, string> = { '000643b0': '100, reference', '000de140': '222, NFT', '0014df10': '333, fungible', '001bc280': '444, rich fungible' };

/** A token's name for people: printable text as it is, a CIP-68 name as its text and label, anything else as hex. */
export const assetNameText = (nameHex: string): string => {
  const printable = (h: string): string | undefined => {
    const t = Buffer.from(h, 'hex').toString('utf8');
    return h.length > 0 && /^[\x20-\x7e]+$/.test(t) && Buffer.from(t, 'utf8').toString('hex') === h ? t : undefined;
  };
  const label = CIP68[nameHex.slice(0, 8)];
  const rest = label ? printable(nameHex.slice(8)) : undefined;
  if (label && rest) return `${rest} (CIP-68 ${label})`;
  return printable(nameHex) ?? (nameHex || '(no name)');
};

/** "1.500000 ADA + 100000000 <policy 8…>.tUSDM": the token's name shown as text when it is printable. */
export const amountText = (t: Totals): string => {
  const parts = [ada(t.get('lovelace') ?? 0n)];
  for (const [unit, q] of t) {
    if (unit === 'lovelace' || q === 0n) continue;
    parts.push(`${q} ${unit.slice(0, 8)}….${assetNameText(unit.slice(56))}`);
  }
  return parts.join(' + ');
};

const utxoValue = (csl: CSL, u: CardanoUtxo): CSLNode.Value => {
  const lovelace = u.amount.find((a) => a.unit === 'lovelace')?.quantity ?? '0';
  const value = csl.Value.new(csl.BigNum.from_str(lovelace));
  const others = u.amount.filter((a) => a.unit !== 'lovelace');
  if (others.length > 0) {
    const ma = csl.MultiAsset.new();
    for (const a of others) {
      const policy = csl.ScriptHash.from_hex(a.unit.slice(0, 56));
      const assets = ma.get(policy) ?? csl.Assets.new();
      assets.insert(csl.AssetName.new(Buffer.from(a.unit.slice(56), 'hex')), csl.BigNum.from_str(a.quantity));
      ma.insert(policy, assets);
    }
    value.set_multiasset(ma);
  }
  return value;
};

// ---------------------------------------------------------------- building (hot)

/** The protocol parameters a transfer needs, as Blockfrost's /epochs/latest/parameters names them. */
export type CardanoParams = {
  min_fee_a: number;
  min_fee_b: number;
  max_tx_size: number;
  max_val_size: string;
  key_deposit: string;
  pool_deposit: string;
  coins_per_utxo_size: string;
  min_fee_ref_script_cost_per_byte?: number | null;
};

/** Transaction metadata: one label, a value of strings, numbers, lists and maps (strings at most 64 bytes, as Cardano requires). */
export type MetadataValue = string | number | MetadataValue[] | { [key: string]: MetadataValue };

const metadatum = (csl: CSL, v: MetadataValue): CSLNode.TransactionMetadatum => {
  if (typeof v === 'string') {
    if (new TextEncoder().encode(v).length > 64) throw new Error('A metadata string is at most 64 bytes.');
    return csl.TransactionMetadatum.new_text(v);
  }
  if (typeof v === 'number') return csl.TransactionMetadatum.new_int(csl.Int.new_i32(v));
  if (Array.isArray(v)) {
    const list = csl.MetadataList.new();
    for (const x of v) list.add(metadatum(csl, x));
    return csl.TransactionMetadatum.new_list(list);
  }
  const map = csl.MetadataMap.new();
  for (const [k, x] of Object.entries(v)) map.insert(csl.TransactionMetadatum.new_text(k), metadatum(csl, x));
  return csl.TransactionMetadatum.new_map(map);
};

// ---------------------------------------------------------------- a transaction message (CIP-20)

/** CIP-20's metadata label: { msg: [lines of at most 64 bytes] }, which wallets and explorers show as the message. */
export const CIP20_LABEL = 674;
/** The longest message this builds and signs, in UTF-8 bytes. It is public and permanent on chain (encrypted or not). */
export const MAX_MESSAGE_BYTES = 1024;
/** The longest CIP-83 ciphertext (base64) this builds and signs: a 1024-byte message in its JSON, encrypted, fits. */
export const MAX_ENCRYPTED_CHARS = 2048;
// Control characters, zero-width and direction marks: they could make the text a person reads before SIGN differ from
// what wallets show. tools/optical_cold.py and optical_file.py refuse the same ones.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;
const utf8Length = (s: string): number => new TextEncoder().encode(s).length;

/** `text` as CIP-20 lines: at most 64 bytes each, broken after a space where one is near; joined, they give `text` back. */
export const messageLines = (text: string): string[] => {
  if (text.trim() === '' || text !== text.trim()) throw new Error('A message must have text, with no space at its start or end.');
  if (HIDDEN.test(text)) throw new Error('A message may not hold control characters, line breaks, zero-width or direction marks.');
  if (utf8Length(text) > MAX_MESSAGE_BYTES) throw new Error(`A message is at most ${MAX_MESSAGE_BYTES} bytes (UTF-8); this one is ${utf8Length(text)}.`);
  const lines: string[] = [];
  let rest = text;
  while (utf8Length(rest) > 64) {
    let cut = 0;
    let bytes = 0;
    for (const ch of rest) {
      if (bytes + utf8Length(ch) > 64) break;
      bytes += utf8Length(ch);
      cut += ch.length;
    }
    const space = rest.lastIndexOf(' ', cut - 1);
    if (space > 0) cut = space + 1; // the space stays at the end of this line
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  lines.push(rest);
  return lines;
};

/** The metadata of a transaction carrying `text` as its CIP-20 message. */
export const messageMetadata = (text: string): { label: number; value: MetadataValue } => ({ label: CIP20_LABEL, value: { msg: messageLines(text) } });

/**
 * The metadata of a transaction carrying `b64` (cip83.ts's encryptMessage, made on the cold side) as its CIP-83 encrypted
 * message: { enc: "basic", msg: [64-character lines] }.
 */
export const encryptedMessageMetadata = (b64: string): { label: number; value: MetadataValue } => {
  if (!isEncryptedMessage(b64)) throw new Error('Not a CIP-83 encrypted message (base64 of "Salted__", a salt and AES blocks).');
  if (b64.length > MAX_ENCRYPTED_CHARS) throw new Error(`An encrypted message is at most ${MAX_ENCRYPTED_CHARS} base64 characters; this one is ${b64.length}.`);
  return { label: CIP20_LABEL, value: { enc: CIP83_METHOD, msg: encryptedLines(b64) } };
};

/**
 * A CIP-20 message's lines as a person may read them (anything hidden shown as ?), or undefined if it is not one. An
 * encrypted one (CIP-83) is not shown: only that it is there.
 */
const messageOf = (json: string): string[] | undefined => {
  try {
    const v = JSON.parse(json) as { msg?: unknown; enc?: unknown };
    if (!Array.isArray(v.msg) || !v.msg.every((l) => typeof l === 'string')) return undefined;
    if (v.enc !== undefined) return [`(encrypted, CIP-83 "${String(v.enc).replace(/[^ -~]/g, '?').slice(0, 16)}": ${v.msg.length} line(s) of ciphertext; the passphrase opens it)`];
    return (v.msg as string[]).map((l) => l.replace(new RegExp(HIDDEN.source, 'gu'), '?'));
  } catch {
    return undefined;
  }
};

/**
 * A transfer from `from` (a key address) to `to`, change back to `from`, valid until `ttlSlot`: `lovelace` ADA, or with
 * `assets` the tokens plus `lovelace` if given, else the minimum ADA the output needs. Optional `metadata` under one label.
 * Coins are chosen largest first from `utxos` (outputs with a datum or a reference script are left alone).
 */
export const buildTransfer = (
  csl: CSL,
  opts: {
    params: CardanoParams;
    utxos: (CardanoUtxo & { plain: boolean })[];
    from: string;
    to: string;
    lovelace?: bigint;
    assets?: { unit: string; quantity: bigint }[];
    metadata?: { label: number; value: MetadataValue };
    ttlSlot: number;
    /** Preprod unless given; both addresses must be of it. */
    network?: CardanoNetwork;
  },
): CardanoUnsigned => {
  const p = opts.params;
  const network = opts.network ?? CARDANO_NETWORK;
  if (csl.Address.from_bech32(opts.from).network_id() !== CARDANO_NETWORKS[network].id) throw new Error(`${opts.from.slice(0, 20)}… is not a ${CARDANO_NETWORKS[network].label} address.`);
  const to = recipientAddress(csl, opts.to, network); // a Byron-era recipient (Base58) too
  const refCost = Math.round(Number(p.min_fee_ref_script_cost_per_byte ?? 15));
  const config = csl.TransactionBuilderConfigBuilder.new()
    .fee_algo(csl.LinearFee.new(csl.BigNum.from_str(String(p.min_fee_a)), csl.BigNum.from_str(String(p.min_fee_b))))
    .pool_deposit(csl.BigNum.from_str(p.pool_deposit))
    .key_deposit(csl.BigNum.from_str(p.key_deposit))
    .max_value_size(Number(p.max_val_size))
    .max_tx_size(p.max_tx_size)
    .coins_per_utxo_byte(csl.BigNum.from_str(p.coins_per_utxo_size))
    .ref_script_coins_per_byte(csl.UnitInterval.new(csl.BigNum.from_str(String(refCost)), csl.BigNum.from_str('1')))
    .build();
  const builder = csl.TransactionBuilder.new(config);
  const from = csl.Address.from_bech32(opts.from);
  const candidates = csl.TransactionUnspentOutputs.new();
  const usable = opts.utxos.filter((u) => u.plain && u.address === opts.from);
  for (const u of usable) {
    candidates.add(
      csl.TransactionUnspentOutput.new(
        csl.TransactionInput.new(csl.TransactionHash.from_hex(u.txHash), u.index),
        csl.TransactionOutput.new(from, utxoValue(csl, u)),
      ),
    );
  }
  const assets = opts.assets ?? [];
  if (assets.length === 0 && opts.lovelace === undefined) throw new Error('Nothing to send: give an ADA amount or tokens.');
  const value = utxoValue(csl, {
    txHash: '',
    index: 0,
    address: opts.to,
    amount: [{ unit: 'lovelace', quantity: (opts.lovelace ?? 0n).toString() }, ...assets.map((a) => ({ unit: a.unit, quantity: a.quantity.toString() }))],
  });
  // The least ADA this output must carry: it grows with its size, so a long address (a Daedalus Byron one, about 76
  // bytes) needs more than the usual 1 ADA or so.
  const minAda = csl.min_ada_for_output(csl.TransactionOutput.new(to, value), csl.DataCost.new_coins_per_byte(csl.BigNum.from_str(p.coins_per_utxo_size)));
  if (opts.lovelace === undefined) value.set_coin(minAda);
  else if (opts.lovelace < BigInt(minAda.to_str())) {
    throw new Error(`An output to this address must hold at least ${ada(BigInt(minAda.to_str()))} (the chain's minimum for its size): send at least that.`);
  }
  builder.add_output(csl.TransactionOutput.new(to, value));
  if (opts.metadata) {
    const md = csl.GeneralTransactionMetadata.new();
    md.insert(csl.BigNum.from_str(String(opts.metadata.label)), metadatum(csl, opts.metadata.value));
    const aux = csl.AuxiliaryData.new();
    aux.set_metadata(md);
    builder.set_auxiliary_data(aux);
  }
  builder.set_ttl_bignum(csl.BigNum.from_str(String(opts.ttlSlot)));
  builder.add_inputs_from(candidates, assets.length > 0 ? csl.CoinSelectionStrategyCIP2.LargestFirstMultiAsset : csl.CoinSelectionStrategyCIP2.LargestFirst);
  builder.add_change_if_needed(from);
  const body = builder.build();
  const auxData = builder.get_auxiliary_data();
  const tx = auxData ? csl.Transaction.new(body, csl.TransactionWitnessSet.new(), auxData) : csl.Transaction.new(body, csl.TransactionWitnessSet.new());
  const used = new Set<string>();
  const ins = body.inputs();
  for (let i = 0; i < ins.len(); i++) used.add(`${ins.get(i).transaction_id().to_hex()}#${ins.get(i).index()}`);
  return {
    kind: 'cardano-unsigned',
    version: 1,
    network,
    txHex: tx.to_hex(),
    inputs: usable.filter((u) => used.has(`${u.txHash}#${u.index}`)).map(({ txHash, index, address, amount }) => ({ txHash, index, address, amount })),
  };
};

// ---------------------------------------------------------------- checking and signing (cold)

export type CheckedTransfer = {
  bodyHashHex: string;
  /** What a person reads before signing. */
  lines: string[];
  feeLovelace: bigint;
  ttlSlot: number | undefined;
};

/**
 * What the person asked for, when the cold side started the transfer itself (the optical goals): exactly one payment
 * besides change, to `to`; `lovelace` exact, or at most `maxLovelace` (the minimum ADA beside a token); `asset` the
 * only token, in exactly that quantity; `metadata` the transaction's only metadata, exactly this value (without it, the
 * transaction may carry none).
 */
export type ExpectedPayment = {
  to: string;
  lovelace?: bigint;
  maxLovelace?: bigint;
  asset?: { unit: string; quantity: bigint };
  metadata?: { label: number; value: MetadataValue };
};

/**
 * Everything the cold side checks before it signs `u` as `signer` (module header). Throws with the reason when anything is
 * off. `now` is this machine's clock, used only to warn about an expiry already past.
 */

export const checkTransfer = (
  csl: CSL,
  u: CardanoUnsigned,
  signer: CardanoAccount,
  now: Date = new Date(),
  expect?: ExpectedPayment,
  /** The network this machine signs for (its own choice, never the file's): preprod unless the caller says mainnet. */
  network: CardanoNetwork = CARDANO_NETWORK,
): CheckedTransfer => {
  const fail = (why: string): never => {
    throw new Error(`Not signing: ${why}`);
  };
  const net = CARDANO_NETWORKS[network];
  const testnet = network !== 'mainnet';
  if (u.kind !== 'cardano-unsigned' || u.version !== 1) fail('this is not a cardano-unsigned file (version 1).');
  if (u.network !== network) fail(`it is for "${u.network}", and this signs only for ${net.label}.`);
  if (csl.Address.from_bech32(signer.address).network_id() !== net.id) fail(`the signing wallet's address is not a ${net.label} one.`);
  if (!/^(?:[0-9a-f]{2})+$/.test(u.txHex)) fail('the transaction is not hex.');
  const tx = csl.Transaction.from_hex(u.txHex);
  const body = tx.body();
  const ws = tx.witness_set();
  if ((ws.vkeys()?.len() ?? 0) + (ws.native_scripts()?.len() ?? 0) + (ws.plutus_scripts()?.len() ?? 0) + (ws.redeemers()?.total_ex_units() ? 1 : 0) > 0) {
    fail('it already carries witnesses or scripts.');
  }
  // A plain transfer only.
  if (body.certs()?.len()) fail('it has certificates (staking or pool actions).');
  if (body.withdrawals()?.len()) fail('it withdraws rewards.');
  if (body.mint()?.len()) fail('it mints or burns tokens.');
  if (body.collateral()?.len() || body.collateral_return() || body.total_collateral()) fail('it has collateral (a script transaction).');
  if (body.reference_inputs()?.len()) fail('it has reference inputs.');
  if (body.required_signers()?.len()) fail('it names required signers.');
  if (body.script_data_hash()) fail('it carries script data.');
  if (body.voting_procedures() || body.voting_proposals()) fail('it votes or proposes (governance).');
  if (body.donation() || body.current_treasury_value()) fail('it touches the treasury.');
  const nid = body.network_id();
  if (nid && nid.kind() !== (testnet ? csl.NetworkIdKind.Testnet : csl.NetworkIdKind.Mainnet)) fail(`its network id is not ${net.label}'s.`);

  // Inputs: exactly the ones the file describes, every one the signer's own.
  const ins = body.inputs();
  const refs = new Set<string>();
  for (let i = 0; i < ins.len(); i++) refs.add(`${ins.get(i).transaction_id().to_hex()}#${ins.get(i).index()}`);
  const described = new Set(u.inputs.map((x) => `${x.txHash}#${x.index}`));
  if (refs.size === 0) fail('it spends nothing.');
  if (refs.size !== described.size || [...refs].some((r) => !described.has(r))) fail('its inputs are not the ones the file describes.');
  const spent: Totals = new Map();
  for (const x of u.inputs) {
    if (paymentKeyHashOf(csl, x.address) !== signer.paymentKeyHashHex) fail(`input ${x.txHash.slice(0, 12)}…#${x.index} is not at this wallet's address.`);
    for (const a of x.amount) {
      if (!/^\d+$/.test(a.quantity)) fail('an input amount is not a whole number.');
      add(spent, a.unit, BigInt(a.quantity));
    }
  }

  // Outputs: each shown; only addresses of this network.
  const lines: string[] = [];
  lines.push(`From:     ${signer.address}`);
  lines.push(`Spends:   ${u.inputs.length} coin(s), ${amountText(spent)}  (as the hot machine read them; see the note below)`);
  const outs = body.outputs();
  const sent: Totals = new Map();
  const paid: { to: string; t: Totals }[] = []; // the outputs that are not change
  for (let i = 0; i < outs.len(); i++) {
    const o = outs.get(i);
    const addr = o.address();
    if (addr.network_id() !== net.id) fail(`output ${i} is not a ${net.label} address.`);
    if (o.has_data_hash() || o.has_plutus_data() || o.has_script_ref()) fail(`output ${i} carries a datum or a script.`);
    const t = totalsOfValue(o.amount());
    for (const [unit, q] of t) add(sent, unit, q);
    const bech = addressText(csl, addr, net.prefix); // Base58 for a Byron-era address
    const own = addr.payment_cred()?.to_keyhash()?.to_hex() === signer.paymentKeyHashHex; // none for Byron: never change
    if (!own) paid.push({ to: bech, t });
    lines.push(`${own ? 'Change:  ' : 'To:      '} ${bech}  ${amountText(t)}${own ? '  (back to this wallet)' : ''}`);
  }
  if (expect) {
    // Exactly one payment, to the address asked for, of the amount asked for, in ADA alone.
    let askedTo: CSLNode.Address;
    try {
      askedTo = recipientAddress(csl, expect.to, network);
    } catch (e) {
      return fail(`the address asked for: ${e instanceof Error ? e.message : String(e)}`);
    }
    const want = addressText(csl, askedTo, net.prefix);
    if (paid.length !== 1) fail(`it pays ${paid.length} outputs other than change; one was asked for.`);
    if (paid[0]!.to !== want) fail(`it pays ${paid[0]!.to}, not the address asked for, ${want}.`);
    const got = paid[0]!.t;
    const asked = expect.asset ? `${expect.asset.quantity} of ${expect.asset.unit.slice(0, 12)}…` : 'ADA alone';
    const lovelace = got.get('lovelace') ?? 0n;
    if (got.size !== (expect.asset ? 2 : 1) || (expect.asset && got.get(expect.asset.unit) !== expect.asset.quantity)) {
      fail(`it pays ${amountText(got)}, not ${asked} as asked.`);
    }
    if (expect.lovelace !== undefined && lovelace !== expect.lovelace) fail(`it pays ${amountText(got)}, not the ${ada(expect.lovelace)} asked for.`);
    if (expect.maxLovelace !== undefined && lovelace > expect.maxLovelace) fail(`it pays ${ada(lovelace)} beside the token, over the ${ada(expect.maxLovelace)} allowed.`);
    const md = tx.auxiliary_data()?.metadata();
    if (expect.metadata) {
      const want = metadatum(csl, expect.metadata.value).to_hex();
      if (md?.len() !== 1 || md.get(csl.BigNum.from_str(String(expect.metadata.label)))?.to_hex() !== want) {
        fail(expect.metadata.label === CIP20_LABEL ? 'its message is not the one asked for.' : `its metadata is not the one asked for (label ${expect.metadata.label}).`);
      }
    } else if ((md?.len() ?? 0) > 0) fail('it carries metadata, and none was asked for.');
  }
  const fee = BigInt(body.fee().to_str());
  if (fee > MAX_FEE_LOVELACE) fail(`its fee is ${ada(fee)}, over the ${ada(MAX_FEE_LOVELACE)} this signs.`);
  lines.push(`Fee:      ${ada(fee)}`);

  // Inputs must equal outputs plus the fee, for ADA and every token (the ledger requires it; checked here too).
  add(sent, 'lovelace', fee);
  const units = new Set([...spent.keys(), ...sent.keys()]);
  for (const unit of units) {
    if ((spent.get(unit) ?? 0n) !== (sent.get(unit) ?? 0n)) {
      fail(`it does not balance for ${unit === 'lovelace' ? 'ADA' : unit.slice(0, 12) + '…'}: the inputs as described hold ${spent.get(unit) ?? 0n}, the outputs and fee take ${sent.get(unit) ?? 0n}.`);
    }
  }

  const ttl = body.ttl_bignum();
  const ttlSlot = ttl ? Number(ttl.to_str()) : undefined;
  if (ttlSlot === undefined) lines.push('Expires:  never (no validity limit)');
  else {
    const at = timeOf(network, ttlSlot);
    lines.push(`Expires:  slot ${ttlSlot}, ${at.toISOString().replace('.000Z', 'Z')}${at < now ? '  (ALREADY PAST by this machine\'s clock: the chain would refuse it)' : ''}`);
  }
  const aux = tx.auxiliary_data();
  if (aux) {
    if (body.auxiliary_data_hash()?.to_hex() !== csl.hash_auxiliary_data(aux).to_hex()) fail('its metadata does not match the hash in its body.');
    const md = aux.metadata();
    const labels = md?.keys();
    for (let i = 0; i < (labels?.len() ?? 0); i++) {
      const label = labels!.get(i);
      const message = label.to_str() === String(CIP20_LABEL) ? messageOf(csl.decode_metadatum_to_json_str(md!.get(label)!, csl.MetadataJsonSchema.NoConversions)) : undefined;
      if (message) {
        lines.push(`Message:  (label ${CIP20_LABEL}, public and permanent on chain)`);
        for (const l of message) lines.push(`          "${l}"`);
      } else lines.push(`Metadata: label ${label.to_str()}`);
    }
  } else if (body.auxiliary_data_hash()) fail('its body names metadata that is not there.');
  lines.push('Note:     the amounts spent come from the hot machine. The chain refuses the transaction unless they are exact,');
  lines.push('          so it cannot move more than the outputs above show.');

  return { bodyHashHex: csl.FixedTransaction.from_hex(u.txHex).transaction_hash().to_hex(), lines, feeLovelace: fee, ttlSlot };
};

/** The signer's witness for `u`, after checkTransfer has passed. */
export const signTransfer = (csl: CSL, u: CardanoUnsigned, signer: CardanoAccount): CardanoWitness => {
  const hash = csl.FixedTransaction.from_hex(u.txHex).transaction_hash();
  return {
    kind: 'cardano-witness',
    version: 1,
    network: u.network,
    bodyHashHex: hash.to_hex(),
    witnessHex: csl.make_vkey_witness(hash, signer.paymentKey).to_hex(),
  };
};

// ---------------------------------------------------------------- putting it together (hot)

/**
 * The signed transaction: `u` with each witness added, after checking every witness is for this body and verifies, and
 * that the witnesses cover every input's key. The body's bytes are kept exactly (FixedTransaction), so its hash is unchanged.
 */
export const assembleTransfer = (csl: CSL, u: CardanoUnsigned, witnesses: CardanoWitness[]): { signedHex: string; txHashHex: string } => {
  const fixed = csl.FixedTransaction.from_hex(u.txHex);
  const hash = fixed.transaction_hash();
  const signedBy = new Set<string>();
  for (const w of witnesses) {
    if (w.kind !== 'cardano-witness' || w.version !== 1 || w.network !== u.network) throw new Error(`This is not a cardano-witness file for ${CARDANO_NETWORKS[u.network]?.label ?? u.network}.`);
    if (w.bodyHashHex !== hash.to_hex()) throw new Error('This witness is for another transaction (its body hash differs).');
    const vk = csl.Vkeywitness.from_hex(w.witnessHex);
    if (!vk.vkey().public_key().verify(hash.to_bytes(), vk.signature())) throw new Error('A witness does not verify against the transaction.');
    signedBy.add(vk.vkey().public_key().hash().to_hex());
    fixed.add_vkey_witness(vk);
  }
  for (const x of u.inputs) {
    const need = paymentKeyHashOf(csl, x.address);
    if (!need || !signedBy.has(need)) throw new Error(`No witness for input ${x.txHash.slice(0, 12)}…#${x.index}.`);
  }
  return { signedHex: Buffer.from(fixed.to_bytes()).toString('hex'), txHashHex: hash.to_hex() };
};

/** The hot side's view of `u` (no keys needed): what it spends, where it sends, the fee and expiry. */
export const describeUnsigned = (csl: CSL, u: CardanoUnsigned): string[] => {
  const tx = csl.Transaction.from_hex(u.txHex);
  const body = tx.body();
  const lines: string[] = [];
  for (const x of u.inputs) {
    const t: Totals = new Map();
    for (const a of x.amount) add(t, a.unit, BigInt(a.quantity));
    lines.push(`Spends:   ${x.txHash.slice(0, 16)}…#${x.index}  ${amountText(t)}`);
  }
  const outs = body.outputs();
  const from = new Set(u.inputs.map((x) => x.address));
  for (let i = 0; i < outs.len(); i++) {
    const o = outs.get(i);
    const bech = addressText(csl, o.address(), CARDANO_NETWORKS[u.network].prefix);
    lines.push(`${from.has(bech) ? 'Change:  ' : 'To:      '} ${bech}  ${amountText(totalsOfValue(o.amount()))}`);
  }
  lines.push(`Fee:      ${ada(BigInt(body.fee().to_str()))}`);
  const ttl = body.ttl_bignum();
  if (ttl) lines.push(`Expires:  slot ${ttl.to_str()}, ${timeOf(u.network, Number(ttl.to_str())).toISOString().replace('.000Z', 'Z')}`);
  return lines;
};
