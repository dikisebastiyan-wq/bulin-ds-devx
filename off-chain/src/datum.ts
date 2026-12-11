import {
  deserializeAddress,
  mConStr0,
  mPubKeyAddress,
  serializeAddressObj,
  serializeData,
  deserializeDatum,
  type Data,
} from "@meshsdk/core";

/**
 * Off-chain mirror of the on-chain `VestPayDatum` (see `spec/vestpay.md`).
 *
 * Layout (Constr 0, field order is the contract with the validator — it MUST
 * match the datum definition in `blueprint/plutus.json`):
 *   [beneficiary, locker, start, cliff, end, recovery_time, total, claimed]
 *
 * `beneficiary` / `locker` are **Cardano `Address`es** (CIP-19 bech32,
 * payment credential + optional stake credential) — NOT raw key hashes.
 * Address serialisation, per `blueprint/plutus.json` definitions:
 *   Address           = Constr 0 [payment_credential, stake_credential]
 *   Credential (key)  = Constr 0 [verification_key_hash]
 *   Credential (scr)  = Constr 1 [script_hash]
 *   Option<StakeCredential>: Some = Constr 0 [stake_credential],
 *                            None = Constr 1 []
 *   StakeCredential (Inline) = Constr 0 [credential]
 *
 * Mesh 2.x note: `mConStr0` takes byte arrays as RAW hex strings and integers
 * as raw numbers/bigints. `deserializeDatum` returns `{ constructor, fields }`
 * with `{bytes}` / `{int}` field shapes. `mPubKeyAddress` builds the whole
 * Address constructor (including the stake part) from key hashes.
 */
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

/** Floor (lovelace) a continuing output needs to exist on chain. */
export const MIN_CONTINUING_LOVELACE = 1_500_000n;

/** Floor (lovelace) for the explicit payout output of a claim. */
export const MIN_PAID_LOVELACE = 1_000_000n;

/**
 * Encode a bech32 address as `Address` datum data. Only key payment
 * credentials (and key stake credentials, when present) are supported — the
 * validator authorises actors by key signature, so a script actor can never
 * sign (see spec § Out of scope).
 */
export function addressToData(bech32: string): Data {
  let parts: ReturnType<typeof deserializeAddress>;
  try {
    parts = deserializeAddress(bech32);
  } catch {
    throw new Error(`Invalid VestPay address "${bech32}": not a bech32 Cardano address`);
  }
  if (!parts.pubKeyHash) {
    throw new Error(
      `Invalid VestPay address "${bech32}": payment credential must be a key hash (script addresses cannot sign)`,
    );
  }
  if (parts.stakeScriptCredentialHash) {
    throw new Error(
      `Invalid VestPay address "${bech32}": script stake credentials are not supported`,
    );
  }
  return mPubKeyAddress(
    parts.pubKeyHash,
    parts.stakeCredentialHash || undefined,
  );
}

/**
 * Decode `Address` datum data back to bech32. `networkId` 0 = test networks
 * (`addr_test…`), 1 = mainnet (`addr…`). Accepts both the `mConStr` object
 * shape (`{alternative, fields}`) and the `deserializeDatum` shape
 * (`{constructor, fields}`).
 */
export function addressFromData(data: Data, networkId: 0 | 1 = 0): string {
  const obj = data as unknown as Record<string, unknown>;
  let json: unknown;
  // NB: `"constructor" in obj` is true for EVERY plain object (it is on
  // Object.prototype) — test own-property only.
  const hasOwnConstructor = Object.prototype.hasOwnProperty.call(obj, "constructor");
  if (Array.isArray(obj["fields"]) && hasOwnConstructor) {
    json = data;
  } else {
    // mConStr form: normalise through CBOR first.
    json = deserializeDatum(serializeData(data));
  }
  return serializeAddressObj(json as never, networkId);
}

/**
 * Throws unless the schedule satisfies the protocol invariants
 * (`spec/vestpay.md`): `start < cliff <= end <= recovery_time`,
 * `total > 0`, `0 <= claimed <= total`, and both actors are valid key
 * addresses. Called by every transaction builder BEFORE anything is submitted.
 */
export function validateVestPayDatum(d: VestPayDatum): void {
  // addressToData throws with a clear message for anything that is not a
  // usable key address.
  addressToData(d.beneficiary);
  addressToData(d.locker);
  for (const [name, v] of [
    ["start", d.start],
    ["cliff", d.cliff],
    ["end", d.end],
    ["recoveryTime", d.recoveryTime],
  ] as const) {
    if (!Number.isSafeInteger(v) || v < 0) {
      throw new Error(`Invalid VestPay datum: ${name} must be a non-negative integer (POSIX ms)`);
    }
  }
  if (!(d.start < d.cliff)) {
    throw new Error(
      `Invalid VestPay schedule: require start < cliff (got start=${d.start}, cliff=${d.cliff})`,
    );
  }
  if (!(d.cliff <= d.end)) {
    throw new Error(
      `Invalid VestPay schedule: require cliff <= end (got cliff=${d.cliff}, end=${d.end})`,
    );
  }
  if (!(d.end <= d.recoveryTime)) {
    throw new Error(
      `Invalid VestPay schedule: require end <= recovery_time (got end=${d.end}, recoveryTime=${d.recoveryTime})`,
    );
  }
  if (d.total <= 0n) {
    throw new Error(`Invalid VestPay datum: total must be > 0 (got ${d.total})`);
  }
  if (d.claimed < 0n || d.claimed > d.total) {
    throw new Error(
      `Invalid VestPay datum: claimed must satisfy 0 <= claimed <= total (got claimed=${d.claimed}, total=${d.total})`,
    );
  }
}

/** Encode a datum to Mesh `Data` (Constr 0, see module doc). */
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

/** Serialize a datum to CBOR hex (e.g. for tests / debugging). */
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
  throw new Error(`Invalid VestPay datum: expected an integer field, got ${JSON.stringify(f)}`);
}

function msField(f: unknown, name: string): number {
  const v = intField(f);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Invalid VestPay datum: ${name} exceeds safe integer range`);
  }
  return Number(v);
}

/**
 * Decode a datum from Mesh `Data` (the inverse of `vestPayDatumToData`) or
 * from its CBOR hex. Accepts both the `mConStr0` object shape
 * (`{alternative, fields}` with raw values) and the `deserializeDatum`
 * shape (`{constructor, fields}` with `{bytes}` / `{int}` values).
 * `networkId` selects the bech32 HRP of the decoded addresses (0 = test).
 */
export function deserializeVestPayDatum(
  data: Data | string,
  networkId: 0 | 1 = 0,
): VestPayDatum {
  let fields: unknown[];
  if (typeof data === "string") {
    const decoded = deserializeDatum(data) as unknown as {
      constructor?: unknown;
      fields?: unknown;
    };
    if (!Array.isArray(decoded.fields)) {
      throw new Error("Invalid VestPay datum: CBOR did not decode to a constructor");
    }
    fields = decoded.fields;
  } else {
    const obj = data as unknown as { alternative?: unknown; fields?: unknown };
    if (!Array.isArray(obj.fields)) {
      throw new Error("Invalid VestPay datum: Data value has no fields array");
    }
    fields = obj.fields;
  }
  if (fields.length !== 8) {
    throw new Error(
      `Invalid VestPay datum: expected Constr 0 with 8 fields, got ${fields.length} fields`,
    );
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

/**
 * Quantity vested by `now`, mirroring the on-chain formula
 * (`spec/vestpay.md`): 0 before the cliff, linear between start and end,
 * the full total at/after end. Floored via BigInt division, non-decreasing
 * in `now`. Caller guarantees `start < cliff <= end`.
 */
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

/** Vested amount of a datum at `now`. */
export function vestedOf(datum: VestPayDatum, now: number): bigint {
  return vestedAmount(datum.total, datum.start, datum.cliff, datum.end, now);
}

/** What the beneficiary can still claim at `now`: vested minus already claimed. */
export function claimableOf(datum: VestPayDatum, now: number): bigint {
  const vested = vestedOf(datum, now);
  return vested > datum.claimed ? vested - datum.claimed : 0n;
}

/** Lovelace that must remain locked in the continuing output at `now`. */
export function remainderOf(datum: VestPayDatum, now: number): bigint {
  return datum.total - vestedOf(datum, now);
}
