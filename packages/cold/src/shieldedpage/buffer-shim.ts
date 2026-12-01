// compact-runtime converts to and from hex with Node's Buffer (utils.js fromHex/toHex, zswap.js), which browsers do not
// have. scripts/build-cold-shielded-page.mjs injects this in the page bundle as `Buffer`: hex in, hex out, nothing more.
// Any other use fails loudly instead of doing something unexpected.
import { fromHex, toHex } from '../hex.js';

export class Buffer extends Uint8Array {
  static override from(value: unknown, encoding?: unknown): Buffer {
    if (typeof value === 'string') {
      if (encoding !== 'hex') throw new Error(`The page's Buffer only reads hex, not ${String(encoding)}.`);
      return new Buffer(fromHex(value));
    }
    if (value instanceof Uint8Array) return new Buffer(value);
    throw new Error('The page\'s Buffer only copies bytes or reads hex.');
  }
  static isBuffer(value: unknown): value is Buffer {
    return value instanceof Buffer;
  }
  override toString(encoding?: string): string {
    if (encoding !== 'hex') throw new Error(`The page's Buffer only writes hex, not ${String(encoding)}.`);
    return toHex(this);
  }
}
