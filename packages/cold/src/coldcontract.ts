// The cold machine's wnight call (deposit or redeem), without Midnight.js: run the compiled circuit with compact-runtime,
// turn its trace into the ledger's transcripts, and assemble the call, its shielded outputs (and transient) and its NIGHT
// payout as an unproven transaction. The same steps as Midnight.js's createUnprovenCallTxFromInitialStates
// (midnight-js-contracts 5.0.1, compact-js 3.0.2), reduced to what one contract with no cross-contract calls needs, so
// the cold bundle takes on compact-runtime alone (+4 packages) instead of Midnight.js (+25). Checked against Midnight.js
// by tests-sdk/coldcontract.sdk.test.ts; landed on Preprod in the phase 4 spike through Midnight.js.
//
// The ledger (`L`), the runtime (`R`) and the compiled contract are passed in, as in coldshielded.ts. Nothing here
// reaches for a network.
import type * as LedgerV9 from '@midnightntwrk/ledger-v9';
import type * as Runtime from '@midnight-ntwrk/compact-runtime';

export type Ledger = typeof LedgerV9;
export type CompactRuntime = typeof Runtime;

/** The part of a compiler-generated `Contract` used here: its provable circuits, each taking a context first. */
export type CompiledContract = {
  provableCircuits: Record<string, (context: Runtime.CircuitContext<any>, ...args: never[]) => Promise<Runtime.CircuitResults<any, unknown>>>;
};

/** What the hot machine's contract feed carries, decoded: the contract's public states at one block. */
export type ContractStates = {
  address: string;
  contractState: LedgerV9.ContractState;
  zswapChainState: LedgerV9.ZswapChainState;
  ledgerParameters: LedgerV9.LedgerParameters;
};

export type CallRequest = {
  circuitId: string;
  args: unknown[];
  /** This wallet's keys: the coin public key is the caller (`ownPublicKey()`); minted coins are encrypted to it. */
  coinPublicKey: string;
  encryptionPublicKey: string;
  networkId: string;
  ttl: Date;
  /** The time the circuit sees (block context), and from which nothing else is dated. */
  now: Date;
  /** What the contract's witnesses read (the bridge's mint: the operator's secret). wnight has none. */
  privateState?: unknown;
  /**
   * Other wallets this call may create coins for: coin public key -> encryption public key, so each coin's note is
   * encrypted to its recipient (spike B0, O1). The bridge's mint names its recipient here; wnight names none, and any
   * coin for a key not named (other than this wallet's own and the burn address) is refused as before.
   */
  recipients?: ReadonlyMap<string, string>;
};

export type BuiltCall = {
  tx: LedgerV9.UnprovenTransaction;
  /** Coins the call creates for this wallet's own key (a deposit's mint). */
  newCoins: LedgerV9.ShieldedCoinInfo[];
  /** Where the prover will ask for this circuit's keys. */
  keyLocation: string;
};

const GUARANTEED = 0;

/** Compact's shieldedBurnAddress(): the coin public key of 32 zero bytes. A coin sent there can never be spent. */
export const SHIELDED_BURN_ADDRESS = '0'.repeat(64);

/** sha256(verifier key) as hex, as compact-runtime's verifierKeyHashOf; the key location names the deployed key by it. */
export const keyLocationFor = (address: string, circuitId: string, verifierKeyHash: string): string =>
  `contract:${address}/${circuitId}?vk=${verifierKeyHash}`;

/**
 * Build one call of `contract` against `states`. Refuses anything this cold flow does not expect: a call into another
 * contract, a fallible transcript, or an input that is not the contract's own fresh coin.
 */
export const buildContractCall = async (
  L: Ledger,
  R: CompactRuntime,
  contract: CompiledContract,
  states: ContractStates,
  req: CallRequest,
  sha256hex: (b: Uint8Array) => string,
): Promise<BuiltCall> => {
  const circuit = contract.provableCircuits[req.circuitId];
  if (!circuit) throw new Error(`The contract has no circuit ${req.circuitId}.`);
  const op = states.contractState.operation(req.circuitId);
  if (!op?.verifierKey) throw new Error(`The contract state has no verifier key for ${req.circuitId}: not the deployed wnight contract.`);

  // 1. Run the circuit, as the compiled code does it, against the runtime's copy of the state.
  const runtimeState = R.ContractState.deserialize(states.contractState.serialize());
  const context = R.createCircuitContext<unknown>({
    circuitId: req.circuitId,
    contractAddress: states.address,
    coinPublicKeyOrZswapState: req.coinPublicKey,
    contractState: runtimeState,
    privateState: req.privateState,
    time: Math.floor(req.now.getTime() / 1000),
  });
  const out = await circuit(context, ...(req.args as never[]));
  const trace = out.context.callProofDataTrace;
  if (trace.length !== 1) throw new Error(`Expected one contract call, the circuit made ${trace.length}.`);
  const entry = trace[0]!;
  if (entry.contractAddress !== states.address) throw new Error('The circuit ran against another contract.');

  // 2. The ledger's transcripts: from the initial query context, with the final one's commitments added.
  const initial = entry.initialQueryContext;
  let qc = new L.QueryContext(new L.ChargedState(L.StateValue.decode(initial.state.state.encode() as never)), states.address);
  qc.block = initial.block as never;
  qc.effects = initial.effects as never;
  for (const [commitment, index] of entry.finalQueryContext.comIndices) qc = qc.insertCommitment(commitment, index);
  const pre = new L.PreTranscript(qc, [...entry.publicTranscript] as never);
  const partitioned = L.partitionTranscripts([pre], states.ledgerParameters);
  if (partitioned.length !== 1) throw new Error(`Expected one transcript pair, got ${partitioned.length}.`);
  const [guaranteed, fallible] = partitioned[0]!;
  if (fallible) throw new Error('The call has a fallible part; this cold flow expects everything in the guaranteed part.');
  if (!guaranteed) throw new Error('The call has no guaranteed transcript.');

  // 3. The call, named by the deployed verifier key.
  const keyLocation = keyLocationFor(states.address, req.circuitId, sha256hex(op.verifierKey));
  let intent = L.Intent.new(req.ttl).addCall(
    new L.ContractCallPrototype(
      states.address,
      req.circuitId,
      op,
      guaranteed,
      undefined,
      [...entry.privateTranscriptOutputs] as never,
      entry.input as never,
      entry.output as never,
      L.communicationCommitmentRandomness(),
      keyLocation,
    ),
  );

  // 4. NIGHT the contract pays to a user (redeem): an unshielded output in the guaranteed section.
  const payouts: LedgerV9.UtxoOutput[] = [];
  for (const [[tokenType, publicAddress], value] of guaranteed.effects.claimedUnshieldedSpends) {
    if (publicAddress.tag === 'user' && tokenType.tag !== 'dust') payouts.push({ value, owner: publicAddress.address, type: tokenType.raw });
  }
  if (payouts.length > 0) intent.guaranteedUnshieldedOffer = L.UnshieldedOffer.new([], payouts, []);

  // 5. Shielded outputs: to a user's key (encrypted to this wallet; only its own key is accepted) or contract-owned. An
  //    input is only allowed as the contract re-spending a coin it receives in this same call: a transient.
  const zs = R.decodeZswapLocalState(entry.zswapLocalState);
  const outputs = new Map<string, { coin: LedgerV9.ShieldedCoinInfo; unproven: LedgerV9.UnprovenOutput }>();
  const newCoins: LedgerV9.ShieldedCoinInfo[] = [];
  for (const o of zs.outputs) {
    const coin = o.coinInfo as unknown as LedgerV9.ShieldedCoinInfo;
    let unproven: LedgerV9.UnprovenOutput;
    if (o.recipient.is_left) {
      // This wallet's own key (a deposit's mint), or the burn address (a redeem's burn). Midnight.js encrypts both to the
      // caller's key; the burned coin is owned by the zero key, so no wallet counts it.
      const own = o.recipient.left === req.coinPublicKey;
      const named = req.recipients?.get(o.recipient.left);
      if (!own && !named && o.recipient.left !== SHIELDED_BURN_ADDRESS) throw new Error('The call creates a coin for another wallet; refusing.');
      unproven = L.ZswapOutput.new(coin, GUARANTEED, o.recipient.left, !own && named ? named : req.encryptionPublicKey);
      if (own) newCoins.push(coin);
    } else {
      if (o.recipient.right !== states.address) throw new Error('The call creates a coin for another contract; refusing.');
      unproven = L.ZswapOutput.newContractOwned(coin, GUARANTEED, o.recipient.right);
    }
    if (!guaranteed.effects.claimedShieldedReceives.includes(unproven.commitment) && !guaranteed.effects.claimedShieldedSpends.includes(unproven.commitment)) {
      throw new Error('An output of the call is not claimed by its transcript.');
    }
    outputs.set(unproven.commitment, { coin, unproven });
  }
  let offer: LedgerV9.ZswapOffer<LedgerV9.PreProof> | undefined;
  const add = (o: LedgerV9.ZswapOffer<LedgerV9.PreProof>) => (offer = offer ? offer.merge(o) : o);
  for (const input of zs.inputs) {
    const { mt_index: _ignored, ...coin } = input as unknown as LedgerV9.QualifiedShieldedCoinInfo;
    const commitment = L.ZswapOutput.newContractOwned(coin, GUARANTEED, states.address).commitment;
    const paired = outputs.get(commitment);
    if (!paired) throw new Error('The call spends a coin it did not create; this cold flow does not expect that.');
    add(L.ZswapOffer.fromTransient(L.ZswapTransient.newFromContractOwnedOutput({ ...coin, mt_index: 0n }, GUARANTEED, paired.unproven)));
    outputs.delete(commitment);
  }
  for (const { unproven } of outputs.values()) add(L.ZswapOffer.fromOutput(unproven));

  return { tx: L.Transaction.fromPartsRandomized(req.networkId, offer, undefined, intent), newCoins, keyLocation };
};
