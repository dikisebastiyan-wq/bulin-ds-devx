import { describe, expect, it } from "vitest";

import {
  addressFromData,
  addressToData,
  claimableOf,
  deserializeVestPayDatum,
  remainderOf,
  serializeVestPayDatum,
  validateVestPayDatum,
  vestedAmount,
  vestedOf,
  vestPayDatumToData,
  type VestPayDatum,
} from "./datum.js";

// Test addresses (derived from well-known BIP39 test mnemonics; no real funds).
const BENEFICIARY =
  "addr_test1qq8ac7qqy0vtulyl7wntmsxc6wex80gvcyjy33qffrhm7sh927ysx5sftuw0dlft05dz3c7revpf7jx0xnlcjz3g69mqkt5dmn";
const LOCKER =
  "addr_test1qzttdu6d96klw8xvme7ctwuv0jg7xns0vm35ksv4l722aupyayzk39uascqj78hynwh3ax5w8ch5n9062k0vpnj3dlpsjt6afz";

// Schedule relative to "now": started 10 days ago, cliff 5 days ago,
// ends in 5 days, recovery in 10 days. Total 10 ADA.
const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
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

describe("VestPay datum", () => {
  it("round-trips through CBOR", () => {
    const hex = serializeVestPayDatum(DATUM);
    expect(hex).toMatch(/^[0-9a-f]+$/);
    const back = deserializeVestPayDatum(hex);
    expect(back).toEqual(DATUM);
  });

  it("round-trips through the Mesh Data value", () => {
    const back = deserializeVestPayDatum(vestPayDatumToData(DATUM));
    expect(back).toEqual(DATUM);
  });

  it("encodes as Constr 0 with 8 fields", () => {
    // d8799f = CBOR array(8) wrapped as Constr 0 (0xd879) + 0x9f (indefinite array).
    const hex = serializeVestPayDatum(DATUM);
    expect(hex.startsWith("d8799f")).toBe(true);
  });

  it("rejects schedules that break the invariants", () => {
    expect(() => validateVestPayDatum({ ...DATUM, start: DATUM.cliff })).toThrow(
      /start < cliff/,
    );
    expect(() => validateVestPayDatum({ ...DATUM, cliff: DATUM.end + 1 })).toThrow(
      /cliff <= end/,
    );
    expect(() => validateVestPayDatum({ ...DATUM, end: DATUM.recoveryTime + 1 })).toThrow(
      /end <= recovery_time/,
    );
    expect(() => validateVestPayDatum({ ...DATUM, total: 0n })).toThrow(/total must be > 0/);
    expect(() => validateVestPayDatum({ ...DATUM, claimed: DATUM.total + 1n })).toThrow(
      /claimed/,
    );
    expect(() => validateVestPayDatum({ ...DATUM, beneficiary: "not-an-address" })).toThrow(
      /not a bech32 Cardano address/,
    );
  });

  it("round-trips addresses through datum data (base + enterprise)", () => {
    for (const addr of [BENEFICIARY, LOCKER]) {
      expect(addressFromData(addressToData(addr))).toBe(addr);
    }
    // Enterprise address (no stake part) survives the round-trip too.
    const enterprise =
      "addr_test1vq8ac7qqy0vtulyl7wntmsxc6wex80gvcyjy33qffrhm7ss9hjl0y";
    expect(addressFromData(addressToData(enterprise))).toBe(enterprise);
  });

  it("rejects script payment credentials as actors", () => {
    // A script address (payment credential = script hash) can never sign.
    const scriptAddr =
      "addr_test1wqh43kf0yr0wnwrgpgjl0pehpqwxjxhgky9jsn08ae3hf8qrakpev";
    expect(() => addressToData(scriptAddr)).toThrow(/script addresses cannot sign/);
  });

  it("accepts cliff == end (instant vest at the cliff)", () => {
    expect(() =>
      validateVestPayDatum({ ...DATUM, cliff: DATUM.end }),
    ).not.toThrow();
  });
});

describe("vestedAmount (mirror of the on-chain formula)", () => {
  const { total, start, cliff, end } = DATUM;

  it("is 0 before the cliff", () => {
    expect(vestedAmount(total, start, cliff, end, cliff - 1)).toBe(0n);
    expect(vestedAmount(total, start, cliff, end, start)).toBe(0n);
  });

  it("is the full total at/after end", () => {
    expect(vestedAmount(total, start, cliff, end, end)).toBe(total);
    expect(vestedAmount(total, start, cliff, end, end + DAY)).toBe(total);
  });

  it("is linear between start and end", () => {
    // Halfway start→end: 5 of 10 ADA vested (cliff is before this point).
    const mid = start + (end - start) / 2;
    expect(vestedAmount(total, start, cliff, end, mid)).toBe(5_000_000n);
    // Three quarters start→end: 7.5 ADA. (One quarter is before the cliff → 0;
    // see "is 0 before the cliff" above.)
    const threeQuarter = start + (3 * (end - start)) / 4;
    expect(vestedAmount(total, start, cliff, end, threeQuarter)).toBe(7_500_000n);
  });

  it("floors division (never over-vests)", () => {
    // total 10 lovelace over 3 ms: at 1 ms, floor(10/3) = 3.
    expect(vestedAmount(10n, 0, 0, 3, 1)).toBe(3n);
    expect(vestedAmount(10n, 0, 0, 3, 2)).toBe(6n);
  });

  it("is non-decreasing in now", () => {
    let prev = 0n;
    for (let t = start; t <= end; t += DAY) {
      const v = vestedAmount(total, start, cliff, end, t);
      expect(v >= prev).toBe(true);
      prev = v;
    }
  });

  it("claimable / remainder track claimed", () => {
    // NOW is 10 of 15 days into the schedule: floor(10_000_000 * 10/15) vested.
    expect(vestedOf(DATUM, NOW)).toBe(6_666_666n);
    expect(claimableOf(DATUM, NOW)).toBe(6_666_666n);
    const half = { ...DATUM, claimed: 5_000_000n };
    expect(claimableOf(half, NOW)).toBe(1_666_666n);
    expect(remainderOf(DATUM, NOW)).toBe(3_333_334n);
    expect(remainderOf(half, NOW)).toBe(3_333_334n);
    // Before the cliff nothing is claimable even with claimed = 0.
    expect(claimableOf(DATUM, DATUM.cliff - 1)).toBe(0n);
  });
});
