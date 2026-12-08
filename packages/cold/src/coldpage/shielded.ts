// The cold page's shielded parts, without the page: shielded addresses, reading what crossed from the hot machine,
// the NIGHT inputs of a wrap, and the checks on each finished transaction. The heavy parts are shared with the Node
// scripts: coldshielded.ts (send), coldcontract.ts and wnightfiles.ts (wrap, redeem). The ledger is passed in (`L`), so
// nothing here imports WebAssembly at run time and the tests run it under Node with the real ledger.
import { bech32m } from '@scure/base';
import type * as LedgerV9 from '@midnightntwrk/ledger-v9';
import { fromHex, toHex } from '../hex.js';
import { decodeFramesWeb, payloadDigest } from '../mqr-web.js';
import { DEFAULT_MAX_OUTPUT_BYTES } from '../mqr-core.js';
import type { SnapshotInfo } from '../snapshot.js';
import { NIGHT } from '../txinfo.js';
import { CONTRACT_FEED_KIND } from '../contractfeed.js';
import { FEED_KIND } from '../zswapfeed.js';
import { type ColdKeys, type NetworkName, wholeSeconds } from './core.js';

export type Ledger = typeof LedgerV9;

// ---------- Shielded addresses ----------
// 64 bytes, the coin public key then the encryption public key, in Bech32m under "mn_shield-addr_<network>" (mainnet:
// "mn_shield-addr"). The SDK's ShieldedAddress codec written out; tests-sdk compares the two.

export type ShieldedRecipient = { coinPublicKey: string; encryptionPublicKey: string };
const shieldedPrefix = (network: NetworkName): string => (network === 'mainnet' ? 'mn_shield-addr' : `mn_shield-addr_${network}`);

export const encodeShieldedAddress = (network: NetworkName, r: ShieldedRecipient): string => {
  const bytes = new Uint8Array([...fromHex(r.coinPublicKey), ...fromHex(r.encryptionPublicKey)]);
  if (bytes.length !== 64) throw new Error('A shielded address is 64 bytes.');
  return bech32m.encode(shieldedPrefix(network), bech32m.toWords(bytes), false);
};

export const decodeShieldedAddress = (network: NetworkName, text: string): ShieldedRecipient => {
  let decoded: { prefix: string; bytes: Uint8Array };
  try {
    decoded = bech32m.decodeToBytes(text.trim(), false);
  } catch {
    throw new Error('The recipient is not a valid Midnight address (wrong characters or checksum). Check every character.');
  }
  const [mn, type, net = 'mainnet', ...rest] = decoded.prefix.split('_');
  if (mn !== 'mn' || rest.length > 0) throw new Error('The recipient is not a Midnight address (it does not start with "mn_").');
  if (type !== 'shield-addr') {
    throw new Error(`The recipient is a "${type}" address. A shielded send needs a shielded address (mn_shield-addr...).`);
  }
  if (net !== network) throw new Error(`The recipient is a ${net} address, but this page is set to ${network}.`);
  if (decoded.bytes.length !== 64) throw new Error('The recipient address has the wrong length.');
  return { coinPublicKey: toHex(decoded.bytes.subarray(0, 32)), encryptionPublicKey: toHex(decoded.bytes.subarray(32)) };
};

// ---------- What crossed from the hot machine ----------

export type InputKind = 'snapshot' | 'zswap' | 'contract';
export const INPUT_NAMES: Record<InputKind, string> = { snapshot: 'snapshot', zswap: 'zswap feed', contract: 'contract feed' };
/** The MQR1 kind hot side tools send each input as (qr-send <kind> <file>; the hot page uses the same). */
export const MQR_KINDS: Record<string, InputKind> = { snapshot: 'snapshot', zswapfeed: 'zswap', contractfeed: 'contract' };
const MAX_INPUT_BYTES = Math.max(DEFAULT_MAX_OUTPUT_BYTES, 8 * 1024 * 1024);

/**
 * Text from a file, a paste or QR frames, to one of the three inputs: MQR1 frames are joined and checked first, then
 * the JSON says what it is. Only the kind is decided here; each input's own checks run when it is used.
 */
export const identifyInput = (text: string): { kind: InputKind; json: string; note: string } => {
  if (text.length > 2 * MAX_INPUT_BYTES) throw new Error('The text is too large for anything this page reads.');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  let json = text;
  let note = `SHA-256 of this text: ${payloadDigest(new TextEncoder().encode(text))}...  (for a loaded file, the start of what sha256sum prints for it on the hot machine)`;
  let framed: InputKind | undefined;
  if (lines.length > 0 && lines.every((l) => l.startsWith('MQR1:'))) {
    const d = decodeFramesWeb(lines, MAX_INPUT_BYTES);
    framed = MQR_KINDS[d.kind];
    if (!framed) throw new Error(`These frames carry "${d.kind}", which this page does not read (it reads snapshot, zswapfeed and contractfeed).`);
    json = new TextDecoder('utf-8', { fatal: true }).decode(d.payload);
    note = `Joined ${d.total} MQR1 frame(s), session ${d.session}; checksum correct. SHA-256: ${payloadDigest(d.payload)}...  (the hot side printed the same value; compare them)`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('This is not JSON, nor MQR1 frames of it: not a snapshot or a feed.');
  }
  const o = (parsed ?? {}) as Record<string, unknown>;
  const kind: InputKind | undefined =
    o.kind === FEED_KIND ? 'zswap' : o.kind === CONTRACT_FEED_KIND ? 'contract' : o.kind === undefined && 'publicKey' in o && 'state' in o ? 'snapshot' : undefined;
  if (!kind) throw new Error('This JSON is not a snapshot (hot-watch), a zswap feed (hot-zswap-feed) or a contract feed (hot-contract-feed).');
  if (framed && framed !== kind) throw new Error(`The frames say "${framed}" but the content is a ${INPUT_NAMES[kind]}.`);
  return { kind, json, note };
};

// ---------- Wrap: the NIGHT that goes into the contract ----------

export type NightCoin = { intentHash: string; outputNo: number; type: string; value: bigint };
export type NightPlan = { amount: bigint; inputs: NightCoin[]; change: bigint };

/** The same rule as the wallet SDK's balancer (and planTransfer for an unshielded transfer): smallest NIGHT coins first until the amount is covered. */
export const planNight = (info: Pick<SnapshotInfo, 'utxos'>, amount: bigint): NightPlan => {
  if (amount <= 0n) throw new Error('The amount must be positive.');
  const coins = info.utxos.filter((u) => u.type === NIGHT).sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
  const available = coins.reduce((s, c) => s + c.value, 0n);
  if (amount > available) throw new Error(`The snapshot holds ${available} STAR of NIGHT, less than ${amount}.`);
  const inputs: NightCoin[] = [];
  let total = 0n;
  for (const c of coins) {
    if (total >= amount) break;
    inputs.push(c);
    total += c.value;
  }
  return { amount, inputs, change: total - amount };
};

type Unbound = LedgerV9.Transaction<LedgerV9.SignatureEnabled, LedgerV9.Proofish, LedgerV9.PreBinding>;

/**
 * Add the wrap's NIGHT inputs (and change back to this wallet) to the call's own intent, in its guaranteed part, and
 * sign them: what the wallet SDK's balanceUnboundTransaction, signRecipe and finalizeRecipe do in cold-deposit, written
 * out with the ledger (tests-sdk compares the two). Works on the proven, unbound transaction; binding comes after.
 */
export const addNightInputs = <T extends Unbound>(L: Ledger, tx: T, plan: NightPlan, keys: ColdKeys): T => {
  const segments = [...(tx.intents?.keys() ?? [])];
  if (segments.length !== 1) throw new Error(`Expected the call's one intent, found ${segments.length}.`);
  const segment = segments[0]!;
  const intent = tx.intents!.get(segment)!;
  if (intent.guaranteedUnshieldedOffer !== undefined || intent.fallibleUnshieldedOffer !== undefined) {
    throw new Error('The call already has an unshielded part; a wrap has none before its NIGHT inputs are added.');
  }
  const inputs = plan.inputs.map((c) => ({ value: c.value, type: c.type, intentHash: c.intentHash, outputNo: c.outputNo, owner: keys.publicKey }));
  const outputs = plan.change > 0n ? [{ owner: keys.addressHex, type: NIGHT, value: plan.change }] : [];
  intent.guaranteedUnshieldedOffer = L.UnshieldedOffer.new(inputs as never, outputs as never, []);
  tx.intents = tx.intents!.set(segment, intent);
  const signed = tx.intents!.get(segment)!;
  const data = signed.signatureData(segment);
  const signature = L.signData({ tag: 'schnorr', value: keys.secretHex } as never, data);
  if (!L.verifySignature(keys.publicKey, data, signature)) throw new Error('The new signature does not verify against the wallet\'s own key.');
  signed.guaranteedUnshieldedOffer = signed.guaranteedUnshieldedOffer!.addSignatures(inputs.map(() => new L.SignatureEnabled(signature)) as never);
  tx.intents = tx.intents!.set(segment, signed);
  return tx;
};

// ---------- Checks on the finished transaction ----------
// Each runs on the very bytes that leave the page, after checkFinalWith (proofs, signatures, shielded deltas). They
// refuse anything the flow does not put there.

type Finalized = LedgerV9.FinalizedTransaction;
const fail = (what: string): never => {
  throw new Error(`The built transaction is not the planned one: ${what}. Nothing was shown or saved; do not use it.`);
};
const oneIntent = (tx: Finalized, ttl: Date) => {
  const intents = [...(tx.intents?.entries() ?? [])];
  if (intents.length !== 1) fail(`it has ${intents.length} intents instead of one`);
  const [segment, intent] = intents[0]!;
  if (intent.dustActions !== undefined) fail('it contains a DUST action');
  if (intent.binding.instance !== 'binding') fail('it is not bound');
  if (intent.ttl.getTime() !== wholeSeconds(ttl).getTime()) fail('its expiry time differs');
  if (intent.fallibleUnshieldedOffer !== undefined) fail('it has a fallible unshielded part');
  return { segment, intent };
};
const shielded = (tx: Finalized, want: { inputs: number; outputs: number; transients: number }): void => {
  if (tx.rewards !== undefined) fail('it claims rewards');
  if (tx.fallibleOffer !== undefined && tx.fallibleOffer.size > 0) fail('it has a fallible shielded part');
  const g = tx.guaranteedOffer;
  const got = { inputs: g?.inputs.length ?? 0, outputs: g?.outputs.length ?? 0, transients: g?.transients.length ?? 0 };
  if (got.inputs !== want.inputs || got.outputs !== want.outputs || got.transients !== want.transients) {
    fail(`its shielded part has ${got.inputs} spend(s), ${got.outputs} output(s), ${got.transients} transient(s); expected ${want.inputs}, ${want.outputs}, ${want.transients}`);
  }
};
const theCall = (intent: { actions: readonly unknown[] }, address: string, entryPoint: string): void => {
  if (intent.actions.length !== 1) fail(`it has ${intent.actions.length} contract actions instead of one`);
  const a = intent.actions[0] as { address?: unknown; entryPoint?: unknown };
  const ep = a.entryPoint instanceof Uint8Array ? new TextDecoder().decode(a.entryPoint) : String(a.entryPoint);
  if (a.address !== address || ep !== entryPoint) fail(`it calls ${String(a.entryPoint)} at ${String(a.address)}, not wnight ${entryPoint}`);
};

/** A shielded send: the planned spends, the recipient's output and any change; no call, nothing unshielded. */
export const verifySend = (tx: Finalized, want: { inputs: number; change: bigint; ttl: Date }): void => {
  const { intent } = oneIntent(tx, want.ttl);
  if (intent.actions.length > 0) fail('it contains a contract action');
  if (intent.guaranteedUnshieldedOffer !== undefined) fail('it has an unshielded part');
  shielded(tx, { inputs: want.inputs, outputs: want.change > 0n ? 2 : 1, transients: 0 });
};

/** A wrap: one deposit call, the minted coin, and exactly the planned NIGHT coins in, signed, with change back. */
export const verifyDeposit = (
  L: Ledger,
  tx: Finalized,
  want: { address: string; plan: NightPlan; keys: ColdKeys; ttl: Date },
): void => {
  const { segment, intent } = oneIntent(tx, want.ttl);
  theCall(intent, want.address, 'deposit');
  shielded(tx, { inputs: 0, outputs: 1, transients: 0 });
  const offer = intent.guaranteedUnshieldedOffer ?? fail('its NIGHT inputs are missing');
  const key = (c: { intentHash: string; outputNo: number }) => `${c.intentHash.toLowerCase()}:${c.outputNo}`;
  const planned = new Map(want.plan.inputs.map((c) => [key(c), c]));
  if (offer.inputs.length !== planned.size) fail('the number of NIGHT coins spent differs');
  for (const i of offer.inputs) {
    const p = planned.get(key(i));
    if (!p || i.type !== NIGHT || i.value !== p.value) fail('it spends a coin that was not planned');
    if (i.owner.tag !== want.keys.publicKey.tag || i.owner.value !== want.keys.publicKey.value) fail('a coin is spent with another key');
    planned.delete(key(i));
  }
  const outs = offer.outputs.map((o) => `${o.owner}:${o.type}:${o.value}`);
  const wantOuts = want.plan.change > 0n ? [`${want.keys.addressHex}:${NIGHT}:${want.plan.change}`] : [];
  if (outs.length !== wantOuts.length || outs.some((o, i) => o !== wantOuts[i])) fail('its NIGHT change differs from the plan');
  if (offer.signatures.length !== offer.inputs.length) fail('a signature is missing');
  const data = intent.signatureData(segment);
  for (const s of offer.signatures) if (s.instance !== 'signature' || !L.verifySignature(want.keys.publicKey, data, s.value)) fail('a signature does not verify');
};

/** A redeem: one redeem call, the planned wNIGHT spends, the burn (and change), and exactly the NIGHT payout planned. */
export const verifyRedeem = (
  tx: Finalized,
  want: { address: string; inputs: number; change: bigint; recipientHex: string; amount: bigint; ttl: Date },
): void => {
  const { intent } = oneIntent(tx, want.ttl);
  theCall(intent, want.address, 'redeem');
  // The contract's fresh coin is a transient (made and spent here); its burn is an output; change is another.
  shielded(tx, { inputs: want.inputs, outputs: want.change > 0n ? 2 : 1, transients: 1 });
  const offer = intent.guaranteedUnshieldedOffer ?? fail('the NIGHT payout is missing');
  if (offer.inputs.length > 0) fail('it spends unshielded coins');
  const outs = offer.outputs.map((o) => `${o.owner}:${o.type}:${o.value}`);
  if (outs.length !== 1 || outs[0] !== `${want.recipientHex}:${NIGHT}:${want.amount}`) fail('the NIGHT payout differs from the plan');
};
