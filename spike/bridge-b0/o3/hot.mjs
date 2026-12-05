// Hot side of the O3 spike (Node, CSL nodejs build): derive a throwaway wallet, check the derivation against a known test
// vector, and build an unsigned transaction for the page to sign. Writes work/unsigned.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { generateMnemonic, mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { deriveAccount } from './shared.mjs';

// Derivation check: the phrase of the CIP-1852/CIP-19 test vectors and its first testnet base address.
const VECTOR = 'test walk nut penalty hip pave soap entry language right filter choice';
const VECTOR_ADDR = 'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp';
const v = deriveAccount(CSL, mnemonicToEntropy(VECTOR, wordlist)).address;
console.log(`${v === VECTOR_ADDR ? 'ok' : 'MISMATCH'} - test vector address ${v.slice(0, 24)}…`);

const phrase = generateMnemonic(wordlist, 256); // throwaway; handed to the page by the runner, never printed
const me = deriveAccount(CSL, mnemonicToEntropy(phrase, wordlist));
const other = deriveAccount(CSL, mnemonicToEntropy(generateMnemonic(wordlist, 256), wordlist));

const inputs = CSL.TransactionInputs.new();
inputs.add(CSL.TransactionInput.new(CSL.TransactionHash.from_bytes(randomBytes(32)), 0));
const value = CSL.Value.new(CSL.BigNum.from_str('2000000'));
const assets = CSL.Assets.new();
assets.insert(CSL.AssetName.new(Buffer.from('tUSDM')), CSL.BigNum.from_str('100000000'));
const ma = CSL.MultiAsset.new();
ma.insert(CSL.ScriptHash.from_bytes(randomBytes(28)), assets);
value.set_multiasset(ma);
const outputs = CSL.TransactionOutputs.new();
outputs.add(CSL.TransactionOutput.new(CSL.Address.from_bech32(other.address), value));
const body = CSL.TransactionBody.new_tx_body(inputs, outputs, CSL.BigNum.from_str('200000'));
body.set_ttl(CSL.BigNum.from_str('90000000'));
// Metadata as the design's lock would carry it: a ciphertext split into strings of at most 64 bytes.
const cipher = randomBytes(150).toString('hex');
const list = CSL.MetadataList.new();
for (let i = 0; i < cipher.length; i += 64) list.add(CSL.TransactionMetadatum.new_text(cipher.slice(i, i + 64)));
const md = CSL.GeneralTransactionMetadata.new();
md.insert(CSL.BigNum.from_str('8545'), CSL.TransactionMetadatum.new_list(list));
const aux = CSL.AuxiliaryData.new();
aux.set_metadata(md);
body.set_auxiliary_data_hash(CSL.hash_auxiliary_data(aux));
const tx = CSL.Transaction.new(body, CSL.TransactionWitnessSet.new(), aux);

mkdirSync('work', { recursive: true });
writeFileSync('work/unsigned.json', JSON.stringify({ phrase, txHex: tx.to_hex(), payer: me.address, paymentHashHex: me.paymentHashHex, to: other.address }));
console.log(`ok - unsigned transaction built: ${tx.to_bytes().length} bytes, metadata ${Math.ceil(cipher.length / 64)} chunks`);
