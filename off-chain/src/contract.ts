import {
  applyCborEncoding,
  BuiltTx,
  guard,
  mConStr0,
  mConStr1,
  output,
  resolvePaymentKeyHash,
  resolveScriptHash,
  slotAt,
  spend,
  timeAt,
  TxBuilder,
  TxWallet,
  UTxO,
  validity,
  type Data,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
  type PartEntry,
  type PayerSnapshot,
  type PlutusScript,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  claimableOf,
  deserializeVestPayDatum,
  MIN_CONTINUING_LOVELACE,
  MIN_PAID_LOVELACE,
  remainderOf,
  validateVestPayDatum,
  vestedOf,
  vestPayDatumToData,
  type VestPayDatum,
} from "./datum.js";

// Core, framework-agnostic bindings for the VestPay contract. This module has
// no Node-only dependencies (no `fs`), so it is safe to import in a browser
// frontend as well as a backend. The on-chain blueprint is bundled in at build
// time from ../blueprint/plutus.json (see scripts/bundle-blueprint.mjs), so the
// contract always knows its validator — consumers never supply script bytes.

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The compiled validator the VestPay flow needs. */
export type VestPayValidators = {
  /**
   * Compiled code of the `vestpay` spending validator, exactly as it appears
   * in the blueprint (`compiledCode`, single-CBOR-wrapped). The contract
   * applies the second CBOR wrapping Mesh expects internally.
   */
  vestPay: string;
};

// Aiken prefixes validator titles with their module name, e.g.
// "vestpay.vest_pay.spend". We match on the "<validator>.<purpose>" suffix so
// the lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/**
 * Pull the vestpay (spend) validator out of a blueprint. Accepts any title
 * containing "vestpay" that ends in ".spend" (e.g. "vestpay.vest_pay.spend",
 * "vestpay.spend"), so a rename of the Aiken module does not break the
 * off-chain side as long as the validator stays a vestpay spend validator.
 */
export function getVestPayValidators(blueprint: Blueprint): VestPayValidators {
  const validator = blueprint.validators.find(
    (v) =>
      v.title.toLowerCase().includes("vestpay") && v.title.endsWith(".spend"),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `VestPay spend validator not found in blueprint. Available: ${known}. ` +
        `Build the on-chain component (its \`just build\` writes ../blueprint/plutus.json).`,
    );
  }
  return { vestPay: validator.compiledCode };
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** Whether the bundled blueprint carries the VestPay validator. */
export function hasVestPayBlueprint(): boolean {
  if (bundledBlueprint === null) return false;
  try {
    getVestPayValidators(bundledBlueprint);
    return true;
  } catch {
    return false;
  }
}

/**
 * The VestPay validator bundled at build time. Throws if none was bundled —
 * build the on-chain component and run the off-chain `just build`, or pass
 * `validators` to the contract explicitly.
 */
export function getBundledValidators(): VestPayValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`; or pass `validators` to VestPayContract.",
    );
  }
  return getVestPayValidators(bundledBlueprint);
}

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, KoiosProvider, YaciProvider, ...) is both.
 */
export type VestPayProvider = IFetcher & ISubmitter;

/** The `Claim` redeemer (beneficiary withdraws the vested portion). */
export function claimRedeemer(): Data {
  return mConStr0([]);
}

/** The `Cancel` redeemer (locker recovers the remainder after recoveryTime). */
export function cancelRedeemer(): Data {
  return mConStr1([]);
}

/**
 * Mesh 2.x UTxOs are flat (`{ txHash, outputIndex, address, value, datum }`),
 * but inputs are also accepted in the older nested form
 * (`{ input: { txHash, outputIndex }, output: { address, amount, plutusData } }`).
 * These helpers read an address / inline datum from either shape, so the
 * contract works with whatever the provider returns.
 */
export function utxoAddress(utxo: UTxO): string {
  const u = utxo as unknown as Record<string, unknown>;
  if (typeof u["address"] === "string") return u["address"] as string;
  const output = u["output"] as Record<string, unknown> | undefined;
  if (output && typeof output["address"] === "string") return output["address"] as string;
  throw new Error(`UTxO has no address: ${JSON.stringify(utxo)}`);
}

/** CBOR hex of the UTxO's inline datum, or undefined when it holds none. */
export function utxoDatumHex(utxo: UTxO): string | undefined {
  const u = utxo as unknown as Record<string, unknown>;
  const datum = u["datum"] as Record<string, unknown> | undefined;
  if (datum && datum["type"] === "inline") {
    const data = datum["data"];
    if (typeof data === "string") return data;
    if (data && typeof data === "object") {
      const content = (data as Record<string, unknown>)["content"];
      if (typeof content === "string") return content;
    }
  }
  const output = u["output"] as Record<string, unknown> | undefined;
  const plutusData = output?.["plutusData"];
  if (typeof plutusData === "string") return plutusData;
  return undefined;
}

/** Lovelace held by a UTxO, in either shape. */
export function utxoLovelace(utxo: UTxO): bigint | undefined {
  const u = utxo as unknown as Record<string, unknown>;
  const value = u["value"] as Record<string, unknown> | undefined;
  if (value && typeof value["lovelace"] === "bigint") return value["lovelace"] as bigint;
  const output = u["output"] as Record<string, unknown> | undefined;
  const amount = output?.["amount"] as { unit: string; quantity: string }[] | undefined;
  const entry = amount?.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : undefined;
}

function utxoRefOf(utxo: UTxO): string {
  const u = utxo as unknown as Record<string, unknown>;
  if (typeof u["txHash"] === "string") return `${u["txHash"]}#${u["outputIndex"]}`;
  const input = u["input"] as Record<string, unknown> | undefined;
  return `${input?.["txHash"]}#${input?.["outputIndex"]}`;
}

/**
 * Default execution-units budget declared on the spend redeemers. It is a
 * CEILING, not the final cost: when the builder has an evaluator (the
 * production path), the script is still evaluated, and the build fails with
 * EXUNITS_TOO_LOW if the script needs more than this. The ceiling only lets
 * fully-offline builds (evaluator: null, used by the tests) complete.
 *
 * Measured live on the preprod demo claim (11 Dec 2026): the validator needs
 * 446,196 mem / 161,798,046 steps — the folds over inputs/outputs and datum
 * checks cost far more steps than the 100M ceiling this constant used to
 * declare, so a claim built with that ceiling failed evaluation (first at
 * the node, then at the local evaluator). The ceiling below keeps ~2x
 * headroom over the measured cost while staying far below the per-tx limits
 * (14M mem / 10B steps). The fee grows with the declared budget
 * (~0.08 ADA at preprod prices), so do not inflate it further without need.
 */
export const DEFAULT_EX_UNITS = { mem: 1_000_000, steps: 300_000_000 } as const;

/** Measured script cost of the preprod demo claim (11 Dec 2026). See above. */
export const MEASURED_CLAIM_EX_UNITS = { mem: 446_196, steps: 161_798_046 } as const;

export type VestPayContractInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give a MeshWallet the same provider object: its UTxO reads are cached for
   * 10 s, and a submit through this provider clears that cache.
   */
  provider: VestPayProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet (backend)
   * or a CIP-30 wallet API (frontend). Tests may pass a `PayerSnapshot`
   * (`{ changeAddress, utxos }`) instead, for a fully offline build.
   */
  wallet: TxWallet | PayerSnapshot;
  /**
   * Compiled validator, for tests or for a caller that already holds the
   * blueprint. Defaults to the validator bundled at build time.
   */
  validators?: VestPayValidators;
  /**
   * Evaluator override. Defaults to Mesh's local evaluator. Pass `null` for
   * a fully offline build (redeemers keep their declared ex-units) — used by
   * the offline tests; a real submission should evaluate.
   */
  evaluator?: ConstructorParameters<typeof TxBuilder>[0]["evaluator"];
  /**
   * Protocol parameters override, for offline builds. When given (together
   * with `evaluator: null` and a payer snapshot), `build` performs no I/O.
   */
  params?: ConstructorParameters<typeof TxBuilder>[0]["params"];
  /**
   * Cost models override, for offline builds that run a Plutus script: the
   * builder needs a V3 cost model to compute the script-data hash even when
   * it does not evaluate. Production builds read them from the provider.
   */
  costModels?: ConstructorParameters<typeof TxBuilder>[0]["costModels"];
};

export type LockParams = {
  /** Bech32 address of the beneficiary (must be a key address). */
  beneficiary: string;
  /** Bech32 address of the locker (must be a key address). */
  locker: string;
  /** POSIX ms: vesting starts. */
  start: number;
  /** POSIX ms: before this, nothing is vested. */
  cliff: number;
  /** POSIX ms: at/after this, the full total is vested. */
  end: number;
  /** POSIX ms: at/after this, the locker may cancel. */
  recoveryTime: number;
  /** Lovelace to vest. */
  total: bigint;
};

export class VestPayContract {
  private readonly provider: VestPayProvider;
  private readonly payer: TxWallet | PayerSnapshot;
  private readonly builder: TxBuilder;
  private readonly network: NetworkInput;
  private readonly vestPayCompiledCode: string;

  constructor(input: VestPayContractInput) {
    this.provider = input.provider;
    this.payer = input.wallet;
    this.network = input.network;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator: no provider evaluation endpoint needed.
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
      ...(input.evaluator !== undefined ? { evaluator: input.evaluator } : {}),
      ...(input.params !== undefined ? { params: input.params } : {}),
      ...(input.costModels !== undefined ? { costModels: input.costModels } : {}),
    });
    const validators = input.validators ?? getBundledValidators();
    // The blueprint's `compiledCode` is single-CBOR-wrapped; every Mesh
    // script function (hash, address, spend) expects double-CBOR-encoded
    // code — the form `applyParamsToScript` returns. Verified against the
    // blueprint's own `hash` field: without this wrap the derived hash does
    // NOT match (9e0457d1… vs the blueprint's 0ca4d4c9…).
    this.vestPayCompiledCode = applyCborEncoding(validators.vestPay);
  }

  /** The vestpay script in the form MeshJS expects. */
  private vestPayScript(): PlutusScript {
    return { code: this.vestPayCompiledCode, version: LANGUAGE_VERSION };
  }

  /** Script hash of the vestpay validator (28-byte hex). */
  scriptHash(): string {
    return resolveScriptHash(this.vestPayCompiledCode, LANGUAGE_VERSION);
  }

  /**
   * Align a POSIX-ms `now` to the slot boundary the validator will actually
   * see. Mesh converts `validity({ from: now })` with `slotAt(network, now,
   * "up")`, and the ledger reports the validity lower bound as the POSIX
   * time of that slot's start — so the validator's `now` is
   * `timeAt(slotAt(now, "up"))`, up to one slot later than the wall clock
   * (1 s on preprod). At 5 ADA over 60 minutes that is ~1.4 lovelace per
   * second of drift, enough to make the validator demand MORE than the
   * off-chain payout and fail the script (seen live on preprod, 11 Dec 2026:
   * a claim built from `Date.now()` evaluated with a ~1 s later `now`).
   * Every time-dependent calculation — `paid`, the continuing datum's
   * `claimed`, and the validity range itself — must use THIS aligned value,
   * never the raw wall clock, so the builder and the validator agree exactly.
   */
  alignNow(now: number): number {
    return timeAt(this.network, slotAt(this.network, now, "up"));
  }

  /**
   * Bech32 address of the vestpay script. Pure: no wallet or network access,
   * so it is safe to call from a frontend to preview an address.
   */
  scriptAddress(): string {
    return this.builder.scriptAddress({
      code: this.vestPayCompiledCode,
      version: LANGUAGE_VERSION,
    });
  }

  /** Decode the VestPay datum carried by a script UTxO (inline datum). */
  static datumOf(utxo: UTxO): VestPayDatum {
    const hex = utxoDatumHex(utxo);
    if (hex === undefined) {
      throw new Error(
        `UTxO ${utxoRefOf(utxo)} carries no inline datum`,
      );
    }
    return deserializeVestPayDatum(hex);
  }

  /**
   * Build a transaction that locks `total` lovelace at the vestpay script
   * address with a `VestPayDatum` (`claimed = 0`). Validates the schedule
   * invariants off-chain before building. Returns the built, UNSIGNED
   * transaction: `await built.sign()` then `await built.submit()`.
   */
  lock = async (params: LockParams): Promise<BuiltTx> => {
    const datum: VestPayDatum = { ...params, claimed: 0n };
    validateVestPayDatum(datum);
    return this.builder.build(
      [
        output({
          address: this.scriptAddress(),
          value: { lovelace: params.total },
          datum: { type: "inline", data: vestPayDatumToData(datum) },
          label: "vestPayLock",
        }),
      ],
      { payer: this.payer },
    );
  };

  /**
   * Build a transaction that lets the beneficiary claim what has vested by
   * `now` (default: now). The validator forces an explicit output to the
   * beneficiary address of at least `paid = vested(now) - claimed`, so the
   * payer MUST be the beneficiary's wallet. The remainder, if any, returns
   * to the script with `claimed` updated to the vested amount. Refuses
   * (before building) when nothing is claimable, when `paid` is below the
   * min-UTxO floor for a payout output, or when the remainder would fall
   * below the min-UTxO floor for a continuing output.
   *
   * `now` is slot-aligned first (see `alignNow`): the validator reads `now`
   * from the validity-range lower bound, which Mesh rounds UP to a slot
   * boundary, so all amounts are computed at the aligned time.
   */
  claim = async (
    vestingUtxo: UTxO,
    opts: { now?: number } = {},
  ): Promise<BuiltTx> => {
    const datum = VestPayContract.datumOf(vestingUtxo);
    validateVestPayDatum(datum);
    const now = this.alignNow(opts.now ?? Date.now());
    const vested = vestedOf(datum, now);
    const paid = claimableOf(datum, now);
    if (paid <= 0n) {
      throw new Error(
        `Nothing claimable at ${new Date(now).toISOString()}: vested=${vested}, already claimed=${datum.claimed} (cliff=${new Date(datum.cliff).toISOString()}, end=${new Date(datum.end).toISOString()})`,
      );
    }
    if (paid < MIN_PAID_LOVELACE) {
      throw new Error(
        `Claimable ${paid} lovelace is below the min-UTxO floor for a payout output (${MIN_PAID_LOVELACE}); ` +
          `wait until more has vested`,
      );
    }
    const remainder = remainderOf(datum, now);
    if (remainder > 0n && remainder < MIN_CONTINUING_LOVELACE) {
      throw new Error(
        `Remainder ${remainder} lovelace is below the min-UTxO floor (${MIN_CONTINUING_LOVELACE}); ` +
          `claim the full amount after end (${new Date(datum.end).toISOString()}) instead`,
      );
    }

    const parts: PartEntry[] = [
      spend.plutus({
        utxo: vestingUtxo,
        script: this.vestPayScript(),
        redeemer: { data: claimRedeemer(), exUnits: { ...DEFAULT_EX_UNITS } },
        label: "vestPay",
      }),
      // The beneficiary must sign: the validator reads extra_signatories.
      guard.pubKey({ keyHash: resolvePaymentKeyHash(datum.beneficiary) }),
      validity({ from: now }),
      // Explicit payout: the validator requires >= paid to the beneficiary
      // address (relying on change alone is not deterministic).
      output({
        address: datum.beneficiary,
        value: { lovelace: paid },
        label: "vestPayPaid",
      }),
    ];
    if (remainder > 0n) {
      parts.push(
        output({
          address: utxoAddress(vestingUtxo),
          value: { lovelace: remainder },
          datum: {
            type: "inline",
            data: vestPayDatumToData({ ...datum, claimed: vested }),
          },
          label: "vestPayLock",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.payer });
  };

  /**
   * Build a transaction that lets the locker settle the vault after
   * `recoveryTime` (default `now`). Per the spec, the validator forces an
   * explicit split — NOT "remainder to change": `due = vested(now) - claimed`
   * (which equals `total - claimed` once `now >= recovery_time >= end`) goes
   * to the beneficiary address, and `vault - due` (any overfunding) goes to
   * the locker address. No continuing output; the vault closes. The payer
   * MUST be the locker's wallet. Refuses (before building) when `now` is
   * before `recoveryTime` or the vault is underfunded (`vault < due`).
   *
   * `now` is slot-aligned first (see `alignNow`), same as `claim`: the
   * validator's `due` is computed at the aligned time.
   */
  cancel = async (
    vestingUtxo: UTxO,
    opts: { now?: number } = {},
  ): Promise<BuiltTx> => {
    const datum = VestPayContract.datumOf(vestingUtxo);
    validateVestPayDatum(datum);
    const now = this.alignNow(opts.now ?? Date.now());
    if (now < datum.recoveryTime) {
      throw new Error(
        `Cannot cancel before recovery_time (${new Date(datum.recoveryTime).toISOString()}); now is ${new Date(now).toISOString()}`,
      );
    }
    const due = vestedOf(datum, now) - datum.claimed;
    const vault = utxoLovelace(vestingUtxo);
    if (vault === undefined) {
      throw new Error(`Vault UTxO ${utxoRefOf(vestingUtxo)} holds no lovelace`);
    }
    if (vault < due) {
      throw new Error(
        `Vault is underfunded: holds ${vault} lovelace but ${due} is due to the beneficiary`,
      );
    }
    const lockerShare = vault - due;

    const parts: PartEntry[] = [
      spend.plutus({
        utxo: vestingUtxo,
        script: this.vestPayScript(),
        redeemer: { data: cancelRedeemer(), exUnits: { ...DEFAULT_EX_UNITS } },
        label: "vestPay",
      }),
      guard.pubKey({ keyHash: resolvePaymentKeyHash(datum.locker) }),
      validity({ from: now }),
    ];
    if (due > 0n) {
      parts.push(
        output({
          address: datum.beneficiary,
          value: { lovelace: due },
          label: "vestPayDue",
        }),
      );
    }
    if (lockerShare > 0n) {
      parts.push(
        output({
          address: datum.locker,
          value: { lovelace: lockerShare },
          label: "vestPayRemainder",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.payer });
  };

  /**
   * Find the vesting UTxO produced by a `lock` transaction: the output
   * carrying an inline datum (the one locked at the script address).
   */
  getVestingUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => utxoDatumHex(u) !== undefined);
  };

  /** All UTxOs currently sitting at the vestpay script address. */
  listVestingUtxos = async (): Promise<UTxO[]> => {
    return this.provider.fetchAddressUTxOs(this.scriptAddress());
  };
}
