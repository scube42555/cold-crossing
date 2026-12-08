// What sponsor-submit shows for a transaction that calls a contract (cold-deposit, cold-redeem): which call, on which
// contract, and what moves. describePlan in txinfo.ts is for plain transfers, where unshielded inputs and outputs must
// balance; a wnight call does not (a deposit's NIGHT goes into the contract, a redeem's comes out of it), and the cold
// page shares txinfo.ts, so this lives on the hot side only. Address conversion is passed in, as in txinfo.ts.
import { type SnapshotLike, type TxDetails, NIGHT, amountText } from './txinfo.js';
import { localStamp } from './timefmt.js';
import { BRIDGE_PINS } from './bridgepins.js';
import { pinnedBridgeIndex } from './bridgecontracts.js';
import { NETWORK } from './config.js';

export type CallInfo = { address: string; entryPoint: string };

type ActionLike = { address?: unknown; entryPoint?: unknown };
type TxWithActions = { intents?: ReadonlyMap<number, { actions?: readonly unknown[] }> };

/** The contract calls in a decoded transaction: address and entry point (a deploy or maintenance action has neither). */
export const readCalls = (tx: TxWithActions): CallInfo[] => {
  const calls: CallInfo[] = [];
  for (const intent of tx.intents?.values() ?? []) {
    for (const a of intent.actions ?? []) {
      const { address, entryPoint } = a as ActionLike;
      const ep = entryPoint instanceof Uint8Array ? new TextDecoder().decode(entryPoint) : entryPoint;
      calls.push({ address: typeof address === 'string' ? address : '(not a call)', entryPoint: typeof ep === 'string' ? ep : '(unknown)' });
    }
  }
  return calls;
};

const short = (a: string) => `${a.slice(0, 8)}...${a.slice(-8)}`;
const shortCoin = (hash: string | undefined, outputNo: number | undefined): string =>
  hash === undefined ? '(id unknown)' : `${hash.slice(0, 8)}...:${outputNo ?? '?'}`;

/**
 * The plan for a wnight call. `wnight` is the pinned contract address for this network. Anything else (another
 * contract, another entry point, more than one call) gets a warning naming what it is.
 */
export const describeContractPlan = (
  d: TxDetails,
  calls: readonly CallInfo[],
  shielded: { spends: number; outputs: number },
  wnight: string | undefined,
  snap?: SnapshotLike,
  now: Date = new Date(),
): string[] => {
  const lines: string[] = [];
  for (const c of calls) {
    const known = wnight !== undefined && c.address === wnight;
    const bridgeIndex = pinnedBridgeIndex(NETWORK, c.address);
    const isBridge = bridgeIndex !== undefined;
    lines.push(`Call:     ${known ? 'wnight' : isBridge ? 'bridge' : 'contract'} ${c.entryPoint}, at ${c.address}${known ? '  (the pinned wnight contract)' : isBridge ? `  (pinned bridge ${bridgeIndex})` : ''}`);
    if (isBridge) {
      if (!(BRIDGE_PINS.circuits as readonly string[]).includes(String(c.entryPoint))) lines.push(`WARNING:  the bridge has no entry point ${c.entryPoint}.`);
      if (c.entryPoint === 'mint') lines.push('Mints:    the bridged token as a shielded coin to the destination sealed in its Cardano lock (the cold machine showed it)');
      if (c.entryPoint === 'burn') lines.push('Burns:    the bridged token from the cold wallet (shielded; the cold machine showed the amount); the operator pays it out on Cardano preprod');
      if (c.entryPoint === 'markPaid') lines.push('Marks:    a burn as paid out on Cardano preprod');
    } else if (!known) lines.push('WARNING:  this is not a pinned contract (wnight or the bridge). Submit only if you built this call yourself on purpose.');
    else if (c.entryPoint !== 'deposit' && c.entryPoint !== 'redeem') lines.push(`WARNING:  wnight has no entry point ${c.entryPoint}.`);
  }
  if (calls.length !== 1) lines.push(`WARNING:  ${calls.length} contract calls; the cold scripts make exactly one.`);

  // Per token: what the senders put in, minus what comes back to them; what goes to others.
  const senders = [...new Set(d.inputs.map((i) => i.address))];
  const net = new Map<string, bigint>();
  for (const i of d.inputs) net.set(i.type, (net.get(i.type) ?? 0n) + i.value);
  for (const o of d.outputs) if (senders.includes(o.address)) net.set(o.type, (net.get(o.type) ?? 0n) - o.value);
  const toOthers = d.outputs.filter((o) => !senders.includes(o.address));
  const paidOut = new Map<string, bigint>();
  for (const o of toOthers) paidOut.set(o.type, (paidOut.get(o.type) ?? 0n) + o.value);

  if (d.inputs.length > 0) {
    lines.push(`From:     ${senders.join(', ')}`);
    for (const i of d.inputs) lines.push(`            [spent]  ${amountText(i.type, i.value)}  ${shortCoin(i.intentHash, i.outputNo)}`);
    for (const o of d.outputs.filter((x) => senders.includes(x.address))) lines.push(`Change:   ${o.address}  ${amountText(o.type, o.value)}`);
  }
  // Into the contract: what the senders put in and did not get back or pay to others.
  for (const [type, v] of net) {
    const locked = v - (paidOut.get(type) ?? 0n);
    if (locked > 0n) lines.push(`Locks:    ${amountText(type, locked)} in the contract`);
  }
  if (calls.some((c) => c.entryPoint === 'deposit') && shielded.outputs > 0) {
    const locked = (net.get(NIGHT) ?? 0n) - (paidOut.get(NIGHT) ?? 0n);
    lines.push(`Mints:    ${locked > 0n ? `${amountText(NIGHT, locked).replace(/NIGHT/g, 'wNIGHT').replace(/STAR/, 'units')} ` : ''}as a shielded coin to the cold wallet (encrypted; the cold machine showed it)`);
  }
  if (calls.some((c) => c.entryPoint === 'redeem') && shielded.spends > 0) {
    lines.push(`Burns:    wNIGHT from the cold wallet: ${shielded.spends} coin(s) spent, shielded (the cold machine showed the amount)`);
  }
  for (const o of toOthers) lines.push(`Pays:     ${o.address}  ${amountText(o.type, o.value)}${d.inputs.length === 0 ? ', from the contract' : ''}`);

  // The From wallet's balance after, when the snapshot is for it and holds every coin spent.
  if (snap && senders.length === 1 && senders[0] === snap.address) {
    const known = d.inputs.every((i) => snap.utxos.some((u) => u.intentHash === i.intentHash && u.outputNo === i.outputNo));
    if (known) {
      const after = [...net].map(([type, v]) => amountText(type, (snap.available.get(type) ?? 0n) - v)).join('; ');
      lines.push(`After:    ${after}  (the From wallet, from the snapshot file; the fee is paid in DUST)`);
    } else lines.push('Note:     the snapshot file does not hold every coin this spends: stale or for another wallet; no balance shown.');
  }
  if (d.outputs.some((o) => o.section === 'fallible')) lines.push('WARNING:  part of it sits in the fallible section; cold-deposit and cold-redeem put everything in the guaranteed one.');
  if (d.expires) {
    const minutes = Math.round((d.expires.getTime() - now.getTime()) / 60_000);
    lines.push(`Expires:  ${localStamp(d.expires)}  (${minutes > 0 ? `in ${minutes} min` : 'already expired'})`);
  }
  lines.push('(The fee is paid in DUST by this sponsor wallet. The contract proof is checked by the node.)');
  return lines;
};
