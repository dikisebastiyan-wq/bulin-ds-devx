import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  addressFromData,
  addressToData,
  claimableOf,
  deserializeVestPayDatum,
  getVestPayScript,
  remainderOf,
  serializeVestPayDatum,
  validateVestPayDatum,
  vestedAmount,
  vestedOf,
  vestPayDatumToData,
  type Blueprint,
  type VestPayDatum,
} from "./vestpay.js";

// Frontend-local mirror tests (same cases as off-chain/src/datum.test.ts):
// the frontend must not import off-chain code, so the math is duplicated
// here and tested here.

const BENEFICIARY =
  "addr_test1qq8ac7qqy0vtulyl7wntmsxc6wex80gvcyjy33qffrhm7sh927ysx5sftuw0dlft05dz3c7revpf7jx0xnlcjz3g69mqkt5dmn";
const LOCKER =
  "addr_test1qzttdu6d96klw8xvme7ctwuv0jg7xns0vm35ksv4l722aupyayzk39uascqj78hynwh3ax5w8ch5n9062k0vpnj3dlpsjt6afz";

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

function loadBlueprint(): Blueprint | null {
  try {
    return JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../../blueprint/plutus.json", import.meta.url)),
        "utf-8",
      ),
    ) as Blueprint;
  } catch {
    return null;
  }
}

const blueprint = loadBlueprint();

describe("VestPay datum (frontend mirror)", () => {
  it("round-trips through CBOR", () => {
    const back = deserializeVestPayDatum(serializeVestPayDatum(DATUM));
    expect(back).toEqual(DATUM);
  });

  it("round-trips through the Mesh Data value", () => {
    expect(deserializeVestPayDatum(vestPayDatumToData(DATUM))).toEqual(DATUM);
  });

  it("round-trips addresses (base + enterprise)", () => {
    for (const addr of [BENEFICIARY, LOCKER]) {
      expect(addressFromData(addressToData(addr))).toBe(addr);
    }
    const enterprise = "addr_test1vq8ac7qqy0vtulyl7wntmsxc6wex80gvcyjy33qffrhm7ss9hjl0y";
    expect(addressFromData(addressToData(enterprise))).toBe(enterprise);
  });

  it("rejects schedules that break the invariants", () => {
    expect(() => validateVestPayDatum({ ...DATUM, start: DATUM.cliff })).toThrow(/start < cliff/);
    expect(() => validateVestPayDatum({ ...DATUM, cliff: DATUM.end + 1 })).toThrow(/cliff <= end/);
    expect(() => validateVestPayDatum({ ...DATUM, total: 0n })).toThrow(/total must be > 0/);
    expect(() => validateVestPayDatum({ ...DATUM, beneficiary: "not-an-address" })).toThrow();
  });
});

describe("vestedAmount (frontend mirror)", () => {
  const { total, start, cliff, end } = DATUM;

  it("is 0 before the cliff and total at/after end", () => {
    expect(vestedAmount(total, start, cliff, end, cliff - 1)).toBe(0n);
    expect(vestedAmount(total, start, cliff, end, end)).toBe(total);
  });

  it("is linear between start and end", () => {
    const mid = start + (end - start) / 2;
    expect(vestedAmount(total, start, cliff, end, mid)).toBe(5_000_000n);
  });

  it("claimable / remainder track claimed", () => {
    expect(vestedOf(DATUM, NOW)).toBe(6_666_666n);
    expect(claimableOf(DATUM, NOW)).toBe(6_666_666n);
    expect(claimableOf({ ...DATUM, claimed: 5_000_000n }, NOW)).toBe(1_666_666n);
    expect(remainderOf(DATUM, NOW)).toBe(3_333_334n);
  });
});

describe("blueprint wiring", () => {
  it.runIf(blueprint !== null)("finds the vestpay validator with the expected hash", () => {
    const { hash } = getVestPayScript(blueprint!);
    expect(hash).toBe("0ca4d4c95addefc3e1d713d488885ac5fc0e588b7cd7131cd7df56db");
  });
});
