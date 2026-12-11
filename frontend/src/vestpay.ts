// VestPay helpers for the dApp — a frontend-local mirror of the off-chain
// bindings (off-chain/src/datum.ts + contract.ts). It is intentionally NOT
// imported from off-chain/: components compose through the contract
// (blueprint/plutus.json + .env), never through direct imports (AGENTS.md
// Golden rule 5). Keep the two in step; the spec is spec/vestpay.md.
//
// Datum layout (Constr 0, must match blueprint/plutus.json definitions):
//   [beneficiary: Address, locker: Address, start, cliff, end,
//    recovery_time, total, claimed]
// Address = Constr 0 [payment_credential, stake_credential?]
//   Credential (key) = Constr 0 [vkh]; Option: Some = Constr 0 [v], None = Constr 1 []
import {
  applyCborEncoding,
  BrowserWallet,
  deserializeAddress,
  deserializeDatum,
  guard,
  mConStr0,
  mConStr1,
  mPubKeyAddress,
  output,
  resolvePaymentKeyHash,
  resolveScriptHash,
  serializeAddressObj,
  serializeData,
  spend,
  TxBuilder,
  validity,
  type BuiltTx,
  type Data,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
  type PartEntry,
  type PlutusScript,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

export type VestPayDatum = {
  /** Bech32 address of the beneficiary (must be a key address). */
  beneficiary: string;
  /** Bech32 address of the locker (must be a key address). */
  locker: string;
  start: number;
  cliff: number;
  end: number;
  recoveryTime: number;
  total: bigint;
  claimed: bigint;
};

export const MIN_CONTINUING_LOVELACE = 1_500_000n;
export const MIN_PAID_LOVELACE = 1_000_000n;
export const DEFAULT_EX_UNITS = { mem: 1_000_000, steps: 100_000_000 } as const;

export function addressToData(bech32: string): Data {
  let parts: ReturnType<typeof deserializeAddress>;
  try {
    parts = deserializeAddress(bech32);
  } catch {
    throw new Error(`Invalid address "${bech32}": not a bech32 Cardano address`);
  }
  if (!parts.pubKeyHash) {
    throw new Error(
      `Invalid address "${bech32}": payment credential must be a key hash (script addresses cannot sign)`,
    );
  }
  if (parts.stakeScriptCredentialHash) {
    throw new Error(`Invalid address "${bech32}": script stake credentials are not supported`);
  }
  return mPubKeyAddress(parts.pubKeyHash, parts.stakeCredentialHash || undefined);
}

export function addressFromData(data: Data, networkId: 0 | 1 = 0): string {
  const obj = data as unknown as Record<string, unknown>;
  const hasOwnConstructor = Object.prototype.hasOwnProperty.call(obj, "constructor");
  const json =
    Array.isArray(obj["fields"]) && hasOwnConstructor
      ? data
      : deserializeDatum(serializeData(data));
  return serializeAddressObj(json as never, networkId);
}

export function validateVestPayDatum(d: VestPayDatum): void {
  addressToData(d.beneficiary);
  addressToData(d.locker);
  for (const [name, v] of [
    ["start", d.start],
    ["cliff", d.cliff],
    ["end", d.end],
    ["recoveryTime", d.recoveryTime],
  ] as const) {
    if (!Number.isSafeInteger(v) || v < 0) {
      throw new Error(`Invalid datum: ${name} must be a non-negative integer (POSIX ms)`);
    }
  }
  if (!(d.start < d.cliff)) throw new Error(`Invalid schedule: require start < cliff`);
  if (!(d.cliff <= d.end)) throw new Error(`Invalid schedule: require cliff <= end`);
  if (!(d.end <= d.recoveryTime)) throw new Error(`Invalid schedule: require end <= recovery_time`);
  if (d.total <= 0n) throw new Error(`Invalid datum: total must be > 0`);
  if (d.claimed < 0n || d.claimed > d.total) {
    throw new Error(`Invalid datum: claimed must satisfy 0 <= claimed <= total`);
  }
}

export function vestPayDatumToData(d: VestPayDatum): Data {
  return mConStr0([
    addressToData(d.beneficiary),
    addressToData(d.locker),
    d.start,
    d.cliff,
    d.end,
    d.recoveryTime,
    d.total,
    d.claimed,
  ]);
}

export function serializeVestPayDatum(d: VestPayDatum): string {
  return serializeData(vestPayDatumToData(d));
}

function intField(f: unknown): bigint {
  if (typeof f === "bigint") return f;
  if (typeof f === "number") return BigInt(f);
  if (f !== null && typeof f === "object" && "int" in f) {
    const v = (f as { int: unknown }).int;
    if (typeof v === "bigint") return v;
    if (typeof v === "number") return BigInt(v);
  }
  throw new Error(`Invalid datum: expected an integer field`);
}

function msField(f: unknown, name: string): number {
  const v = intField(f);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Invalid datum: ${name} exceeds safe integer range`);
  }
  return Number(v);
}

export function deserializeVestPayDatum(data: Data | string, networkId: 0 | 1 = 0): VestPayDatum {
  let fields: unknown[];
  if (typeof data === "string") {
    const decoded = deserializeDatum(data) as unknown as { fields?: unknown };
    if (!Array.isArray(decoded.fields)) {
      throw new Error("Invalid datum: CBOR did not decode to a constructor");
    }
    fields = decoded.fields;
  } else {
    const obj = data as unknown as { fields?: unknown };
    if (!Array.isArray(obj.fields)) {
      throw new Error("Invalid datum: Data value has no fields array");
    }
    fields = obj.fields;
  }
  if (fields.length !== 8) {
    throw new Error(`Invalid datum: expected Constr 0 with 8 fields, got ${fields.length}`);
  }
  return {
    beneficiary: addressFromData(fields[0] as Data, networkId),
    locker: addressFromData(fields[1] as Data, networkId),
    start: msField(fields[2], "start"),
    cliff: msField(fields[3], "cliff"),
    end: msField(fields[4], "end"),
    recoveryTime: msField(fields[5], "recovery_time"),
    total: intField(fields[6]),
    claimed: intField(fields[7]),
  };
}

export function vestedAmount(
  total: bigint,
  start: number,
  cliff: number,
  end: number,
  now: number,
): bigint {
  if (now < cliff) return 0n;
  if (now >= end) return total;
  return (total * BigInt(now - start)) / BigInt(end - start);
}

export function vestedOf(datum: VestPayDatum, now: number): bigint {
  return vestedAmount(datum.total, datum.start, datum.cliff, datum.end, now);
}

export function claimableOf(datum: VestPayDatum, now: number): bigint {
  const vested = vestedOf(datum, now);
  return vested > datum.claimed ? vested - datum.claimed : 0n;
}

export function remainderOf(datum: VestPayDatum, now: number): bigint {
  return datum.total - vestedOf(datum, now);
}

// --- Blueprint ---------------------------------------------------------------

export type Blueprint = {
  validators: { title: string; compiledCode: string; hash?: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export type VestPayScript = {
  script: PlutusScript;
  hash: string;
};

/**
 * Pull the vestpay (spend) validator out of a blueprint. The blueprint's
 * `compiledCode` is single-CBOR-wrapped; Mesh expects double-CBOR-encoded
 * code, so the wrap is applied here (verified against the blueprint's own
 * `hash` field).
 */
export function getVestPayScript(blueprint: Blueprint): VestPayScript {
  const validator = blueprint.validators.find(
    (v) => v.title.toLowerCase().includes("vestpay") && v.title.endsWith(".spend"),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`VestPay spend validator not found in blueprint. Available: ${known}`);
  }
  const script: PlutusScript = {
    code: applyCborEncoding(validator.compiledCode),
    version: "V3",
  };
  return { script, hash: resolveScriptHash(script.code, "V3") };
}

// --- UTxO shape helpers (Mesh 2.x flat shape, nested fallback) --------------

export function utxoAddress(utxo: UTxO): string {
  const u = utxo as unknown as Record<string, unknown>;
  if (typeof u["address"] === "string") return u["address"] as string;
  const output = u["output"] as Record<string, unknown> | undefined;
  if (output && typeof output["address"] === "string") return output["address"] as string;
  throw new Error("UTxO has no address");
}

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

export function utxoLovelace(utxo: UTxO): bigint | undefined {
  const u = utxo as unknown as Record<string, unknown>;
  const value = u["value"] as Record<string, unknown> | undefined;
  if (value && typeof value["lovelace"] === "bigint") return value["lovelace"] as bigint;
  const output = u["output"] as Record<string, unknown> | undefined;
  const amount = output?.["amount"] as { unit: string; quantity: string }[] | undefined;
  const entry = amount?.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : undefined;
}

export function utxoRef(utxo: UTxO): string {
  const u = utxo as unknown as Record<string, unknown>;
  if (typeof u["txHash"] === "string") return `${u["txHash"]}#${u["outputIndex"]}`;
  const input = u["input"] as Record<string, unknown> | undefined;
  return `${input?.["txHash"]}#${input?.["outputIndex"]}`;
}

export function datumOf(utxo: UTxO, networkId: 0 | 1 = 0): VestPayDatum {
  const hex = utxoDatumHex(utxo);
  if (hex === undefined) throw new Error("UTxO carries no inline datum");
  return deserializeVestPayDatum(hex, networkId);
}

// --- Transaction builders ----------------------------------------------------

export type VestPayProvider = IFetcher & ISubmitter;

export function scriptAddressOf(
  script: PlutusScript,
  network: NetworkInput,
  provider?: VestPayProvider,
): string {
  const builder = new TxBuilder({ network, ...(provider ? { provider } : {}) });
  return builder.scriptAddress({ code: script.code, version: script.version });
}

export async function buildLockTx(
  builder: TxBuilder,
  wallet: TxWallet,
  scriptAddr: string,
  params: Omit<VestPayDatum, "claimed">,
): Promise<BuiltTx> {
  const datum: VestPayDatum = { ...params, claimed: 0n };
  validateVestPayDatum(datum);
  return builder.build(
    [
      output({
        address: scriptAddr,
        value: { lovelace: params.total },
        datum: { type: "inline", data: vestPayDatumToData(datum) },
        label: "vestPayLock",
      }),
    ],
    { payer: wallet },
  );
}

export async function buildClaimTx(
  builder: TxBuilder,
  wallet: TxWallet,
  vestingUtxo: UTxO,
  script: PlutusScript,
  opts: { now?: number; networkId?: 0 | 1 } = {},
): Promise<BuiltTx> {
  const datum = datumOf(vestingUtxo, opts.networkId ?? 0);
  validateVestPayDatum(datum);
  const now = opts.now ?? Date.now();
  const vested = vestedOf(datum, now);
  const paid = claimableOf(datum, now);
  if (paid <= 0n) {
    throw new Error(
      `Nothing claimable at ${new Date(now).toISOString()}: vested=${vested}, already claimed=${datum.claimed}`,
    );
  }
  if (paid < MIN_PAID_LOVELACE) {
    throw new Error(
      `Claimable ${paid} lovelace is below the min-UTxO floor for a payout output (${MIN_PAID_LOVELACE}); wait until more has vested`,
    );
  }
  const remainder = remainderOf(datum, now);
  if (remainder > 0n && remainder < MIN_CONTINUING_LOVELACE) {
    throw new Error(
      `Remainder ${remainder} lovelace is below the min-UTxO floor (${MIN_CONTINUING_LOVELACE}); claim the full amount after end instead`,
    );
  }
  const parts: PartEntry[] = [
    spend.plutus({
      utxo: vestingUtxo,
      script,
      redeemer: { data: mConStr0([]), exUnits: { ...DEFAULT_EX_UNITS } },
      label: "vestPay",
    }),
    guard.pubKey({ keyHash: resolvePaymentKeyHash(datum.beneficiary) }),
    validity({ from: now }),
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
  return builder.build(parts, { payer: wallet });
}

export async function buildCancelTx(
  builder: TxBuilder,
  wallet: TxWallet,
  vestingUtxo: UTxO,
  script: PlutusScript,
  opts: { now?: number; networkId?: 0 | 1 } = {},
): Promise<BuiltTx> {
  const datum = datumOf(vestingUtxo, opts.networkId ?? 0);
  validateVestPayDatum(datum);
  const now = opts.now ?? Date.now();
  if (now < datum.recoveryTime) {
    throw new Error(
      `Cannot cancel before recovery_time (${new Date(datum.recoveryTime).toISOString()})`,
    );
  }
  const due = vestedOf(datum, now) - datum.claimed;
  const vault = utxoLovelace(vestingUtxo);
  if (vault === undefined) throw new Error("Vault UTxO holds no lovelace");
  if (vault < due) {
    throw new Error(`Vault is underfunded: holds ${vault} lovelace but ${due} is due to the beneficiary`);
  }
  const lockerShare = vault - due;
  const parts: PartEntry[] = [
    spend.plutus({
      utxo: vestingUtxo,
      script,
      redeemer: { data: mConStr1([]), exUnits: { ...DEFAULT_EX_UNITS } },
      label: "vestPay",
    }),
    guard.pubKey({ keyHash: resolvePaymentKeyHash(datum.locker) }),
    validity({ from: now }),
  ];
  if (due > 0n) {
    parts.push(
      output({ address: datum.beneficiary, value: { lovelace: due }, label: "vestPayDue" }),
    );
  }
  if (lockerShare > 0n) {
    parts.push(
      output({ address: datum.locker, value: { lovelace: lockerShare }, label: "vestPayRemainder" }),
    );
  }
  return builder.build(parts, { payer: wallet });
}

export { BrowserWallet };
