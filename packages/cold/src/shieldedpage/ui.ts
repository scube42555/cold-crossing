// The cold shielded page's controller: send shielded, wrap NIGHT into wNIGHT, redeem wNIGHT. Everything that arrives
// from outside (files, pasted text) is shown with textContent only; innerHTML is used for QR codes drawn from our own
// data and nothing else. Bundled into dist/cold-shielded-page.html by scripts/build-cold-shielded-page.mjs, as an ES
// module whose imports below have already started their WebAssembly when this code runs. It never runs under Node.
import type * as LedgerV9 from '@midnightntwrk/ledger-v9';
import qrcode from 'qrcode-generator';
import { sha256 } from '@noble/hashes/sha2.js';
import * as L from 'virtual:started-ledger-v9';
import * as Z2 from 'virtual:started-zkir-v2';
import * as Z3 from 'virtual:started-zkir-v3';
import * as R from '@midnight-ntwrk/compact-runtime';
import { Contract, pureCircuits } from 'virtual:wnight-contract';
import { toHex } from '../hex.js';
import { encodeFramesWeb, payloadDigest } from '../mqr-web.js';
import type { SnapshotInfo } from '../snapshot.js';
import { elapsed, localStamp } from '../timefmt.js';
import { NIGHT, amountText, formatNight } from '../txinfo.js';
import { type Feed, assertFeedFor, feedDeadline, inspectFeed } from '../zswapfeed.js';
import { type NetworkName, TX_HEX_RE, checkSnapshot, decodeAddress, encodeAddress, isNetwork, parseAmount, wholeSeconds } from '../coldpage/core.js';
import {
  type Coin,
  type Rebuilt,
  type SpendPlan,
  acceptKeyFiles,
  balancesOf,
  buildShieldedTransfer,
  diskName,
  missingKeyFiles,
  planSpend,
  proveAndCheck,
  rebuildFromFeed,
  spendTtl,
} from '../coldshielded.js';
import { type CompiledContract, buildContractCall } from '../coldcontract.js';
import { type CheckedFeed, acceptWnightFiles, checkFinalWith, contractStatesFrom, wnightKeyMaterial, wnightProvingProvider } from '../wnightfiles.js';
import {
  INPUT_NAMES,
  type NightPlan,
  type ShieldedRecipient,
  addNightInputs,
  decodeShieldedAddress,
  identifyInput,
  planNight,
  verifyDeposit,
  verifyRedeem,
  verifySend,
} from './core.js';
import { type ShieldedColdKeys, deriveShieldedColdKeys, withZswapKeys } from './keys.js';

type Ledger = typeof LedgerV9;
const LL = L as unknown as Ledger;
const finalized = (b: Uint8Array): LedgerV9.FinalizedTransaction =>
  LL.Transaction.deserialize('signature', 'proof', 'binding', b) as unknown as LedgerV9.FinalizedTransaction;

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`Page element #${id} is missing.`);
  return e as T;
};
const input = (id: string) => $<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(id);
const button = (id: string) => $<HTMLButtonElement>(id);
const show = (e: HTMLElement, on: boolean): void => {
  e.hidden = !on;
};
const setErr = (id: string, msg: string): void => {
  $(id).textContent = msg;
  show($(id), msg !== '');
};
const unlock = (id: string, on: boolean): void => {
  $(id).classList.toggle('locked', !on);
};
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const el = (tag: string, text?: string, cls?: string): HTMLElement => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};
const kvRows = (dl: HTMLElement, rows: [string, string][]): void => {
  dl.replaceChildren();
  for (const [k, v] of rows) dl.append(el('dt', k), el('dd', v));
};
const checks = (id: string, items: [string, string][]): void => {
  $(id).replaceChildren(...items.map(([cls, text]) => el('li', text, cls)));
};
const short = (h: string): string => `${h.slice(0, 8)}…${h.slice(-8)}`;
const sha256hex = (b: Uint8Array): string => toHex(sha256(b));
/** Let the browser draw what was just put on the page before a long, blocking step. */
const paint = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));

// ---------------------------------------------------------------- state

type Flow = 'send' | 'wrap' | 'redeem';
const contract = new Contract({}) as CompiledContract;
let network: NetworkName = 'preprod';
let keys: ShieldedColdKeys | undefined;
const zswapFiles = new Map<string, Uint8Array>();
const wnightFiles = new Map<string, Uint8Array>();
let zfeed: { feed: Feed; rebuilt: Rebuilt; coins: Coin[] } | undefined;
let cfeed: CheckedFeed | undefined;
let snapshot: SnapshotInfo | undefined;
type Reviewed =
  | { flow: 'send'; plan: SpendPlan; recipient: ShieldedRecipient; recipientText: string; ttl: Date }
  | { flow: 'wrap'; plan: NightPlan; ttlMinutes: number; color: string }
  | { flow: 'redeem'; plan: SpendPlan; recipientHex: string; recipientText: string; ttl: Date; color: string };
let reviewed: Reviewed | undefined;
let builtFromTheseInputs = false;

const wnightColor = (): string | undefined => (cfeed ? R.rawTokenType(pureCircuits.wnightDomain(), cfeed.states.address) : undefined);
const tokenLabel = (type: string): string => (type === wnightColor() ? `wNIGHT (${short(type)})` : type === NIGHT ? 'NIGHT' : `token ${short(type)}`);

if (navigator.onLine) show($('online'), true);
window.addEventListener('online', () => show($('online'), true));
(window as unknown as { __shieldedReady: boolean }).__shieldedReady = true;
show($('loading'), false);
button('derive').disabled = false;

// ---------------------------------------------------------------- QR display (as in the cold page)

const svgOf = (text: string): string => {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const n: number = qr.getModuleCount();
  const quiet = 4;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
  const size = n + 2 * quiet;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">` +
    `<rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`
  );
};
let qrTimer: number | undefined;
const stopQr = (box: HTMLElement): void => {
  if (qrTimer !== undefined) window.clearInterval(qrTimer);
  qrTimer = undefined;
  box.replaceChildren();
};
const showQr = (box: HTMLElement, kind: string, text: string, label: string): void => {
  stopQr(box);
  const payload = new TextEncoder().encode(text);
  const { frames, session } = encodeFramesWeb(kind, payload, crypto.getRandomValues(new Uint8Array(3)));
  const svgs = frames.map(svgOf);
  const wrap = el('div', undefined, 'qrbox');
  const qr = el('div', undefined, 'qr');
  const meta = el('div', undefined, 'qrmeta');
  const status = el('p');
  meta.append(
    status,
    el('p', `${label}: MQR1 kind "${kind}", session ${session}. Receive it on the hot machine with the hot page, receiver.html or qr_scan.py.`),
    el('p', `SHA-256: ${payloadDigest(payload)}...  (the hot side prints the same value; compare them)`, 'digest'),
  );
  wrap.append(qr, meta);
  box.append(wrap);
  let i = 0;
  const draw = (): void => {
    qr.innerHTML = svgs[i]!;
    status.textContent = `Frame ${i + 1} of ${frames.length}`;
  };
  draw();
  if (frames.length > 1) {
    qrTimer = window.setInterval(() => {
      i = (i + 1) % frames.length;
      draw();
    }, 700);
  }
};
const downloadLink = (a: HTMLAnchorElement, text: string): void => {
  if (a.href.startsWith('blob:')) URL.revokeObjectURL(a.href);
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
};

// ---------------------------------------------------------------- reset

/** Forget from step `n` on: 1 = keys (and every input read with them), 3 = inputs, 4 = the plan, 6 = the result. */
const resetFrom = (n: number): void => {
  if (n <= 1) {
    if (keys) keys.shieldedSeed.fill(0);
    keys = undefined;
    show($('keysOut'), false);
    for (const s of ['s2', 's3']) unlock(s, false);
    for (const b of ['keyFilesBtn', 'inFilesBtn', 'inCheck']) button(b).disabled = true;
  }
  if (n <= 3) {
    zfeed = undefined;
    cfeed = undefined;
    snapshot = undefined;
    builtFromTheseInputs = false;
    checks('zswapChecks', [['info', 'Not loaded.']]);
    checks('contractChecks', [['info', 'Not loaded.']]);
    checks('snapChecks', [['info', 'Not loaded.']]);
    refreshFlow();
  }
  if (n <= 4) {
    reviewed = undefined;
    unlock('s5', false);
    $('planWarn').replaceChildren();
    $('planKv').replaceChildren();
    input('confirm').value = '';
    button('prove').disabled = true;
    setErr('proveErr', '');
  }
  unlock('s6', false);
  show($('txOut'), false);
  $('txHex').textContent = '';
  $('txPlan').textContent = '';
  stopQr($('txQrBox'));
};

// ---------------------------------------------------------------- step 1: keys

input('network').addEventListener('change', () => {
  show($('mainnetRow'), input('network').value === 'mainnet');
  $<HTMLInputElement>('mainnetOk').checked = false;
  resetFrom(1);
});
for (const id of ['phrase', 'pass']) input(id).addEventListener('input', () => resetFrom(1));
$('mainnetOk').addEventListener('change', () => resetFrom(1));

button('derive').addEventListener('click', () => {
  resetFrom(1);
  setErr('keysErr', '');
  try {
    const value = input('network').value;
    if (!isNetwork(value)) throw new Error('Choose a network.');
    network = value;
    if (network === 'mainnet' && !$<HTMLInputElement>('mainnetOk').checked) {
      throw new Error('Mainnet moves real funds and this page is untested there. Tick the box above only after the full test plan has passed on preprod.');
    }
    keys = deriveShieldedColdKeys(LL, input('phrase').value, input('pass').value, network);
  } catch (e) {
    setErr('keysErr', messageOf(e));
    return;
  }
  $('kNetwork').textContent = network;
  $('kAddress').textContent = keys.unshielded.address;
  $('kShielded').textContent = keys.shieldedAddress;
  show($('keysOut'), true);
  for (const s of ['s2', 's3']) unlock(s, true);
  for (const b of ['keyFilesBtn', 'inFilesBtn', 'inCheck']) button(b).disabled = false;
  refreshKeyChecks();
  refreshFlow();
});

const clearFields = (): void => {
  for (const id of ['phrase', 'pass', 'inText', 'sendTo', 'redeemTo', 'amount', 'confirm']) input(id).value = '';
  input('ttl').value = '60';
  $('amountEcho').textContent = '';
  for (const id of ['keysErr', 'keyErr', 'inErr', 'planErr', 'proveErr']) setErr(id, '');
  resetFrom(1);
};
button('clear').addEventListener('click', clearFields);
// Firefox and Tor Browser put typed text back into fields on a reload; start empty, as the cold page does.
window.addEventListener('pageshow', () => {
  input('network').value = 'preprod';
  $<HTMLInputElement>('mainnetOk').checked = false;
  show($('mainnetRow'), false);
  $<HTMLInputElement>('flowSend').checked = true;
  clearFields();
});

// ---------------------------------------------------------------- step 2: key files

const MAX_KEY_FILE = 64 * 2 ** 20;
button('keyFilesBtn').addEventListener('click', () => $('keyFiles').click());
$<HTMLInputElement>('keyFiles').addEventListener('change', () => {
  const files = Array.from($<HTMLInputElement>('keyFiles').files ?? []);
  $<HTMLInputElement>('keyFiles').value = '';
  void loadKeyFiles(files);
});

async function loadKeyFiles(files: File[]): Promise<void> {
  setErr('keyErr', '');
  const rejected: string[] = [];
  const entries: [string, Uint8Array][] = [];
  for (const [i, f] of files.entries()) {
    if (f.name === 'SHA256SUMS') continue;
    if (f.size > MAX_KEY_FILE) {
      rejected.push(f.name);
      continue;
    }
    $('keysStatus').textContent = `Reading and hashing ${f.name} (${i + 1} of ${files.length})…`;
    await paint();
    entries.push([f.name, new Uint8Array(await f.arrayBuffer())]);
  }
  // Hash each file once; both pin tables look it up.
  const digests = new Map<Uint8Array, string>();
  const hash = (b: Uint8Array): string => digests.get(b) ?? (digests.set(b, sha256hex(b)), digests.get(b)!);
  const z = acceptKeyFiles(entries, __ZSWAP_PINS__, hash);
  const w = acceptWnightFiles(entries, hash);
  for (const [n, b] of z.files) zswapFiles.set(n, b);
  for (const [n, b] of w.files) wnightFiles.set(n, b);
  const used = new Set([...z.files.values(), ...w.files.values()]);
  for (const [name, b] of entries) if (!used.has(b)) rejected.push(name);
  $('keysStatus').textContent = `Read ${entries.length} file(s); ${used.size} accepted by hash.`;
  if (rejected.length) setErr('keyErr', `Not used (no pinned file has their SHA-256): ${rejected.join(', ')}`);
  refreshKeyChecks();
}

const kOf = (ir: Uint8Array | undefined, Z: { Zkir: { deserialize: (b: Uint8Array) => { getK: () => number } } }): number | undefined => {
  try {
    return ir ? Z.Zkir.deserialize(ir).getK() : undefined;
  } catch {
    return undefined;
  }
};
/** What each flow still lacks, by file name as in the bundle. */
const missingFor = (flow: Flow): string[] => {
  const missing = missingKeyFiles(Z2 as never, zswapFiles).map(diskName);
  if (flow === 'send') return missing;
  const c = flow === 'wrap' ? 'deposit' : 'redeem';
  for (const ext of ['prover', 'verifier', 'bzkir']) if (!wnightFiles.has(`${c}.${ext}`)) missing.push(`wnight/${c}.${ext}`);
  const k = kOf(wnightFiles.get(`${c}.bzkir`), Z3 as never);
  if (k !== undefined && !zswapFiles.has(`params/${k}`)) missing.push(diskName(`params/${k}`));
  return [...new Set(missing)];
};
function refreshKeyChecks(): void {
  const items: [string, string][] = [];
  const names: Record<Flow, string> = { send: 'Send shielded', wrap: 'Wrap', redeem: 'Redeem' };
  for (const f of ['send', 'wrap', 'redeem'] as Flow[]) {
    const m = missingFor(f);
    items.push(m.length === 0 ? ['ok', `${names[f]}: all key files loaded.`] : ['info', `${names[f]}: still needs ${m.join(', ')}.`]);
  }
  checks('keyChecks', items);
}

// ---------------------------------------------------------------- step 3: feeds and snapshot

button('inFilesBtn').addEventListener('click', () => $('inFiles').click());
$<HTMLInputElement>('inFiles').addEventListener('change', () => {
  const files = Array.from($<HTMLInputElement>('inFiles').files ?? []);
  $<HTMLInputElement>('inFiles').value = '';
  void loadInputFiles(files);
});
button('inCheck').addEventListener('click', () => {
  setErr('inErr', '');
  try {
    readInput(input('inText').value);
    input('inText').value = '';
  } catch (e) {
    setErr('inErr', messageOf(e));
  }
});

async function loadInputFiles(files: File[]): Promise<void> {
  setErr('inErr', '');
  const errors: string[] = [];
  for (const f of files) {
    try {
      if (f.size > 16 * 2 ** 20) throw new Error('too large to be a feed or a snapshot');
      readInput(await f.text());
    } catch (e) {
      errors.push(`${f.name}: ${messageOf(e)}`);
    }
  }
  if (errors.length) setErr('inErr', errors.join('\n'));
}

// Key files and inputs can both be dropped anywhere on the page; each goes where its content says.
window.addEventListener('dragover', (e) => {
  if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) e.preventDefault();
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  if (!keys) return;
  const files = Array.from(e.dataTransfer?.files ?? []);
  const small = files.filter((f) => /\.(json|mqr|txt)$/i.test(f.name) && f.size < 16 * 2 ** 20);
  const big = files.filter((f) => !small.includes(f));
  if (big.length) void loadKeyFiles(big);
  if (small.length) void loadInputFiles(small);
});

function readInput(text: string): void {
  if (!keys) throw new Error('Derive your addresses in step 1 first.');
  const { kind, json, note } = identifyInput(text);
  resetFrom(4);
  builtFromTheseInputs = false;
  const now = new Date();
  if (kind === 'zswap') {
    const feed = inspectFeed(json);
    assertFeedFor(feed, network);
    const k = keys;
    const rebuilt = (() => {
      const z = LL.ZswapSecretKeys.fromSeed(k.shieldedSeed);
      try {
        return rebuildFromFeed(LL as never, z as never, feed);
      } finally {
        z.clear();
      }
    })();
    zfeed = { feed, rebuilt, coins: rebuilt.coins };
    const deadline = feedDeadline(feed);
    const items: [string, string][] = [['info', note], ['ok', `It is for ${network}, and rebuilds to the tip's root (block ${feed.tip.height}).`]];
    const bal = balancesOf(zfeed.coins);
    if (bal.size === 0) items.push(['warn', 'It shows no shielded coins for this wallet. Payments to it must be listed for hot-zswap-feed on the hot machine.']);
    for (const [type, b] of bal) items.push(['ok', `${tokenLabel(type)}: ${type === wnightColor() || type === NIGHT ? `${formatNight(b.total)}` : `${b.total} smallest units`} in ${b.count} coin(s)`]);
    items.push(
      deadline.getTime() - now.getTime() < 15 * 60_000
        ? ['warn', `A spend from it must be on chain by ${localStamp(deadline)}: little time is left. Make a new feed if proving will not finish well before.`]
        : ['info', `A spend from it must be on chain by ${localStamp(deadline)}.`],
    );
    checks('zswapChecks', items);
  } else if (kind === 'contract') {
    cfeed = contractStatesFrom(LL as never, json, network, now, sha256hex);
    const items: [string, string][] = [
      ['info', note],
      ['ok', `It is for the pinned wnight contract on ${network} (${short(cfeed.states.address)}), with the pinned verifier keys.`],
      cfeed.ageMinutes > 30
        ? ['warn', `It was read ${cfeed.ageMinutes.toFixed(0)} minutes ago. Any deposit or redeem since then makes the call fail (nothing is lost; make a new feed).`]
        : ['ok', `It was read ${Math.max(0, cfeed.ageMinutes).toFixed(0)} minute(s) ago by this machine's clock.`],
    ];
    if (cfeed.ageMinutes < -5) items.push(['warn', 'It is dated in the future by this machine\'s clock. Check the clock.']);
    checks('contractChecks', items);
    if (zfeed) readZswapAgainLabels();
  } else {
    snapshot = checkSnapshot(json, { network, address: keys.unshielded.address });
    const night = snapshot.available.get(NIGHT) ?? 0n;
    const items: [string, string][] = [
      ['info', note],
      ['ok', `It is for ${network} and this wallet's unshielded address, on ledger 9.`],
      ['ok', `NIGHT: ${formatNight(night)} in ${snapshot.utxos.filter((u) => u.type === NIGHT).length} coin(s).`],
    ];
    if (snapshot.pendingCount > 0) items.push(['warn', `It lists ${snapshot.pendingCount} pending coin(s): a transaction from this address may be in flight.`]);
    items.push(['info', 'This page cannot tell how old the snapshot is. If the wallet has spent since it was taken, the network refuses the wrap.']);
    checks('snapChecks', items);
  }
  refreshFlow();
}
/** The token names in the zswap feed's list change once the contract feed says which token is wNIGHT. */
function readZswapAgainLabels(): void {
  if (!zfeed) return;
  const items = Array.from($('zswapChecks').children).map((li) => [li.className, li.textContent ?? ''] as [string, string]);
  checks('zswapChecks', items.map(([c, t]) => [c, cfeed ? t.replace(`token ${short(wnightColor()!)}`, `wNIGHT (${short(wnightColor()!)})`) : t]));
}

// ---------------------------------------------------------------- step 4: what to do

const flow = (): Flow => (document.querySelector('input[name="flow"]:checked') as HTMLInputElement | null)?.value as Flow ?? 'send';
for (const r of Array.from(document.querySelectorAll('input[name="flow"]'))) {
  r.addEventListener('change', () => {
    resetFrom(4);
    refreshFlow();
  });
}
for (const id of ['sendTo', 'redeemTo', 'amount', 'ttl', 'sendToken']) {
  input(id).addEventListener('input', () => {
    resetFrom(4);
    updateAmountHint();
  });
}

function refreshFlow(): void {
  const f = flow();
  show($('fSend'), f === 'send');
  show($('fRedeem'), f === 'redeem');
  show($('ttlRow'), f === 'wrap');
  const sel = $('sendToken');
  const was = input('sendToken').value;
  sel.replaceChildren();
  for (const [type, b] of balancesOf(zfeed?.coins ?? [])) {
    const o = el('option', `${tokenLabel(type)}: ${b.total} in ${b.count} coin(s)`) as HTMLOptionElement;
    o.value = type;
    sel.append(o);
  }
  if (was) input('sendToken').value = was;
  const needs: Record<Flow, string[]> = {
    send: zfeed ? [] : ['the zswap feed'],
    wrap: [...(cfeed ? [] : ['the contract feed']), ...(snapshot ? [] : ['the snapshot'])],
    redeem: [...(zfeed ? [] : ['the zswap feed']), ...(cfeed ? [] : ['the contract feed'])],
  };
  const ready = keys !== undefined && needs[f].length === 0;
  unlock('s4', keys !== undefined);
  button('review').disabled = !ready;
  setErr('planErr', keys && !ready ? `This needs ${needs[f].join(' and ')} (step 3).` : '');
  updateAmountHint();
}

function updateAmountHint(): void {
  const f = flow();
  const type = f === 'send' ? input('sendToken').value : '';
  $('amountHint').textContent =
    f === 'wrap'
      ? '(in STAR: 1 NIGHT = 1,000,000 STAR; it mints the same number of wNIGHT units)'
      : f === 'redeem'
        ? '(in wNIGHT units: 1 wNIGHT = 1,000,000; it pays out the same number of STAR)'
        : type === wnightColor()
          ? '(in wNIGHT units: 1 wNIGHT = 1,000,000)'
          : '(in the token\'s smallest unit)';
  let echo = '';
  try {
    const a = parseAmount(input('amount').value);
    echo = f === 'wrap' ? `= ${formatNight(a)} NIGHT` : f === 'redeem' || type === wnightColor() ? `= ${formatNight(a)} wNIGHT` : `= ${a} smallest units`;
  } catch {
    // not a number yet
  }
  $('amountEcho').textContent = echo;
}

const parseTtl = (text: string): number => {
  const t = text.trim();
  if (!/^[1-9][0-9]{0,2}$/.test(t) || Number(t) > 120) throw new Error('The validity must be a whole number of minutes from 1 to 120.');
  return Number(t);
};

button('review').addEventListener('click', () => {
  resetFrom(4);
  setErr('planErr', '');
  if (!keys) return;
  const f = flow();
  const now = new Date();
  const rows: [string, string][] = [['Network', network]];
  const warn = $('planWarn');
  const warning = (t: string) => warn.append(el('div', t, 'banner warn'));
  try {
    const amount = parseAmount(input('amount').value);
    if (f === 'send') {
      if (!zfeed) throw new Error('Load the zswap feed first.');
      const recipientText = input('sendTo').value.trim();
      const recipient = decodeShieldedAddress(network, recipientText);
      const token = input('sendToken').value;
      if (!token) throw new Error('The zswap feed shows no coins to send.');
      const ttl = spendTtl(zfeed.feed, now);
      const plan = planSpend(zfeed.coins, token, amount);
      reviewed = { flow: 'send', plan, recipient, recipientText, ttl };
      const unit = (v: bigint) => (token === wnightColor() ? `${formatNight(v)} wNIGHT` : `${v} smallest units`);
      if (recipientText === keys.shieldedAddress) warning('The recipient is this wallet\'s own shielded address: the transfer sends to yourself.');
      rows.push(
        ['Flow', 'Send shielded'],
        ['From', keys.shieldedAddress],
        ['To', recipientText],
        ['Token', token === wnightColor() ? `wNIGHT, ${token}` : token],
        ['Amount', unit(amount)],
        ['Spends', `${plan.inputs.length} coin(s) (${plan.inputs.map((c) => unit(c.value)).join(' + ')})`],
        ['Change', plan.change > 0n ? `${unit(plan.change)} back to this wallet` : 'none'],
        ['Expires', `${localStamp(ttl)}  (the zswap feed's root is valid until ${localStamp(feedDeadline(zfeed.feed))})`],
      );
      $('proveTime').textContent = `about ${2 * (plan.inputs.length + (plan.change > 0n ? 2 : 1))} minutes on an old laptop`;
    } else if (f === 'wrap') {
      if (!cfeed || !snapshot) throw new Error('Load the contract feed and the snapshot first.');
      if (amount >= 2n ** 64n) throw new Error('A single wrap is at most 2^64 - 1 STAR.');
      const ttlMinutes = parseTtl(input('ttl').value);
      const plan = planNight(snapshot, amount);
      const color = wnightColor()!;
      reviewed = { flow: 'wrap', plan, ttlMinutes, color };
      const night = snapshot.available.get(NIGHT) ?? 0n;
      if (snapshot.pendingCount > 0) warning(`The snapshot lists ${snapshot.pendingCount} pending coin(s); this wrap may fail.`);
      if (cfeed.ageMinutes > 30) warning('The contract feed is over 30 minutes old: the call fails if anyone wrapped or redeemed since (nothing is lost).');
      rows.push(
        ['Flow', 'Wrap NIGHT into wNIGHT (wnight deposit)'],
        ['Contract', `${cfeed.states.address}  (the pinned wnight contract)`],
        ['From', keys.unshielded.address],
        ['Locks', `${amountText(NIGHT, amount)} in the contract`],
        ['NIGHT coins', `${plan.inputs.length} (${plan.inputs.map((c) => formatNight(c.value)).join(' + ')} NIGHT), change ${formatNight(plan.change)} NIGHT back to this wallet`],
        ['Mints', `${formatNight(amount)} wNIGHT (token ${short(color)}) to this wallet's own shielded key`],
        ['Balance after', `${amountText(NIGHT, night - amount)}  (from the snapshot)`],
        ['Valid for', `${ttlMinutes} minutes after you press Build and prove`],
      );
      $('proveTime').textContent = 'about 3½ minutes on an old laptop';
    } else {
      if (!zfeed || !cfeed) throw new Error('Load the zswap feed and the contract feed first.');
      const color = wnightColor()!;
      const recipientText = input('redeemTo').value.trim() || keys.unshielded.address;
      const recipientHex = decodeAddress(network, recipientText);
      const ttl = spendTtl(zfeed.feed, now);
      const plan = planSpend(zfeed.coins, color, amount);
      reviewed = { flow: 'redeem', plan, recipientHex, recipientText: encodeAddress(network, recipientHex), ttl, color };
      if (cfeed.ageMinutes > 30) warning('The contract feed is over 30 minutes old: the call fails if anyone wrapped or redeemed since (nothing is lost).');
      const have = balancesOf(zfeed.coins).get(color);
      rows.push(
        ['Flow', 'Redeem wNIGHT to NIGHT (wnight redeem)'],
        ['Contract', `${cfeed.states.address}  (the pinned wnight contract)`],
        ['wNIGHT', `${formatNight(have?.total ?? 0n)} in ${have?.count ?? 0} coin(s) in the zswap feed`],
        ['Burns', `${formatNight(amount)} wNIGHT; spends ${plan.inputs.length} coin(s) (${plan.inputs.map((c) => formatNight(c.value)).join(' + ')}), change ${formatNight(plan.change)} wNIGHT back`],
        ['Pays', `${amountText(NIGHT, amount)} from the contract to ${reviewed.recipientText}${recipientHex === keys.unshielded.addressHex ? '  (this wallet)' : ''}`],
        ['Expires', `${localStamp(ttl)}  (the zswap feed's root is valid until ${localStamp(feedDeadline(zfeed.feed))})`],
      );
      $('proveTime').textContent = 'about 11½ to 13 minutes on an old laptop';
    }
  } catch (e) {
    reviewed = undefined;
    warn.replaceChildren();
    setErr('planErr', messageOf(e));
    return;
  }
  if (builtFromTheseInputs) warning('A transaction was already built from these feeds on this page. They spend the same coins: the network accepts only one.');
  rows.push(['Fee', 'paid in DUST by the hot machine\'s sponsor wallet']);
  kvRows($('planKv'), rows);
  unlock('s5', true);
  button('prove').disabled = false;
  $('s5').scrollIntoView({ block: 'start' });
});

window.setInterval(() => {
  $('clock').textContent = localStamp(new Date());
}, 1000);
$('clock').textContent = localStamp(new Date());

// ---------------------------------------------------------------- step 5: build and prove

input('confirm').addEventListener('keydown', (e) => {
  if ((e as KeyboardEvent).key === 'Enter') button('prove').click();
});
button('prove').addEventListener('click', () => void buildAndProve());

async function buildAndProve(): Promise<void> {
  setErr('proveErr', '');
  resetFrom(6);
  if (!keys || !reviewed) {
    setErr('proveErr', 'Review first.');
    return;
  }
  if (input('confirm').value.trim() !== 'SEND') {
    setErr('proveErr', 'Type SEND (capital letters) to confirm. Nothing was built.');
    return;
  }
  const missing = missingFor(reviewed.flow);
  if (missing.length) {
    setErr('proveErr', `Load the key files first (step 2): ${missing.join(', ')}.`);
    return;
  }
  const r = reviewed;
  const k = keys;
  const started = Date.now();
  button('prove').disabled = true;
  const busy = (t: string) => {
    $('busy').textContent = t;
    show($('busy'), true);
  };
  busy(`Building and proving (started ${localStamp(new Date())}). The page does not respond until it finishes.`);
  await paint();
  let bytes: Uint8Array;
  let summary: string[];
  let expires: Date;
  try {
    const prove = (tx: { prove: (p: unknown, c: unknown) => Promise<unknown> }, address: string) =>
      tx.prove(wnightProvingProvider(wnightKeyMaterial(zswapFiles, wnightFiles, address), Z2 as never, Z3 as never), LL.CostModel.initialCostModel());
    if (r.flow === 'send') {
      expires = r.ttl;
      const proved = await withZswapKeys(LL, k.shieldedSeed, async (z) => {
        const unproven = buildShieldedTransfer(LL as never, z as never, zfeed!.rebuilt, r.plan, r.recipient, network, r.ttl);
        return proveAndCheck(LL as never, Z2 as never, unproven, zswapFiles, network, () => performance.now());
      });
      bytes = proved.bytes;
      verifySend(finalized(bytes), { inputs: r.plan.inputs.length, change: r.plan.change, ttl: r.ttl });
      summary = [`Send:     ${r.plan.amount} of ${tokenLabel(r.plan.tokenType)} to ${r.recipientText}`, `Spends:   ${r.plan.inputs.length} coin(s); change ${r.plan.change}`];
    } else if (r.flow === 'wrap') {
      const now = new Date();
      expires = wholeSeconds(new Date(now.getTime() + r.ttlMinutes * 60_000));
      const states = cfeed!.states;
      const built = await withZswapKeys(LL, k.shieldedSeed, (z) =>
        buildContractCall(LL as never, R, contract, states, {
          circuitId: 'deposit',
          args: [r.plan.amount, crypto.getRandomValues(new Uint8Array(32))],
          coinPublicKey: z.coinPublicKey,
          encryptionPublicKey: z.encryptionPublicKey,
          networkId: network,
          ttl: expires,
          now,
        }, sha256hex),
      );
      const minted = built.newCoins;
      if (minted.length !== 1 || minted[0]!.value !== r.plan.amount || minted[0]!.type !== r.color) throw new Error('The call does not mint exactly the amount in wNIGHT to this wallet');
      const proven = (await prove(built.tx as never, states.address)) as Parameters<typeof addNightInputs>[1];
      bytes = addNightInputs(LL, proven, r.plan, k.unshielded).bind().serialize();
      const final = finalized(bytes);
      checkFinalWith(LL as never, final, network, new Map([[r.color, -r.plan.amount]]));
      verifyDeposit(LL, final, { address: states.address, plan: r.plan, keys: k.unshielded, ttl: expires });
      summary = [
        `Wrap:     ${formatNight(r.plan.amount)} NIGHT into wNIGHT, at wnight ${states.address}`,
        `From:     ${k.unshielded.address}  (${r.plan.inputs.length} NIGHT coin(s), change ${formatNight(r.plan.change)} NIGHT)`,
        `Mints:    ${formatNight(r.plan.amount)} wNIGHT to this wallet's shielded key`,
      ];
    } else {
      expires = r.ttl;
      const states = cfeed!.states;
      const now = new Date();
      const unproven = await withZswapKeys(LL, k.shieldedSeed, async (z) => {
        const coin = { nonce: crypto.getRandomValues(new Uint8Array(32)), color: R.encodeRawTokenType(r.color), value: r.plan.amount };
        const built = await buildContractCall(LL as never, R, contract, states, {
          circuitId: 'redeem',
          args: [coin, { bytes: R.encodeUserAddress(r.recipientHex) }],
          coinPublicKey: z.coinPublicKey,
          encryptionPublicKey: z.encryptionPublicKey,
          networkId: network,
          ttl: r.ttl,
          now,
        }, sha256hex);
        let local = zfeed!.rebuilt.state;
        let offer: LedgerV9.ZswapOffer<LedgerV9.PreProof> | undefined;
        const add = (o: typeof offer) => (offer = offer ? offer.merge(o!) : o);
        for (const c of r.plan.inputs) {
          const [next, inp] = local.spend(z as never, c, 0, r.ttl);
          local = next;
          add(LL.ZswapOffer.fromInput(inp) as never);
        }
        if (r.plan.change > 0n) add(LL.ZswapOffer.fromOutput(LL.ZswapOutput.new(LL.createShieldedCoinInfo(r.color, r.plan.change), 0, z.coinPublicKey, z.encryptionPublicKey)) as never);
        return (built.tx as unknown as LedgerV9.UnprovenTransaction).merge(LL.Transaction.fromParts(network, offer as never) as never);
      });
      const bound = ((await prove(unproven as never, states.address)) as { bind: () => { serialize: () => Uint8Array } }).bind();
      bytes = bound.serialize();
      const final = finalized(bytes);
      checkFinalWith(LL as never, final, network);
      verifyRedeem(final, { address: states.address, inputs: r.plan.inputs.length, change: r.plan.change, recipientHex: r.recipientHex, amount: r.plan.amount, ttl: r.ttl });
      summary = [
        `Redeem:   ${formatNight(r.plan.amount)} wNIGHT, at wnight ${states.address}`,
        `Burns:    ${r.plan.inputs.length} wNIGHT coin(s); change ${formatNight(r.plan.change)} wNIGHT back`,
        `Pays:     ${formatNight(r.plan.amount)} NIGHT from the contract to ${r.recipientText}`,
      ];
    }
    if (Date.now() >= expires.getTime()) throw new Error(`It finished after its expiry (${localStamp(expires)}). Make new feeds and try again`);
  } catch (e) {
    show($('busy'), false);
    setErr('proveErr', `${messageOf(e)}. Nothing was shown or saved.`);
    button('prove').disabled = false;
    return;
  }
  const hex = toHex(bytes);
  show($('busy'), false);
  if (!TX_HEX_RE.test(hex)) {
    setErr('proveErr', 'The transaction did not turn into a hex string. Nothing was shown or saved.');
    return;
  }
  input('confirm').value = '';
  builtFromTheseInputs = true;
  $('txBanner').textContent = `Built and proved in ${elapsed(Date.now() - started)}. The transaction below was decoded again and matches the plan you reviewed; its zswap proofs and signatures verify (the node checks the contract's proof).`;
  $('txPlan').textContent = [
    `Network:  ${network}`,
    ...summary,
    `Expires:  ${localStamp(expires)}  (by this machine's clock)`,
    `Size:     ${bytes.length} bytes, sha256 ${sha256hex(bytes)}`,
    'Fee:      paid in DUST by the hot machine\'s sponsor wallet',
  ].join('\n');
  $('txHex').textContent = hex;
  downloadLink($<HTMLAnchorElement>('txDl'), hex);
  show($('txOut'), true);
  unlock('s6', true);
  button('prove').disabled = false;
  try {
    showQr($('txQrBox'), 'tx', hex, 'tx.hex');
  } catch (e) {
    setErr('proveErr', messageOf(e));
  }
  $('s6').scrollIntoView({ block: 'start' });
}
