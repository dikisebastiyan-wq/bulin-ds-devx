import { MeshWallet, outputOf, resolvePaymentKeyHash, slotAt, timeAt } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_EX_UNITS,
  getBundledValidators,
  hasBundledBlueprint,
  hasVestPayBlueprint,
  MEASURED_CLAIM_EX_UNITS,
  VestPayContract,
  type VestPayValidators,
} from "./contract.js";
import {
  deserializeVestPayDatum,
  serializeVestPayDatum,
  vestedOf,
  type VestPayDatum,
} from "./datum.js";
import { bundledBlueprint } from "./blueprint.generated.js";

// Offline tests: no wallet, no network. The transaction builds use an
// explicit protocol-params snapshot, `evaluator: null` (redeemers keep their
// declared ex-units) and a payer snapshot, so `build` performs no I/O.
// They validate structure (inputs, outputs, datum, required signer, fee),
// NOT on-chain validity — that needs the real validator + a devnet.

// Well-known test mnemonic (abandon ×11 + about). No real funds; the derived
// address is only a change address for offline builds.
const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
// Test addresses (derived from well-known BIP39 test mnemonics; no real funds).
const BENEFICIARY =
  "addr_test1qq8ac7qqy0vtulyl7wntmsxc6wex80gvcyjy33qffrhm7sh927ysx5sftuw0dlft05dz3c7revpf7jx0xnlcjz3g69mqkt5dmn";
const LOCKER =
  "addr_test1qzttdu6d96klw8xvme7ctwuv0jg7xns0vm35ksv4l722aupyayzk39uascqj78hynwh3ax5w8ch5n9062k0vpnj3dlpsjt6afz";
const BENEFICIARY_HASH = resolvePaymentKeyHash(BENEFICIARY);
const LOCKER_HASH = resolvePaymentKeyHash(LOCKER);

const DATUM: VestPayDatum = {
  beneficiary: BENEFICIARY,
  locker: LOCKER,
  start: NOW - 10 * DAY,
  cliff: NOW - 5 * DAY,
  end: NOW + 5 * DAY,
  recoveryTime: NOW + 10 * DAY,
  total: 10_000_000n,
  claimed: 0n,
};

/** Realistic Conway-era protocol parameters (preprod values). */
const PARAMS = {
  epoch: 0,
  minFeeA: 44,
  minFeeB: 155381,
  maxBlockSize: 90112,
  maxTxSize: 16384,
  maxBlockHeaderSize: 1100,
  keyDeposit: 2000000,
  poolDeposit: 500000000,
  decentralisation: 0,
  minPoolCost: "340000000",
  priceMem: 0.0577,
  priceStep: 0.0000721,
  maxTxExMem: "14000000",
  maxTxExSteps: "10000000000",
  maxBlockExMem: "62000000",
  maxBlockExSteps: "40000000000",
  maxValSize: 5000,
  collateralPercent: 150,
  maxCollateralInputs: 3,
  coinsPerUtxoSize: 4310,
  minFeeRefScriptCostPerByte: 15,
};

/**
 * Dummy V3 cost model (all zeros). The offline builds never evaluate, but the
 * builder still needs a V3 cost model to compute the script-data hash.
 * Production builds read the real cost models from the provider.
 */
const COST_MODELS: number[][] = [[], [], new Array<number>(201).fill(0)];

/**
 * A compiled script to build against. Prefers the real VestPay validator when
 * the blueprint has it; otherwise any bundled spend validator (the giftcard
 * redeem script, before Lane A regenerates) as a structural stand-in — the
 * offline builds never evaluate the script.
 */
function testValidators(): VestPayValidators | null {
  if (hasVestPayBlueprint()) return getBundledValidators();
  if (bundledBlueprint) {
    const spend = bundledBlueprint.validators.find((v) =>
      v.title.endsWith(".spend"),
    );
    if (spend) return { vestPay: spend.compiledCode };
  }
  return null;
}

const validators = testValidators();
const hasScript = validators !== null;

async function testContract(): Promise<VestPayContract> {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: {},
    submitter: {},
    key: { type: "mnemonic", words: TEST_MNEMONIC.split(" ") },
  } as never);
  await wallet.init();
  const changeAddress = await wallet.getChangeAddress();
  return new VestPayContract({
    provider: undefined as never,
    wallet: {
      changeAddress,
      utxos: [
        {
          txHash: "22".repeat(32),
          outputIndex: 0,
          address: changeAddress,
          value: { lovelace: 20_000_000n },
        },
        {
          txHash: "33".repeat(32),
          outputIndex: 0,
          address: changeAddress,
          value: { lovelace: 5_000_000n },
        },
      ],
    },
    network: "preprod",
    validators: validators!,
    evaluator: null,
    params: PARAMS,
    costModels: COST_MODELS,
  });
}

/** A vesting UTxO in the flat Mesh 2.x shape, datum inline as CBOR hex. */
function vestingUtxo(scriptAddress: string, datum: VestPayDatum, lovelace: bigint) {
  return {
    txHash: "11".repeat(32),
    outputIndex: 0,
    address: scriptAddress,
    value: { lovelace },
    datum: {
      type: "inline",
      data: { type: "CBOR", content: serializeVestPayDatum(datum) },
    },
  };
}

describe("VestPay off-chain", () => {
  it.runIf(hasBundledBlueprint())(
    "reports the VestPay validator when bundled, else says so clearly",
    () => {
      if (hasVestPayBlueprint()) {
        const { vestPay } = getBundledValidators();
        expect(vestPay.length).toBeGreaterThan(0);
      } else {
        expect(() => getBundledValidators()).toThrow(/VestPay spend validator not found/);
      }
    },
  );

  it("declares a redeemer ex-units ceiling above the measured script cost", () => {
    // Regression test for the live preprod failure of 11 Dec 2026: the
    // validator needs 446,196 mem / 161,798,046 steps on a claim, but the
    // redeemer ceiling used to be 1M mem / 100M steps, so evaluation failed
    // (first at the node, then at the local evaluator). The ceiling must
    // keep headroom over the measured cost — offline tests never evaluate,
    // so without this pin the constant could silently regress again.
    expect(DEFAULT_EX_UNITS.mem).toBeGreaterThan(MEASURED_CLAIM_EX_UNITS.mem);
    expect(DEFAULT_EX_UNITS.steps).toBeGreaterThanOrEqual(
      1.5 * MEASURED_CLAIM_EX_UNITS.steps,
    );
    // And stay far below the per-tx limits (14M mem / 10B steps).
    expect(DEFAULT_EX_UNITS.mem).toBeLessThan(14_000_000);
    expect(DEFAULT_EX_UNITS.steps).toBeLessThan(10_000_000_000);
  });

  it.runIf(hasScript)("derives a preprod script address from the validator", async () => {
    const contract = await testContract();
    const address = contract.scriptAddress();
    expect(address.startsWith("addr_test")).toBe(true);
    expect(contract.scriptHash()).toMatch(/^[0-9a-f]{56}$/);
  });

  it.runIf(hasScript)("builds a lock transaction offline", async () => {
    const contract = await testContract();
    const built = await contract.lock(DATUM);
    expect(typeof built.tx).toBe("string");
    expect(built.tx.length).toBeGreaterThan(0);
    expect(built.fee).toBeGreaterThan(0n);
    const lockOut = outputOf(built, "vestPayLock");
    expect(lockOut.address).toBe(contract.scriptAddress());
    expect(lockOut.value.lovelace).toBe(DATUM.total);
    // The inline datum on the lock output decodes back to the lock terms.
    const datum = deserializeVestPayDatum(lockOut.datum!.data.content);
    expect(datum).toEqual({ ...DATUM, claimed: 0n });
  });

  it.runIf(hasScript)("refuses to lock an invalid schedule", async () => {
    const contract = await testContract();
    await expect(
      contract.lock({ ...DATUM, cliff: DATUM.start }),
    ).rejects.toThrow(/start < cliff/);
  });

  it.runIf(hasScript)("builds a partial claim with a continuing output", async () => {
    const contract = await testContract();
    // At the schedule midpoint half the total is vested: 5 of 10 ADA.
    const mid = DATUM.start + (DATUM.end - DATUM.start) / 2;
    // The builder slot-aligns `now` (the validator reads `now` from the
    // validity lower bound, which Mesh rounds UP to a slot boundary), so the
    // expected payout is the vested amount at the ALIGNED time, not the raw
    // midpoint — up to ~8 lovelace more over this 15-day schedule.
    const alignedMid = timeAt("preprod", slotAt("preprod", mid, "up"));
    const expectedVested = vestedOf(DATUM, alignedMid);
    const utxo = vestingUtxo(contract.scriptAddress(), DATUM, DATUM.total);
    const built = await contract.claim(utxo as never, { now: mid });
    expect(built.fee).toBeGreaterThan(0n);
    // The beneficiary's key hash must be a required signer of the tx.
    expect(built.tx).toContain(BENEFICIARY_HASH);
    // Explicit payout: the vested amount at the aligned time.
    const paid = outputOf(built, "vestPayPaid");
    expect(paid.address).toBe(BENEFICIARY);
    expect(paid.value.lovelace).toBe(expectedVested);
    // Continuing output: the remainder back to the script, claimed updated to
    // the vested amount at the aligned time.
    const cont = outputOf(built, "vestPayLock");
    expect(cont.address).toBe(contract.scriptAddress());
    expect(cont.value.lovelace).toBe(DATUM.total - expectedVested);
    const datum = deserializeVestPayDatum(cont.datum!.data.content);
    expect(datum.claimed).toBe(expectedVested);
    expect(datum.total).toBe(DATUM.total);
  });

  it.runIf(hasScript)(
    "pays the validator's amount when `now` falls mid-slot (slot-rounding regression)",
    async () => {
      const contract = await testContract();
      // Regression test for the live preprod failure of 11 Dec 2026: a claim
      // built from a wall-clock `now` mid-slot paid `vested(now)`, but the
      // validator reads `now` from the validity lower bound, which Mesh rounds
      // UP to the next slot — up to 1 s later, ~1.4 lovelace/s at 5 ADA over
      // 60 minutes — so the script demanded more than the payout and failed.
      // Pick a `now` half a second into a slot: the validator's `now` is the
      // NEXT slot start, ~500 ms later, and the vested amount there is a few
      // lovelace higher than the naive value at `now`.
      const mid = DATUM.start + (DATUM.end - DATUM.start) / 2;
      const slotStart = timeAt("preprod", slotAt("preprod", mid, "down"));
      const now = slotStart + 500;
      const alignedNow = timeAt("preprod", slotAt("preprod", now, "up"));
      expect(alignedNow).toBe(slotStart + 1000);
      const expectedVested = vestedOf(DATUM, alignedNow);
      const naiveVested = vestedOf(DATUM, now);
      // The fix must matter for this input: the aligned amount is strictly
      // higher than the naive one (otherwise the test proves nothing).
      expect(expectedVested).toBeGreaterThan(naiveVested);
      const utxo = vestingUtxo(contract.scriptAddress(), DATUM, DATUM.total);
      const built = await contract.claim(utxo as never, { now });
      const paid = outputOf(built, "vestPayPaid");
      expect(paid.address).toBe(BENEFICIARY);
      expect(paid.value.lovelace).toBe(expectedVested);
      // The continuing datum must also carry the aligned vested amount, or
      // the validator rejects the continuation as well.
      const cont = outputOf(built, "vestPayLock");
      const datum = deserializeVestPayDatum(cont.datum!.data.content);
      expect(datum.claimed).toBe(expectedVested);
    },
  );

  it.runIf(hasScript)("builds a full claim with no continuing output", async () => {
    const contract = await testContract();
    const utxo = vestingUtxo(contract.scriptAddress(), DATUM, DATUM.total);
    const built = await contract.claim(utxo as never, { now: DATUM.end + DAY });
    expect(built.fee).toBeGreaterThan(0n);
    // Full payout, no continuing output.
    const paid = outputOf(built, "vestPayPaid");
    expect(paid.address).toBe(BENEFICIARY);
    expect(paid.value.lovelace).toBe(10_000_000n);
    expect(() => outputOf(built, "vestPayLock")).toThrow();
  });

  it.runIf(hasScript)("refuses a claim before the cliff", async () => {
    const contract = await testContract();
    const utxo = vestingUtxo(contract.scriptAddress(), DATUM, DATUM.total);
    // 60 s before the cliff: slot alignment (≤1 s) cannot push this over it.
    await expect(contract.claim(utxo as never, { now: DATUM.cliff - 60_000 })).rejects.toThrow(
      /Nothing claimable/,
    );
  });

  it.runIf(hasScript)("builds a cancel after recovery_time", async () => {
    const contract = await testContract();
    const utxo = vestingUtxo(contract.scriptAddress(), DATUM, DATUM.total);
    const built = await contract.cancel(utxo as never, { now: DATUM.recoveryTime });
    expect(built.fee).toBeGreaterThan(0n);
    // The locker's key hash must be a required signer of the tx.
    expect(built.tx).toContain(LOCKER_HASH);
    // Exact funding: due (10 ADA) all goes to the beneficiary, nothing left
    // for the locker, and no continuing output: the vault closes.
    const due = outputOf(built, "vestPayDue");
    expect(due.address).toBe(BENEFICIARY);
    expect(due.value.lovelace).toBe(10_000_000n);
    expect(() => outputOf(built, "vestPayRemainder")).toThrow();
    expect(() => outputOf(built, "vestPayLock")).toThrow();
  });

  it.runIf(hasScript)("splits an overfunded vault on cancel", async () => {
    const contract = await testContract();
    // Vault holds 11 ADA for a 10 ADA schedule: due 10 ADA to the
    // beneficiary, 1 ADA of overfunding back to the locker.
    const utxo = vestingUtxo(contract.scriptAddress(), DATUM, 11_000_000n);
    const built = await contract.cancel(utxo as never, { now: DATUM.recoveryTime });
    const due = outputOf(built, "vestPayDue");
    expect(due.address).toBe(BENEFICIARY);
    expect(due.value.lovelace).toBe(10_000_000n);
    const remainder = outputOf(built, "vestPayRemainder");
    expect(remainder.address).toBe(LOCKER);
    expect(remainder.value.lovelace).toBe(1_000_000n);
  });

  it.runIf(hasScript)("refuses a cancel before recovery_time", async () => {
    const contract = await testContract();
    const utxo = vestingUtxo(contract.scriptAddress(), DATUM, DATUM.total);
    // 60 s before recovery_time: slot alignment (≤1 s) cannot push this
    // over it. (A request 1 ms before recovery_time would legitimately
    // build: the aligned `now` the validator sees is at/after recovery.)
    await expect(
      contract.cancel(utxo as never, { now: DATUM.recoveryTime - 60_000 }),
    ).rejects.toThrow(/Cannot cancel before recovery_time/);
  });
});
