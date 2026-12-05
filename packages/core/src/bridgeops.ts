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
import { type CSL, CARDANO_NETWORK_ID, deriveCardanoAccount } from './cardano.js';

const te = new TextEncoder();
const label = (purpose: string): Uint8Array => te.encode(`cold-crossing bridge v1: ${purpose}`);

/** 32 bytes for `purpose` from the phrase's BIP-39 seed. */
const derive = (seed: Uint8Array, purpose: string): Uint8Array => hkdf(sha256, seed, te.encode('cold-crossing bridge operator'), label(purpose), 32);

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

/** The operator's keys from the operator recovery phrase (cold machine only). */
export const deriveOperatorKeys = (csl: CSL, phrase: string): OperatorKeys => {
  const seed = mnemonicToSeedSync(phrase, '');
  const encryptionSecret = derive(seed, 'x25519 encryption key');
  return {
    mintSecret: derive(seed, 'mint secret'),
    lockSalt: derive(seed, 'lock key salt'),
    encryptionSecret,
    encryptionPublicKey: x25519.getPublicKey(encryptionSecret),
    coldShare: deriveCardanoAccount(csl, mnemonicToEntropy(phrase, wordlist)),
  };
};

/** The hot share of the lock address, from the second (hot) phrase. */
export const deriveHotShare = (csl: CSL, phrase: string) => deriveCardanoAccount(csl, mnemonicToEntropy(phrase, wordlist));

// ---------------------------------------------------------------- the Cardano lock address

/** The lock address's script: both shares must sign. Its hash is the address's payment credential (no stake part). */
export const lockScript = (csl: CSL, hotKeyHashHex: string, coldKeyHashHex: string) => {
  if (hotKeyHashHex === coldKeyHashHex) throw new Error('The hot and cold shares are the same key: they must come from two different phrases.');
  const scripts = csl.NativeScripts.new();
  for (const h of [hotKeyHashHex, coldKeyHashHex]) scripts.add(csl.NativeScript.new_script_pubkey(csl.ScriptPubkey.new(csl.Ed25519KeyHash.from_hex(h))));
  const script = csl.NativeScript.new_script_all(csl.ScriptAll.new(scripts));
  const address = csl.EnterpriseAddress.new(CARDANO_NETWORK_ID, csl.Credential.from_scripthash(script.hash())).to_address().to_bech32('addr_test');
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

/** bridge.compact's cardanoAsset: SHA-256 of the Cardano unit (policy id and asset name bytes). */
export const cardanoAssetId = (unitHex: string): Uint8Array => {
  if (!/^[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}$/.test(unitHex)) throw new Error('A Cardano unit is a 56-hex-digit policy id and an asset name of at most 32 bytes.');
  return sha256(Buffer.from(unitHex, 'hex'));
};

// ---------------------------------------------------------------- what the operator's cold side gives the hot side

/** bridge-operator.json: cold → hot, public. Everything the hot side needs to make the lock address and deploy the contract. */
export type OperatorPublic = {
  kind: 'bridge-operator';
  version: 1;
  /** bridge.compact's constructor argument: the commitment to the mint secret. */
  operatorCommitmentHex: string;
  /** Destinations are sealed to this X25519 key. */
  encryptionPublicKeyHex: string;
  /** The lock address's cold share. */
  coldShareKeyHashHex: string;
};

export const operatorPublic = (keys: OperatorKeys): OperatorPublic => ({
  kind: 'bridge-operator',
  version: 1,
  operatorCommitmentHex: Buffer.from(operatorCommitmentOf(keys.mintSecret)).toString('hex'),
  encryptionPublicKeyHex: Buffer.from(keys.encryptionPublicKey).toString('hex'),
  coldShareKeyHashHex: keys.coldShare.paymentKeyHashHex,
});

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
};

/**
 * The locks in one transaction: its outputs to `lockAddress`, each checked to hold exactly one allowed size of `asset`
 * and nothing else but ADA, with the sealed destination under label 8545 (one per transaction).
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
  const others = o.amount.filter((a) => a.unit !== 'lovelace' && a.unit !== cfg.asset);
  const q = o.amount.find((a) => a.unit === cfg.asset)?.quantity;
  const size = q === undefined ? -1 : cfg.sizes.indexOf(q);
  const reason = metaProblem ?? (others.length > 0 ? 'it holds other tokens than the bridged one' : q === undefined ? 'it holds none of the bridged token' : size < 0 ? `${q} units is not one of the sizes` : undefined);
  if (reason) rejected.push({ txHash: tx.txHash, index: o.output_index, reason });
  else locks.push({ txHash: tx.txHash, index: o.output_index, quantity: q!, size, sealedHex: sealedHex!, blockHeight: tx.blockHeight, blockTime: tx.blockTime });
  return { locks, rejected };
};
