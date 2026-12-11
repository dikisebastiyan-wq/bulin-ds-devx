import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { resolvePaymentKeyHash } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasVestPayBlueprint } from "./contract.js";
import { createVestPayContractFromEnv, loadEnv, topupOnDevnet } from "./node.js";

// End-to-end integration test: a lock → claim round-trip against a real local
// devnet (Yaci DevKit). It is gated so it runs ONLY when a devnet is available
// and the VestPay blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   • a bundled VestPay blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package — only the unit-tested `contract.ts` does.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const canRun = indexerUrl !== "" && hasVestPayBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// when the devnet is up; without a devnet there is nothing to test against.
const mustRun = process.env.VESTPAY_INTEGRATION_MUST_RUN === "1";

describe.runIf(canRun || mustRun)("VestPay integration (devnet)", () => {
  it("locks then claims on the devnet", async () => {
    expect(canRun).toBe(true);
    const env = loadEnv();
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    const { contract, wallet, provider } = await createVestPayContractFromEnv({
      env: env.env,
    });

    const address = await wallet.getChangeAddress();
    const topped = await topupOnDevnet(provider, address, "10000");
    expect(topped).toBe(true);

    const keyHash = resolvePaymentKeyHash(address);
    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;

    // Lock 10 ADA for ourselves: cliff already passed, end in the future,
    // so half is claimable immediately.
    const builtLock = await contract.lock({
      beneficiary: keyHash,
      locker: keyHash,
      start: now - 10 * DAY,
      cliff: now - 5 * DAY,
      end: now + 5 * DAY,
      recoveryTime: now + 10 * DAY,
      total: 10_000_000n,
    });
    await builtLock.sign();
    await builtLock.submit();

    const utxo = await contract.getVestingUtxo(builtLock.txHash);
    expect(utxo).toBeDefined();

    const builtClaim = await contract.claim(utxo!, { now });
    await builtClaim.sign();
    await builtClaim.submit();
    expect(builtClaim.txHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
