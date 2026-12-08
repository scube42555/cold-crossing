// In-memory tests for bridge.compact (BRIDGE-DESIGN.md phase B1): the operator check, the fixed sizes, replays, burns,
// payouts and the supply invariant, with no network, no proof server and no funds.
//
//   npm run -w @cold-crossing/contract compile:bridge:fast && npm run contract:test
//
// What the simulator shows and does not show (as for wnight): it runs the real compiled circuits and records each
// call's effects: shielded mints, and the Zswap outputs (the minted coin's recipient, the burned coin). It does not
// balance transactions, so whether a burner really holds the coin is the ledger's job on chain, not tested here. The
// note that lets a recipient's wallet find a minted coin is added by the transaction's builder, off chain: spike B0, O1.

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { simCoin, tokenColor, type TokenColor } from './coins.js';
import { Sim, assertNotInPublicState, expectRejects } from './sim.js';
import { Contract, ledger, pureCircuits, type Ledger } from '../managed/bridge/contract/index.js';

const bytes32 = () => new Uint8Array(randomBytes(32));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** The shielded burn address's coin key, as the simulator records it. */
const BURN_KEY = '00'.repeat(32);
const OPERATOR_COIN_PK = hex(bytes32()); // the operator's own wallet: who calls mint and markPaid
const ALICE_COIN_PK = hex(bytes32()); // a recipient
const BOB_COIN_PK = hex(bytes32()); // another holder, who burns

// tUSDM has 6 decimals: 10, 100 and 1,000 tUSDM.
const SIZES = [10_000_000n, 100_000_000n, 1_000_000_000n] as const;

type PS = { secret: Uint8Array };
type BSim = Sim<Contract<PS>, PS, Ledger>;

/** A deployed bridge plus a model of the token's supply, from the calls' effects. */
class Harness {
  minted = 0n;
  burned = 0n;
  /** Coins minted, as the simulator's Zswap outputs. */
  coins: { recipient: string; nonce: Uint8Array; color: Uint8Array; value: bigint }[] = [];

  private constructor(
    readonly sim: BSim,
    readonly color: TokenColor,
    readonly secret: Uint8Array,
    readonly asset: Uint8Array,
  ) {}

  static async deploy(sizes: readonly bigint[] = SIZES): Promise<Harness> {
    const secret: Uint8Array = bytes32();
    const asset = bytes32();
    const sim = (await Sim.deploy({
      contract: new Contract<PS>({ operatorSecret: ({ privateState }) => [privateState, privateState.secret] }),
      ledger,
      privateState: { secret } as PS,
      args: [pureCircuits.operatorCommitment(secret), asset, ...sizes] as never,
      coinPublicKey: OPERATOR_COIN_PK,
    })) as BSim;
    return new Harness(sim, tokenColor(pureCircuits.bridgeDomain(), sim.address), secret, asset);
  }

  ledger(): Ledger {
    return this.sim.ledger();
  }

  /** A call made with the operator's secret (or `secret`, to test a wrong one). */
  private withSecret(secret: Uint8Array): BSim {
    this.sim.privateState = { secret };
    return this.sim;
  }

  async mint(amount: bigint, opts: { lockKey?: Uint8Array; to?: string; secret?: Uint8Array; seed?: Uint8Array } = {}) {
    const out = await this.withSecret(opts.secret ?? this.secret)
      .as(OPERATOR_COIN_PK)
      .call('mint', opts.lockKey ?? bytes32(), amount, { bytes: Buffer.from(opts.to ?? ALICE_COIN_PK, 'hex') }, opts.seed ?? bytes32());
    this.record();
    return out;
  }

  async burn(coin: ReturnType<typeof simCoin>, dest: Uint8Array = new Uint8Array(randomBytes(128)), from = BOB_COIN_PK) {
    const out = await this.sim.as(from).call('burn', coin, dest);
    this.record();
    return out;
  }

  async markPaid(burnId: Uint8Array, secret = this.secret) {
    return this.withSecret(secret).as(OPERATOR_COIN_PK).call('markPaid', burnId);
  }

  /** A fresh burn coin description, as a client builds it with `freshCoin`. */
  coin(value: bigint, color = this.color.bytes) {
    return simCoin(value, color);
  }

  private record(): void {
    const ctx = this.sim.lastContext as any;
    const effects = ctx.callContext.currentQueryContext.effects;
    expect(effects.unshieldedInputs.size).toBe(0); // the bridge never takes unshielded tokens...
    expect(effects.unshieldedOutputs.size).toBe(0); // ...nor pays any out: Cardano pays
    for (const [domain, amount] of effects.shieldedMints as Map<string, bigint>) {
      expect(domain).toEqual(hex(pureCircuits.bridgeDomain())); // only the bridged token is ever minted
      this.minted += amount;
    }
    const zswap = ctx.zswapLocalStates[this.sim.address];
    for (const o of zswap?.outputs ?? []) {
      if (!o.recipient.is_left) continue;
      const key = hex(o.recipient.left.bytes);
      if (key === BURN_KEY) this.burned += o.coinInfo.value;
      else this.coins.push({ recipient: key, ...o.coinInfo });
    }
  }

  /** totalMinted == minted - burned, from the calls' own effects. */
  assertInvariant(): void {
    expect(this.ledger().totalMinted).toBe(this.minted - this.burned);
  }
}

describe('bridge (in memory)', () => {
  it('deploys with the operator commitment, the Cardano asset, the sizes, and nothing minted', async () => {
    const h = await Harness.deploy();
    const l = h.ledger();
    expect(hex(l.operator)).toBe(hex(pureCircuits.operatorCommitment(h.secret)));
    expect(hex(l.cardanoAsset)).toBe(hex(h.asset));
    expect([l.size1, l.size2, l.size3]).toEqual([...SIZES]);
    expect(l.totalMinted).toBe(0n);
    expect(l.mints).toBe(0n);
    expect(l.minted.isEmpty() && l.burns.isEmpty() && l.paid.isEmpty()).toBe(true);
    h.assertInvariant();
  });

  it('refuses a size of zero at deployment', async () => {
    await expectRejects(() => Harness.deploy([10n, 0n, 30n]), 'Sizes must be greater than zero');
  });

  it('mint: the operator mints a shielded coin of an allowed size to a third party', async () => {
    const h = await Harness.deploy();
    const lockKey = bytes32();
    await h.mint(SIZES[1], { lockKey, to: ALICE_COIN_PK });
    const l = h.ledger();
    expect(l.totalMinted).toBe(SIZES[1]);
    expect(l.mints).toBe(1n);
    expect(l.minted.member(lockKey)).toBe(true);
    expect(h.coins).toHaveLength(1);
    expect(h.coins[0]!.recipient).toBe(ALICE_COIN_PK); // the recipient, not the operator who called
    expect(hex(h.coins[0]!.color)).toBe(h.color.hex);
    expect(h.coins[0]!.value).toBe(SIZES[1]);
    h.assertInvariant();
  });

  it('mint: every allowed size works, and two mints with the same seed get different coin nonces', async () => {
    const h = await Harness.deploy();
    const seed = bytes32();
    for (const s of SIZES) await h.mint(s, { seed });
    expect(h.ledger().totalMinted).toBe(SIZES[0] + SIZES[1] + SIZES[2]);
    const nonces = new Set(h.coins.map((c) => hex(c.nonce)));
    expect(nonces.size).toBe(3);
    h.assertInvariant();
  });

  it('mint: refuses a wrong operator secret, and changes nothing', async () => {
    const h = await Harness.deploy();
    await expectRejects(() => h.mint(SIZES[0], { secret: bytes32() }), 'Not the operator');
    expect(h.ledger().totalMinted).toBe(0n);
    expect(h.ledger().minted.isEmpty()).toBe(true);
  });

  it('mint: refuses the same Cardano lock twice', async () => {
    const h = await Harness.deploy();
    const lockKey = bytes32();
    await h.mint(SIZES[0], { lockKey });
    await expectRejects(() => h.mint(SIZES[0], { lockKey }), 'Lock already minted');
    expect(h.ledger().totalMinted).toBe(SIZES[0]);
    h.assertInvariant();
  });

  it('mint: refuses an amount that is not one of the sizes, including zero', async () => {
    const h = await Harness.deploy();
    for (const bad of [0n, 1n, SIZES[0] + 1n, SIZES[2] * 2n]) await expectRejects(() => h.mint(bad), 'Not an allowed size');
    expect(h.ledger().totalMinted).toBe(0n);
  });

  it('burn: a holder burns a coin; the request waits with its encrypted destination; supply goes down', async () => {
    const h = await Harness.deploy();
    await h.mint(SIZES[1]);
    const coin = h.coin(SIZES[1]);
    const dest = new Uint8Array(randomBytes(128));
    await h.burn(coin, dest);
    const l = h.ledger();
    expect(l.totalMinted).toBe(0n);
    expect(l.burns.member(coin.nonce)).toBe(true);
    const waiting = l.burns.lookup(coin.nonce);
    expect(waiting.amount).toBe(SIZES[1]);
    expect(hex(waiting.dest)).toBe(hex(dest));
    expect(h.burned).toBe(SIZES[1]); // the coin went to the burn address in the same call
    h.assertInvariant();
  });

  it('burn: refuses another token, a size not allowed, more than the supply, and the same coin twice', async () => {
    const h = await Harness.deploy();
    await h.mint(SIZES[0]);
    await h.mint(SIZES[0]);
    await expectRejects(() => h.burn(h.coin(SIZES[0], bytes32())), "Coin is not this bridge's token");
    await expectRejects(() => h.burn(h.coin(SIZES[0] - 1n)), 'Not an allowed size');
    await expectRejects(() => h.burn(h.coin(SIZES[2])), 'Burn exceeds supply');
    const coin = h.coin(SIZES[0]);
    await h.burn(coin);
    await expectRejects(() => h.burn(coin), 'Coin already burned');
    expect(h.ledger().totalMinted).toBe(SIZES[0]);
    h.assertInvariant();
  });

  it('markPaid: only the operator; moves the burn to paid; never twice; a paid coin cannot be burned again', async () => {
    const h = await Harness.deploy();
    await h.mint(SIZES[0]);
    await h.mint(SIZES[0]);
    const coin = h.coin(SIZES[0]);
    await h.burn(coin);
    await expectRejects(() => h.markPaid(coin.nonce, bytes32()), 'Not the operator');
    await h.markPaid(coin.nonce);
    const l = h.ledger();
    expect(l.burns.member(coin.nonce)).toBe(false);
    expect(l.paid.member(coin.nonce)).toBe(true);
    await expectRejects(() => h.markPaid(coin.nonce), 'No such burn waiting');
    await expectRejects(() => h.markPaid(bytes32()), 'No such burn waiting');
    await expectRejects(() => h.burn(coin), 'Coin already burned');
    h.assertInvariant();
  });

  it('a mixed sequence keeps the supply invariant', async () => {
    const h = await Harness.deploy();
    const burnt: Uint8Array[] = [];
    for (let i = 0; i < 6; i++) {
      await h.mint(SIZES[i % 3]!);
      if (i % 2 === 1) {
        const c = h.coin(SIZES[(i - 1) % 3]!);
        await h.burn(c);
        burnt.push(c.nonce);
      }
      h.assertInvariant();
    }
    for (const n of burnt) await h.markPaid(n);
    expect(h.ledger().burns.isEmpty()).toBe(true);
    expect(h.ledger().paid.size()).toBe(BigInt(burnt.length));
    h.assertInvariant();
  });

  it('privacy: the operator secret, the recipients and the mint seeds stay out of public state', async () => {
    const h = await Harness.deploy();
    const seed = bytes32();
    await h.mint(SIZES[0], { to: ALICE_COIN_PK, seed });
    await h.mint(SIZES[1], { to: BOB_COIN_PK });
    assertNotInPublicState(h.ledger(), {
      'operator secret': h.secret,
      "Alice's coin key": Buffer.from(ALICE_COIN_PK, 'hex'),
      "Bob's coin key": Buffer.from(BOB_COIN_PK, 'hex'),
      'mint seed': seed,
      "the minted coin's nonce": h.coins[0]!.nonce,
    });
  });
});
