// What the hot side (Node) and the page both do with CSL: CIP-1852 keys from a recovery phrase, and a readable summary
// of a transaction. Passed the CSL module, so the same code runs on the nodejs and the browser builds.
export const harden = (n) => 0x80000000 + n;

/** Payment and stake keys at m/1852'/1815'/0'/{0,2}/0, and the base address (network 0: every Cardano test network). */
export const deriveAccount = (CSL, entropy) => {
  const root = CSL.Bip32PrivateKey.from_bip39_entropy(entropy, new Uint8Array());
  const account = root.derive(harden(1852)).derive(harden(1815)).derive(harden(0));
  const payment = account.derive(0).derive(0);
  const stake = account.derive(2).derive(0);
  const paymentHash = payment.to_public().to_raw_key().hash();
  const address = CSL.BaseAddress.new(0, CSL.Credential.from_keyhash(paymentHash), CSL.Credential.from_keyhash(stake.to_public().to_raw_key().hash()))
    .to_address()
    .to_bech32('addr_test');
  return { payment, paymentHashHex: paymentHash.to_hex(), address };
};

const valueText = (v) => {
  const parts = [`${v.coin().to_str()} lovelace`];
  const ma = v.multiasset();
  if (ma) {
    const policies = ma.keys();
    for (let i = 0; i < policies.len(); i++) {
      const p = policies.get(i);
      const assets = ma.get(p);
      const names = assets.keys();
      for (let j = 0; j < names.len(); j++) {
        const n = names.get(j);
        parts.push(`${assets.get(n).to_str()} ${p.to_hex().slice(0, 12)}….${new TextDecoder().decode(n.name())}`);
      }
    }
  }
  return parts.join(' + ');
};

/** What a person checks before signing: inputs, outputs, fee, validity, metadata. */
export const summarize = (CSL, txHex) => {
  const fixed = CSL.FixedTransaction.from_hex(txHex);
  const tx = CSL.Transaction.from_hex(txHex);
  const body = tx.body();
  const lines = [];
  const ins = body.inputs();
  for (let i = 0; i < ins.len(); i++) lines.push(`input  ${ins.get(i).transaction_id().to_hex()}#${ins.get(i).index()}`);
  const outs = body.outputs();
  for (let i = 0; i < outs.len(); i++) lines.push(`output ${outs.get(i).address().to_bech32('addr_test')}  ${valueText(outs.get(i).amount())}`);
  lines.push(`fee    ${body.fee().to_str()} lovelace`);
  lines.push(`ttl    slot ${body.ttl_bignum()?.to_str() ?? 'none'}`);
  const md = tx.auxiliary_data()?.metadata();
  if (md) {
    const labels = md.keys();
    for (let i = 0; i < labels.len(); i++) {
      const label = labels.get(i);
      const list = md.get(label).as_list();
      const chunks = [];
      for (let j = 0; j < list.len(); j++) chunks.push(list.get(j).as_text());
      lines.push(`meta   label ${label.to_str()}: ${chunks.length} chunk(s), ${chunks.join('').length} characters`);
    }
  }
  return { lines, bodyHashHex: fixed.transaction_hash().to_hex() };
};
