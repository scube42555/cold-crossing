// Cardano through Demeter's Blockfrost-compatible port (BRIDGE-DESIGN.md section 4). Hot machine only.
//
// Settings, from the environment (for example exported from .env in your own terminal), one pair per network:
//   DEMETER_CARDANO_PREPROD_URL   the port's endpoint, WITHOUT the key in it (safe to show)
//   DEMETER_CARDANO_PREPROD_KEY   the port's key: sent only in the dmtr-api-key header; never printed (redact.ts)
//   DEMETER_CARDANO_MAINNET_URL / _KEY   the same for a mainnet port (a bridge whose config says cardano.network mainnet)
// Demeter's Blockfrost port serves Blockfrost's API from the root of that URL (no /api/v0 prefix).
import './redact.js';
import { type CardanoNetwork, CARDANO_NETWORKS } from './cardano.js';

export const URL_VAR = 'DEMETER_CARDANO_PREPROD_URL';
export const KEY_VAR = 'DEMETER_CARDANO_PREPROD_KEY';
/** Each network's magic, as /genesis reports it. */
const NETWORK_MAGIC: Record<CardanoNetwork, number> = { preprod: 1, mainnet: 764824073 };
const vars = (net: CardanoNetwork) => ({ urlVar: `DEMETER_CARDANO_${net.toUpperCase()}_URL`, keyVar: `DEMETER_CARDANO_${net.toUpperCase()}_KEY` });

export type Demeter = {
  /** The endpoint's host, for messages. */
  host: string;
  get: <T>(path: string, opts?: { notFound?: T }) => Promise<T>;
  submit: (signedCbor: Uint8Array) => Promise<string>;
};

/** A Demeter client for `net` (preprod unless asked): its own URL and key settings, so a preprod key never reaches mainnet. */
export const demeter = (net: CardanoNetwork = 'preprod'): Demeter => {
  const { urlVar: URL_VAR, keyVar: KEY_VAR } = vars(net);
  const base = process.env[URL_VAR]?.trim().replace(/\/+$/, '');
  const key = process.env[KEY_VAR]?.trim();
  if (!base) throw new Error(`${URL_VAR} is not set: the Demeter Blockfrost port's URL for ${CARDANO_NETWORKS[net].label}.`);
  if (!key) throw new Error(`${KEY_VAR} is not set: the Demeter port's key (set it in your own terminal; it is never shown).`);
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error(`${URL_VAR} is not a valid URL.`);
  }
  if (url.protocol !== 'https:') throw new Error(`${URL_VAR} must be an https URL.`);
  if (base.includes(key)) throw new Error(`${URL_VAR} contains the key. Give the URL without it: the key goes only in ${KEY_VAR}.`);
  const headers = { 'dmtr-api-key': key };
  const why = async (res: Response, path: string): Promise<Error> => {
    const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    const hint = res.status === 401 || res.status === 403 ? ` Check ${KEY_VAR} (its length, never its value: echo "\${#${KEY_VAR}}").` : '';
    return new Error(`Demeter (${url.host}) answered ${res.status} for ${path}.${hint} ${text}`.trim());
  };
  // Before the first call: is this endpoint really `net`? A mainnet URL in the preprod settings (or the reverse) is
  // refused here, before anything is read or submitted.
  let checked: Promise<void> | undefined;
  const check = () =>
    (checked ??= (async () => {
      const res = await fetch(`${base}/genesis`, { headers });
      if (!res.ok) throw await why(res, '/genesis');
      const magic = ((await res.json()) as { network_magic?: number }).network_magic;
      if (magic !== NETWORK_MAGIC[net]) {
        throw new Error(`${URL_VAR} serves network magic ${magic}, not ${CARDANO_NETWORKS[net].label}'s (${NETWORK_MAGIC[net]}): check the URL. Nothing was read or sent.`);
      }
    })());
  return {
    host: url.host,
    get: async (path, opts) => {
      await check();
      const res = await fetch(`${base}${path}`, { headers });
      if (res.status === 404 && opts && 'notFound' in opts) return opts.notFound as never;
      if (!res.ok) throw await why(res, path);
      return (await res.json()) as never;
    },
    submit: async (signedCbor) => {
      await check();
      const res = await fetch(`${base}/tx/submit`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/cbor' }, body: new Blob([new Uint8Array(signedCbor)]) });
      if (!res.ok) throw await why(res, '/tx/submit');
      return String(await res.json());
    },
  };
};

/** Blockfrost's UTxO entry, trimmed to what the transfer needs. */
type BfUtxo = {
  tx_hash: string;
  output_index: number;
  address: string;
  amount: { unit: string; quantity: string }[];
  data_hash: string | null;
  inline_datum: string | null;
  reference_script_hash: string | null;
};

/** Every UTxO at `address` (all pages); `plain` is false for one with a datum or a reference script. */
export const utxosAt = async (d: Demeter, address: string) => {
  const all: BfUtxo[] = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await d.get<BfUtxo[]>(`/addresses/${address}/utxos?page=${page}`, { notFound: [] });
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all.map((u) => ({
    txHash: u.tx_hash,
    index: u.output_index,
    address: u.address,
    amount: u.amount,
    plain: !u.data_hash && !u.inline_datum && !u.reference_script_hash,
  }));
};

export const tip = (d: Demeter) => d.get<{ slot: number; height: number; time: number; hash: string }>('/blocks/latest');

/** The transactions touching `address`, oldest first, at most `max` (an address never used has none). */
export const addressHistory = async (d: Demeter, address: string, max = 10_000) => {
  type AddrTx = { tx_hash: string; block_height: number; block_time: number };
  const all: AddrTx[] = [];
  for (let page = 1; all.length < max; page++) {
    const batch = await d.get<AddrTx[]>(`/addresses/${address}/transactions?order=asc&page=${page}`, { notFound: [] });
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all.slice(0, max);
};

/** A transaction's inputs and outputs (addresses and amounts). */
export const txUtxos = (d: Demeter, txHash: string) =>
  d.get<{ inputs: { address: string }[]; outputs: { address: string; output_index: number; amount: { unit: string; quantity: string }[] }[] }>(`/txs/${txHash}/utxos`);

/** A transaction's metadata, one entry per label. */
export const txMetadata = (d: Demeter, txHash: string) => d.get<{ label: string; json_metadata: unknown }[]>(`/txs/${txHash}/metadata`, { notFound: [] });
