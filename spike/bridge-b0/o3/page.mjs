// The page's code: decode, show, sign. Bundled by build.mjs with CSL's WASM inlined (no fetch), like the cold page.
import * as CSL from 'virtual:started-csl';
import { mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { deriveAccount, summarize } from './shared.mjs';

window.__sign = (phrase, txHex) => {
  const acct = deriveAccount(CSL, mnemonicToEntropy(phrase.trim(), wordlist));
  const { lines, bodyHashHex } = summarize(CSL, txHex);
  const witness = CSL.make_vkey_witness(CSL.TransactionHash.from_hex(bodyHashHex), acct.payment.to_raw_key());
  document.getElementById('out').textContent = lines.join('\n');
  return { address: acct.address, lines, bodyHashHex, witnessHex: witness.to_hex() };
};
// For a check by hand (for example in Tor Browser on Tails): load work/unsigned.json, then Sign.
const file = document.getElementById('file');
file.addEventListener('change', async () => {
  try {
    const u = JSON.parse(await file.files[0].text());
    const r = window.__sign(u.phrase, u.txHex);
    document.getElementById('out').textContent =
      `${r.lines.join('\n')}\n\nsigner  ${r.address}\nmatches ${r.address === u.payer}\nbody hash ${r.bodyHashHex}\nwitness ${r.witnessHex}`;
  } catch (e) {
    document.getElementById('out').textContent = `error: ${e?.message ?? e}`;
  }
});
document.getElementById('status').textContent = 'ready';
