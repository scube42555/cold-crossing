// The bridge operator's keys, the Cardano lock address, and encryption to the operator (BRIDGE-DESIGN.md sections 4–5,
// phase B3). Pure functions, no I/O: the cold page can use them later. Cardano parts take the CSL module (see cardano.ts).
//
// Keys. Everything the operator holds on the cold machine comes from ONE operator recovery phrase, by separate labels:
// - the mint secret (bridge.compact's witness; the ledger holds only its commitment);
// - the salt for lock keys (minted: keyed hashes of Cardano locks, which outsiders cannot match);
// - the X25519 key that destinations are encrypted to;
// - the lock address's cold Cardano share (CIP-1852 m/1852'/1815'/0'/0/0 of the same phrase).
// The lock address's hot share is the CIP-1852 key of a SECOND phrase, kept on the hot machine: the address is a native
// script needing both signatures, so neither machine can release locked tokens alone.
//
// Several bridges from the same two phrases. Each bridge has a number N (0, 1, 2, ...). Both shares are the CIP-1852 key
// of account N' (m/1852'/1815'/N'/0/0), and the operator's other secrets add ", bridge N" to their labels, so every bridge
// has its own lock address, fee wallet, mint secret, salt and encryption key, and nothing links two bridges on chain.
// Bridge 0 keeps the labels and account 0' it had before there were several: the bridge deployed on 2026-12-05 is
// bridge 0. N is not secret. If every file is lost, bridge-discover finds the bridges again from the two phrases alone:
// it walks N = 0, 1, 2, ... and reads each lock address's and fee wallet's history, and each bridge's registration (a
// transaction from its own fee wallet, label 8547, naming its token, contract and sizes).
//
// Encryption to the operator (`sealToOperator`): a fresh X25519 key per message, HKDF-SHA256 over the shared secret,
// ChaCha20-Poly1305. Every ciphertext is exactly 128 bytes (version, ephemeral key, 79 padded bytes, tag), so its length
// says nothing about what is inside, and it fits bridge.compact's `dest: Bytes<128>` as it is.

import { CompactTypeBytes, CompactTypeVector, persistentHash } from '@midnight-ntwrk/compact-runtime';
import { x25519 } from '@noble/curves/ed25519.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { mnemonicToEntropy, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { ADA_SIZE_MIN, LOVELACE, bridgedIn, isAda, onlyBridged, TOKEN_SIZES } from './bridgeunit.js';
import { type CSL, type CardanoNetwork, CARDANO_NETWORKS, deriveCardanoAccount } from './cardano.js';
import { type BridgeNetworks, type MidnightBridgeNetwork, MIDNIGHT_BRIDGE_NETWORKS } from './bridgenet.js';

const te = new TextEncoder();
const label = (purpose: string): Uint8Array => te.encode(`cold-crossing bridge v1: ${purpose}`);

/** 32 bytes for `purpose` from the phrase's BIP-39 seed. */
const derive = (seed: Uint8Array, purpose: string): Uint8Array => hkdf(sha256, seed, te.encode('cold-crossing bridge operator'), label(purpose), 32);

/** A token bridge's default sizes, in the token's smallest units (tUSDM: 6 decimals assumed): 1, 10 and 100 tUSDM. */
export const BRIDGE_SIZES = TOKEN_SIZES;

/** Three sizes for a bridge of `asset`, each a whole number of its smallest unit, all different; ADA ones above a coin's minimum. */
export const checkSizes = (sizes: readonly string[], asset: string): string[] => {
  if (sizes.length !== 3 || !sizes.every((x) => /^[1-9][0-9]{0,18}$/.test(x))) throw new Error('A bridge has three sizes, each a whole number of units.');
  if (new Set(sizes).size !== 3) throw new Error('The three sizes must differ.');
  if (isAda(asset) && sizes.some((x) => BigInt(x) < ADA_SIZE_MIN)) throw new Error(`An ADA bridge's sizes are at least ${ADA_SIZE_MIN} lovelace (a coin needs its minimum ADA).`);
  return [...sizes];
};

/** The highest bridge number the scripts accept: far more bridges than anyone runs, and a bounded scan. */
export const MAX_BRIDGE_INDEX = 999;

/** `n` if it is a bridge number (a whole number from 0 to MAX_BRIDGE_INDEX), else an error saying so. */
export const checkBridgeIndex = (n: unknown): number => {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_BRIDGE_INDEX) throw new Error(`A bridge number is a whole number from 0 to ${MAX_BRIDGE_INDEX}.`);
  return n;
};

/** The bridge number a bridge-operator or bridge-config file names. A file without one is bridge 0 (written before there were several). */
export const bridgeIndexOf = (file: { bridgeIndex?: unknown } | null | undefined): number => (file?.bridgeIndex === undefined ? 0 : checkBridgeIndex(file.bridgeIndex));

/** Bridge 0's labels are the original ones; every other bridge's add its number. */
const forBridge = (purpose: string, index: number): string => (index === 0 ? purpose : `${purpose}, bridge ${index}`);

export type OperatorKeys = {
  /** bridge.compact's operatorSecret witness. */
  mintSecret: Uint8Array;
  /** Key for the keyed hashes of Cardano locks (`minted`). */
  lockSalt: Uint8Array;
  /** X25519 secret that destinations are encrypted to. */
  encryptionSecret: Uint8Array;
  encryptionPublicKey: Uint8Array;
  /** The lock address's cold share: its payment key and key hash. */
  coldShare: ReturnType<typeof deriveCardanoAccount>;
};

/** Bridge `index`'s operator keys from the operator recovery phrase (cold machine only). */
export const deriveOperatorKeys = (csl: CSL, phrase: string, index = 0, net: CardanoNetwork = 'preprod'): OperatorKeys => {
  checkBridgeIndex(index);
  const seed = mnemonicToSeedSync(phrase, '');
  const encryptionSecret = derive(seed, forBridge('x25519 encryption key', index));
  return {
    mintSecret: derive(seed, forBridge('mint secret', index)),
    lockSalt: derive(seed, forBridge('lock key salt', index)),
    encryptionSecret,
    encryptionPublicKey: x25519.getPublicKey(encryptionSecret),
    // The cold share's key is the same on every network; only its address (unused by the bridge) differs.
    coldShare: deriveCardanoAccount(csl, mnemonicToEntropy(phrase, wordlist), net === 'mainnet', index),
  };
};

/** Bridge `index`'s hot share of the lock address, from the second (hot) phrase. Its own address is the bridge's fee wallet. */
export const deriveHotShare = (csl: CSL, phrase: string, index = 0, net: CardanoNetwork = 'preprod') =>
  deriveCardanoAccount(csl, mnemonicToEntropy(phrase, wordlist), net === 'mainnet', checkBridgeIndex(index));

// ---------------------------------------------------------------- the Cardano lock address

/** The lock address's script: both shares must sign. Its hash is the address's payment credential (no stake part). */
export const lockScript = (csl: CSL, hotKeyHashHex: string, coldKeyHashHex: string, net: CardanoNetwork = 'preprod') => {
  if (hotKeyHashHex === coldKeyHashHex) throw new Error('The hot and cold shares are the same key: they must come from two different phrases.');
  const scripts = csl.NativeScripts.new();
  for (const h of [hotKeyHashHex, coldKeyHashHex]) scripts.add(csl.NativeScript.new_script_pubkey(csl.ScriptPubkey.new(csl.Ed25519KeyHash.from_hex(h))));
  const script = csl.NativeScript.new_script_all(csl.ScriptAll.new(scripts));
  const address = csl.EnterpriseAddress.new(CARDANO_NETWORKS[net].id, csl.Credential.from_scripthash(script.hash())).to_address().to_bech32(CARDANO_NETWORKS[net].prefix);
  return { script, scriptHex: script.to_hex(), scriptHashHex: script.hash().to_hex(), address };
};

// ---------------------------------------------------------------- lock keys

/** The key under which bridge.compact records that a Cardano lock was minted: outsiders cannot match it to the lock. */
export const lockKey = (lockSalt: Uint8Array, txHashHex: string, index: number): Uint8Array => {
  if (!/^[0-9a-f]{64}$/.test(txHashHex) || !Number.isInteger(index) || index < 0) throw new Error('A lock is a transaction id and an output index.');
  return hkdf(sha256, lockSalt, te.encode(`${txHashHex}#${index}`), label('lock key'), 32);
};

// ---------------------------------------------------------------- encryption to the operator

export const SEALED_LENGTH = 128;
const VERSION = 1;
const PADDED = 79; // 1 length byte + up to 78 payload bytes, zero-filled
export const MAX_SEALED_PAYLOAD = PADDED - 1;

const sealKey = (shared: Uint8Array, ephemeral: Uint8Array, recipient: Uint8Array): Uint8Array =>
  hkdf(sha256, shared, new Uint8Array([...ephemeral, ...recipient]), label('sealed message'), 32);

/** `payload` (at most 78 bytes) for the operator's eyes only: exactly 128 bytes. `random` is for tests; leave it out. */
export const sealToOperator = (operatorPublicKey: Uint8Array, payload: Uint8Array, random?: Uint8Array): Uint8Array => {
  if (payload.length > MAX_SEALED_PAYLOAD) throw new Error(`At most ${MAX_SEALED_PAYLOAD} bytes can be sealed (got ${payload.length}).`);
  const ephemeralSecret = random ?? x25519.utils.randomSecretKey();
  const ephemeral = x25519.getPublicKey(ephemeralSecret);
  const key = sealKey(x25519.getSharedSecret(ephemeralSecret, operatorPublicKey), ephemeral, operatorPublicKey);
  const padded = new Uint8Array(PADDED);
  padded[0] = payload.length;
  padded.set(payload, 1);
  // The key is used once (a fresh ephemeral key per message), so a zero nonce is safe.
  const box = chacha20poly1305(key, new Uint8Array(12), new Uint8Array([VERSION])).encrypt(padded);
  const out = new Uint8Array([VERSION, ...ephemeral, ...box]);
  if (out.length !== SEALED_LENGTH) throw new Error('internal: sealed length');
  return out;
};

/** The payload, or an error if `sealed` is not for this key or was changed. */
export const openAsOperator = (encryptionSecret: Uint8Array, sealed: Uint8Array): Uint8Array => {
  if (sealed.length !== SEALED_LENGTH || sealed[0] !== VERSION) throw new Error('Not a sealed bridge message (version 1, 128 bytes).');
  const ephemeral = sealed.subarray(1, 33);
  const me = x25519.getPublicKey(encryptionSecret);
  const key = sealKey(x25519.getSharedSecret(encryptionSecret, ephemeral), ephemeral, me);
  let padded: Uint8Array;
  try {
    padded = chacha20poly1305(key, new Uint8Array(12), new Uint8Array([VERSION])).decrypt(sealed.subarray(33));
  } catch {
    throw new Error('This sealed message is not for this operator key, or it was changed.');
  }
  const n = padded[0]!;
  if (n > MAX_SEALED_PAYLOAD || padded.subarray(1 + n).some((b) => b !== 0)) throw new Error('A sealed message with a bad length or padding.');
  return padded.slice(1, 1 + n);
};

// ---------------------------------------------------------------- what bridge.compact is given

const padded32 = (text: string): Uint8Array => {
  const b = new Uint8Array(32);
  b.set(te.encode(text));
  return b;
};

/**
 * bridge.compact's operatorCommitment(secret): persistentHash([pad(32, "bridge:operator:v1"), secret]). Computed with
 * compact-runtime as the compiled contract does (tests/bridgeops.test.ts checks it against the contract's own circuit).
 */
export const operatorCommitmentOf = (mintSecret: Uint8Array): Uint8Array =>
  persistentHash(new CompactTypeVector(2, new CompactTypeBytes(32)), [padded32('bridge:operator:v1'), mintSecret]);

/**
 * bridge.compact's cardanoAsset: SHA-256 of the Cardano unit (policy id and asset name bytes). ADA ("lovelace") has an
 * empty policy id and an empty name, so its id is SHA-256 of no bytes: no token's unit can give it.
 */
export const cardanoAssetId = (unitHex: string): Uint8Array => {
  if (isAda(unitHex)) return sha256(new Uint8Array(0));
  if (!/^[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}$/.test(unitHex)) {
    throw new Error(`A Cardano unit is a 56-hex-digit policy id and an asset name of at most 32 bytes, or ${LOVELACE} for ADA itself.`);
  }
  return sha256(Buffer.from(unitHex, 'hex'));
};

// ---------------------------------------------------------------- what the operator's cold side gives the hot side

/** bridge-operator.json: cold → hot, public. Everything the hot side needs to make the lock address and deploy the contract. */
export type OperatorPublic = {
  kind: 'bridge-operator';
  version: 1;
  /** Which bridge of this operator phrase (absent in files written before there were several: bridge 0). */
  bridgeIndex?: number;
  /** bridge.compact's constructor argument: the commitment to the mint secret. */
  operatorCommitmentHex: string;
  /** Destinations are sealed to this X25519 key. */
  encryptionPublicKeyHex: string;
  /** The lock address's cold share. */
  coldShareKeyHashHex: string;
};

export const operatorPublic = (keys: OperatorKeys, index = 0): OperatorPublic => ({
  kind: 'bridge-operator',
  version: 1,
  bridgeIndex: checkBridgeIndex(index),
  operatorCommitmentHex: Buffer.from(operatorCommitmentOf(keys.mintSecret)).toString('hex'),
  encryptionPublicKeyHex: Buffer.from(keys.encryptionPublicKey).toString('hex'),
  coldShareKeyHashHex: keys.coldShare.paymentKeyHashHex,
});

/** `v` if it is a bridge-operator file (version 1), else an error naming `what`. Untrusted input: it crossed from the cold machine. */
export const checkOperatorPublic = (v: unknown, what: string): OperatorPublic & { bridgeIndex: number } => {
  const op = v as OperatorPublic;
  if (op?.kind !== 'bridge-operator' || op.version !== 1 || !/^[0-9a-f]{64}$/.test(String(op.operatorCommitmentHex)) || !/^[0-9a-f]{64}$/.test(String(op.encryptionPublicKeyHex)) || !/^[0-9a-f]{56}$/.test(String(op.coldShareKeyHashHex))) {
    throw new Error(`${what} is not a bridge-operator entry (version 1) from cold:bridge-operator.`);
  }
  return { ...op, bridgeIndex: bridgeIndexOf(op) };
};

/** bridge-operators.json: cold → hot, public. One bridge-operator entry per bridge number, for bridge-discover. */
export type OperatorPublicList = { kind: 'bridge-operators'; version: 1; operators: OperatorPublic[] };

/** The entries of a bridge-operators file, checked: consecutive bridge numbers from the first, at most MAX_BRIDGE_INDEX + 1. */
export const checkOperatorPublicList = (v: unknown): (OperatorPublic & { bridgeIndex: number })[] => {
  const l = v as OperatorPublicList;
  if (l?.kind !== 'bridge-operators' || l.version !== 1 || !Array.isArray(l.operators) || l.operators.length === 0 || l.operators.length > MAX_BRIDGE_INDEX + 1) {
    throw new Error('Not a bridge-operators file (version 1) from cold:bridge-operator --count.');
  }
  const ops = l.operators.map((o, i) => checkOperatorPublic(o, `Entry ${i}`));
  ops.forEach((o, i) => {
    if (o.bridgeIndex !== ops[0]!.bridgeIndex + i) throw new Error('A bridge-operators file whose bridge numbers are not consecutive.');
  });
  return ops;
};

// ---------------------------------------------------------------- a lock's metadata

/** The metadata label a lock carries its sealed destination under. */
export const BRIDGE_METADATA_LABEL = 8545;

/** A lock's metadata: { v: 1, d: [the 128 sealed bytes as hex, in 64-character strings] }. */
export const lockMetadata = (sealed: Uint8Array): { v: number; d: string[] } => {
  if (sealed.length !== SEALED_LENGTH) throw new Error('A lock carries exactly one sealed message (128 bytes).');
  const h = Buffer.from(sealed).toString('hex');
  return { v: 1, d: [0, 64, 128, 192].map((i) => h.slice(i, i + 64)) };
};

/** The sealed destination from a lock's metadata as the chain API returns it (json_metadata of label 8545). */
export const sealedFromLockMetadata = (json: unknown): Uint8Array => {
  const m = json as { v?: unknown; d?: unknown };
  if (m?.v !== 1 || !Array.isArray(m.d) || !m.d.every((x) => typeof x === 'string')) throw new Error('Not a bridge lock (label 8545, version 1).');
  const h = (m.d as string[]).join('');
  if (!/^[0-9a-f]{256}$/.test(h)) throw new Error('A bridge lock whose sealed destination is not 128 bytes of hex.');
  return Uint8Array.from(Buffer.from(h, 'hex'));
};

/** What a lock seals: the recipient's Midnight shielded address, as its coin public key and encryption public key. */
export const destinationPayload = (coinPublicKeyHex: string, encryptionPublicKeyHex: string): Uint8Array => {
  if (!/^[0-9a-f]{64}$/.test(coinPublicKeyHex) || !/^[0-9a-f]{64}$/.test(encryptionPublicKeyHex)) throw new Error('A shielded address is two 32-byte keys.');
  return Uint8Array.from(Buffer.from(coinPublicKeyHex + encryptionPublicKeyHex, 'hex'));
};

export const destinationFromPayload = (payload: Uint8Array): { coinPublicKeyHex: string; encryptionPublicKeyHex: string } => {
  if (payload.length !== 64) throw new Error('A sealed destination that is not a shielded address (64 bytes).');
  const h = Buffer.from(payload).toString('hex');
  return { coinPublicKeyHex: h.slice(0, 64), encryptionPublicKeyHex: h.slice(64) };
};

// ---------------------------------------------------------------- the relay's scan

/** A lock the operator can mint for: one fixed size of the bridged token, with a sealed destination. */
export type PendingLock = { txHash: string; index: number; quantity: string; size: number; sealedHex: string; blockHeight: number; blockTime: number };
/** An output to the lock address that is not a valid lock (it cannot be minted; it waits for a manual decision). */
export type RejectedLock = { txHash: string; index: number; reason: string };
/** A valid lock fewer than the scan's depth blocks deep: not minted yet, only counted in the operator's books (G7). */
export type YoungLock = { txHash: string; index: number; quantity: string; depth: number };

/** bridge-pending.json: hot → cold, public. Every lock the address has received; the cold side skips those already minted. */
export type BridgePending = {
  kind: 'bridge-pending';
  version: 1;
  contractAddress: string;
  lockAddress: string;
  asset: string;
  scannedAt: string;
  tip: { height: number; slot: number };
  locks: PendingLock[];
  rejected: RejectedLock[];
  /** Since 2026-12-17; older scans have neither. The depth asked for, and the valid locks not that deep yet. */
  depth?: number;
  young?: YoungLock[];
};

/**
 * The locks in one transaction: its outputs to `lockAddress`, each checked to hold exactly one allowed size of `asset`
 * and nothing else but ADA, with the sealed destination under label 8545 (one per transaction). An ADA bridge: the
 * output holds lovelace alone, exactly one size of it.
 */
export const locksInTransaction = (
  tx: { txHash: string; blockHeight: number; blockTime: number },
  outputs: { address: string; output_index: number; amount: { unit: string; quantity: string }[] }[],
  metadata: { label: string; json_metadata: unknown }[],
  cfg: { lockAddress: string; asset: string; sizes: readonly string[] },
): { locks: PendingLock[]; rejected: RejectedLock[] } => {
  const locks: PendingLock[] = [];
  const rejected: RejectedLock[] = [];
  const toLock = outputs.filter((o) => o.address === cfg.lockAddress);
  if (toLock.length === 0) return { locks, rejected };
  let sealedHex: string | undefined;
  let metaProblem: string | undefined;
  try {
    const m = metadata.find((x) => x.label === String(BRIDGE_METADATA_LABEL));
    if (!m) throw new Error('no label 8545 metadata (no destination)');
    sealedHex = Buffer.from(sealedFromLockMetadata(m.json_metadata)).toString('hex');
  } catch (e) {
    metaProblem = e instanceof Error ? e.message : String(e);
  }
  if (toLock.length > 1) {
    for (const o of toLock) rejected.push({ txHash: tx.txHash, index: o.output_index, reason: 'more than one output to the lock address in one transaction' });
    return { locks, rejected };
  }
  const o = toLock[0]!;
  const has = o.amount.some((a) => a.unit === cfg.asset);
  const q = has ? bridgedIn(o.amount, cfg.asset).toString() : undefined;
  const size = q === undefined ? -1 : cfg.sizes.indexOf(q);
  const reason = metaProblem ?? (!onlyBridged(o.amount, cfg.asset)
    ? isAda(cfg.asset) ? 'it holds a token beside the ADA (an ADA bridge takes ADA alone)' : 'it holds other tokens than the bridged one'
    : q === undefined ? 'it holds none of the bridged token' : size < 0 ? `${q} units is not one of the sizes` : undefined);
  if (reason) rejected.push({ txHash: tx.txHash, index: o.output_index, reason });
  else locks.push({ txHash: tx.txHash, index: o.output_index, quantity: q!, size, sealedHex: sealedHex!, blockHeight: tx.blockHeight, blockTime: tx.blockTime });
  return { locks, rejected };
};

// ---------------------------------------------------------------- a bridge's registration

/**
 * The metadata label of a bridge's registration: a transaction from the bridge's own fee wallet (the hot share's key
 * address, so only the hot phrase can make one) back to itself, naming what bridge-config.json holds that the phrases
 * cannot give: the Cardano token, the Midnight contract and its token color, and the sizes. bridge-discover rebuilds the
 * config from it. It links nothing new: the fee wallet already pays every payout of the same lock address.
 */
export const REGISTRATION_METADATA_LABEL = 8547;

export type BridgeRegistration = {
  bridgeIndex: number;
  /** The lock script's hash (the lock address's payment credential): which lock address this is for. */
  lockScriptHashHex: string;
  /** The Cardano token, policy id and asset name hex; or "lovelace" for an ADA bridge. */
  asset: string;
  sizes: string[];
  /** Where the contract is (the registration itself is on the bridge's Cardano network). */
  midnightNetwork: MidnightBridgeNetwork;
  contractAddress: string;
  tokenColorHex: string;
};

const chunks = (h: string): string[] => Array.from({ length: Math.ceil(h.length / 64) }, (_, i) => h.slice(i * 64, i * 64 + 64));

/** A registration's metadata, every string within Cardano's 64 bytes: { v: 1, n, l, a: [asset hex parts], z: sizes, m, c, t }. */
export const registrationMetadata = (r: BridgeRegistration): { v: number; n: number; l: string; a: string[]; z: string[]; m: string; c: string; t: string } => {
  checkRegistration(r);
  return { v: 1, n: r.bridgeIndex, l: r.lockScriptHashHex, a: chunks(r.asset), z: [...r.sizes], m: r.midnightNetwork, c: r.contractAddress, t: r.tokenColorHex };
};

const checkRegistration = (r: BridgeRegistration): BridgeRegistration => {
  checkBridgeIndex(r.bridgeIndex);
  cardanoAssetId(r.asset);
  if (!/^[0-9a-f]{56}$/.test(r.lockScriptHashHex)) throw new Error('A registration names its lock script by a 28-byte hash.');
  checkSizes(r.sizes, r.asset);
  if (!MIDNIGHT_BRIDGE_NETWORKS.includes(r.midnightNetwork)) throw new Error('A registration names a contract on Midnight preview, preprod or mainnet.');
  if (!/^[0-9a-f]{64}$/.test(r.contractAddress) || !/^[0-9a-f]{64}$/.test(r.tokenColorHex)) throw new Error('A registration names a 32-byte contract address and token color.');
  return r;
};

/** The registration in a transaction's label-8547 metadata as the chain API returns it, or an error saying what is wrong. */
export const registrationFromMetadata = (json: unknown): BridgeRegistration => {
  const m = json as { v?: unknown; n?: unknown; l?: unknown; a?: unknown; z?: unknown; m?: unknown; c?: unknown; t?: unknown };
  const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every((y) => typeof y === 'string');
  if (m?.v !== 1 || typeof m.n !== 'number' || typeof m.l !== 'string' || !strings(m.a) || !strings(m.z) || typeof m.c !== 'string' || typeof m.t !== 'string') {
    throw new Error('Not a bridge registration (label 8547, version 1).');
  }
  return checkRegistration({ bridgeIndex: m.n, lockScriptHashHex: m.l, asset: m.a.join(''), sizes: m.z, midnightNetwork: m.m as MidnightBridgeNetwork, contractAddress: m.c, tokenColorHex: m.t });
};

/**
 * Why `r` cannot be bridge `index`'s registration, or undefined if it can. Only a transaction spending from the bridge's
 * own fee wallet counts (`fromFeeWallet`): anyone can send a transaction to an address with any metadata, so one that
 * merely arrives there proves nothing.
 */
export const registrationProblem = (r: BridgeRegistration, index: number, lockScriptHashHex: string, fromFeeWallet: boolean): string | undefined =>
  !fromFeeWallet
    ? 'not sent from the fee wallet (anyone can send to it)'
    : r.bridgeIndex !== index
      ? `it names bridge ${r.bridgeIndex}, not ${index}`
      : r.lockScriptHashHex !== lockScriptHashHex
        ? 'it names another lock address'
        : undefined;

/** bridge-config.json, as hot:bridge-config and wnight-cli bridge-deploy write it together; bridge-discover rebuilds it. */
export const bridgeConfigOf = (
  op: OperatorPublic & { bridgeIndex: number },
  hotShareKeyHashHex: string,
  lock: { address: string; scriptHex: string },
  asset: string,
  sizes: readonly string[],
  midnight: { contractAddress: string; tokenColorHex: string; deployedAt?: string } | null,
  /** Preprod and preview unless given (bridgenet.ts checks the pair). */
  nets: Pick<BridgeNetworks, 'cardano' | 'midnight'> = { cardano: 'preprod', midnight: 'preview' },
) => ({
  kind: 'bridge-config' as const,
  version: 1 as const,
  bridgeIndex: op.bridgeIndex,
  cardano: { network: nets.cardano, asset, lockAddress: lock.address, lockScriptHex: lock.scriptHex, hotShareKeyHashHex, coldShareKeyHashHex: op.coldShareKeyHashHex },
  midnight: midnight ? { network: nets.midnight, ...midnight } : { network: nets.midnight, contractAddress: null as string | null },
  operator: { commitmentHex: op.operatorCommitmentHex, encryptionPublicKeyHex: op.encryptionPublicKeyHex },
  cardanoAssetIdHex: Buffer.from(cardanoAssetId(asset)).toString('hex'),
  sizes: checkSizes(sizes, asset),
});
