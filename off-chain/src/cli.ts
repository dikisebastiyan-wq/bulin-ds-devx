import { resolvePaymentKeyHash } from "@meshsdk/core";

import {
  getBundledValidators,
  hasBundledBlueprint,
  hasVestPayBlueprint,
  VestPayContract,
} from "./contract.js";
import { vestedOf } from "./datum.js";
import { utxoLovelace } from "./contract.js";
import {
  createVestPayContractFromEnv,
  loadEnv,
  topupOnDevnet,
} from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the `lock` / `claim`
// / `cancel` / `list` commands. It submits real transactions when the VestPay
// blueprint is bundled and the required environment variables are present,
// and degrades to guidance otherwise. The blueprint is bundled from
// ../blueprint/plutus.json before this runs (the npm "pre" hooks call
// scripts/bundle-blueprint.mjs).
//
//   npm start                                                    # status
//   npx tsx src/cli.ts lock <beneficiaryAddr> <lovelace> <start> <cliff> <end> <recovery>
//   npx tsx src/cli.ts claim <lockTxHash> [--now <time>]
//   npx tsx src/cli.ts cancel <lockTxHash> [--now <time>]
//   npx tsx src/cli.ts list
//
// Times are ISO-8601 dates ("2026-12-20T00:00:00Z") or POSIX milliseconds.

const HELP = `VestPay CLI — lock / claim / cancel lovelace vesting (preprod by default)

Usage:
  npx tsx src/cli.ts status
  npx tsx src/cli.ts lock <beneficiaryAddr> <lovelace> <start> <cliff> <end> <recovery>
  npx tsx src/cli.ts claim <lockTxHash> [--now <time>]
  npx tsx src/cli.ts cancel <lockTxHash> [--now <time>]
  npx tsx src/cli.ts list
  npx tsx src/cli.ts --help

Commands:
  status   Show the bundled blueprint + whether the env is ready for txs.
  lock     Lock <lovelace> for <beneficiaryAddr> at the VestPay script.
           The locker is the wallet in MNEMONIC. Times are ISO dates or ms.
           Invariant enforced before submit: start < cliff <= end <= recovery.
  claim    Claim the vested portion of the vesting created by <lockTxHash>.
           Run with the BENEFICIARY's wallet (MNEMONIC). --now overrides "now"
           (default: current time).
  cancel   Recover the remainder of <lockTxHash> after recovery_time.
           Run with the LOCKER's wallet (MNEMONIC). --now overrides "now".
  list     List all vesting UTxOs at the VestPay script address.

Environment (see .env.example; secrets go in .env.local, never committed):
  CARDANO_NETWORK   preview | preprod | mainnet (default preprod)
  MNEMONIC          space-separated words of the signing wallet (required)
  INDEXER_URL       local devnet (Yaci) — when set, it wins over public providers
  DEMETER_API_KEY / BLOCKFROST_API_KEY / KOIOS_URL   public provider override
                    (when none is set, the keyless Koios public API is used)
`;

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }
  if (!hasVestPayBlueprint()) {
    console.log("A blueprint is bundled, but it has no VestPay validator yet.");
    console.log("Lane A is still writing the validator — wait for the new blueprint.");
    try {
      const { vestPay } = getBundledValidators();
      console.log(`  vestpay (spend): ${vestPay.length} hex chars`);
    } catch {
      // getBundledValidators throws the "not found" error; already reported.
    }
    return;
  }

  const { vestPay } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  vestpay (spend): ${vestPay.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log(`  network:  ${env.env.network}`);
    console.log(`  provider: ${env.env.provider.kind}`);
    console.log("Run a transaction:");
    console.log("  npx tsx src/cli.ts lock <beneficiaryAddr> <lovelace> <start> <cliff> <end> <recovery>");
    console.log("  npx tsx src/cli.ts claim <lockTxHash>");
    console.log("  npx tsx src/cli.ts cancel <lockTxHash>");
    console.log("  npx tsx src/cli.ts list");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasVestPayBlueprint()) {
    throw new Error(
      "No VestPay blueprint bundled. Build the on-chain component first " +
        "(just -f ../on-chain/Justfile build) — Lane A is still writing the validator — " +
        "then run the off-chain `just build` to re-bundle it.",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

/** Parse an ISO-8601 date or a POSIX-milliseconds integer into ms. */
export function parseTime(raw: string, name: string): number {
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw);
    if (!Number.isSafeInteger(ms) || ms < 0) {
      throw new Error(`Invalid ${name} "${raw}": expected non-negative POSIX ms`);
    }
    return ms;
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ${name} "${raw}": expected an ISO-8601 date or POSIX ms`);
  }
  return ms;
}

function parseNowFlag(args: string[]): { rest: string[]; now?: number } {
  const rest: string[] = [];
  let now: number | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--now") {
      const raw = args[++i];
      if (raw === undefined) throw new Error("usage: --now <time> (ISO date or POSIX ms)");
      now = parseTime(raw, "--now");
    } else {
      rest.push(args[i]!);
    }
  }
  return { rest, now };
}

async function lock(args: string[]): Promise<void> {
  if (args.length < 6) {
    throw new Error(
      "usage: lock <beneficiaryAddr> <lovelace> <start> <cliff> <end> <recovery>\n" +
        "  times are ISO-8601 dates (e.g. 2026-12-20T00:00:00Z) or POSIX ms",
    );
  }
  const [beneficiaryAddr, lovelaceRaw, startRaw, cliffRaw, endRaw, recoveryRaw] =
    args as [string, string, string, string, string, string];
  const total = BigInt(lovelaceRaw!);
  if (total <= 0n) throw new Error(`Invalid lovelace "${lovelaceRaw}": must be > 0`);

  const env = requireEnv();
  const { contract, wallet, provider } = await createVestPayContractFromEnv({ env });

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on public providers.
  const lockerAddr = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, lockerAddr, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${lockerAddr.slice(0, 20)}… from the devnet faucet.`);

  const beneficiary = beneficiaryAddr!;
  const locker = lockerAddr;
  const built = await contract.lock({
    beneficiary,
    locker,
    start: parseTime(startRaw!, "start"),
    cliff: parseTime(cliffRaw!, "cliff"),
    end: parseTime(endRaw!, "end"),
    recoveryTime: parseTime(recoveryRaw!, "recovery"),
    total,
  });
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;

  console.log(`Locked ${total} lovelace for ${beneficiaryAddr}.`);
  console.log(`  tx: ${txHash}`);
  console.log(`  script: ${contract.scriptAddress()}`);
  console.log("Once it is confirmed on chain, claim it (beneficiary wallet) with:");
  console.log(`  npx tsx src/cli.ts claim ${txHash}`);
}

async function claimOrCancel(
  action: "claim" | "cancel",
  args: string[],
): Promise<void> {
  const { rest, now } = parseNowFlag(args);
  if (rest.length < 1) {
    throw new Error(`usage: ${action} <lockTxHash> [--now <time>]`);
  }
  const lockTxHash = rest[0]!;
  const env = requireEnv();
  const { contract, wallet } = await createVestPayContractFromEnv({ env });

  const vestingUtxo = await contract.getVestingUtxo(lockTxHash);
  if (vestingUtxo === undefined) {
    throw new Error(
      `No vesting UTxO (output with an inline datum) found in tx ${lockTxHash}.`,
    );
  }
  const datum = VestPayContract.datumOf(vestingUtxo);
  const walletKeyHash = resolvePaymentKeyHash(await wallet.getChangeAddress());
  const expected =
    action === "claim"
      ? resolvePaymentKeyHash(datum.beneficiary)
      : resolvePaymentKeyHash(datum.locker);
  if (walletKeyHash.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `${action} must run with the ${action === "claim" ? "beneficiary" : "locker"}'s wallet: ` +
        `wallet key hash ${walletKeyHash} does not match ${action === "claim" ? "beneficiary" : "locker"} ${expected}. ` +
        `Set MNEMONIC to the right wallet.`,
    );
  }

  const built =
    action === "claim"
      ? await contract.claim(vestingUtxo, { now })
      : await contract.cancel(vestingUtxo, { now });
  await built.sign();
  await built.submit();
  const { txHash } = built;

  console.log(
    action === "claim"
      ? `Claimed the vested portion of ${lockTxHash}.`
      : `Cancelled ${lockTxHash}; remainder recovered to the locker.`,
  );
  console.log(`  tx: ${txHash}`);
}

async function list(): Promise<void> {
  const env = requireEnv();
  const { contract } = await createVestPayContractFromEnv({ env });
  const utxos = await contract.listVestingUtxos();
  console.log(`VestPay script: ${contract.scriptAddress()}`);
  console.log(`${utxos.length} vesting UTxO(s):`);
  const now = Date.now();
  for (const u of utxos) {
    try {
      const d = VestPayContract.datumOf(u);
      const lovelace = utxoLovelace(u)?.toString() ?? "?";
      const ref = (u as unknown as Record<string, unknown>)["txHash"] as string | undefined;
      const idx = (u as unknown as Record<string, unknown>)["outputIndex"];
      console.log(
        `  ${ref}#${idx}  ${lovelace} lovelace  ` +
          `beneficiary=${d.beneficiary} locker=${d.locker} ` +
          `vested=${vestedOf(d, now)} claimed=${d.claimed} ` +
          `cliff=${new Date(d.cliff).toISOString()} end=${new Date(d.end).toISOString()}`,
      );
    } catch {
      const ref = (u as unknown as Record<string, unknown>)["txHash"] as string | undefined;
      const idx = (u as unknown as Record<string, unknown>)["outputIndex"];
      console.log(`  ${ref}#${idx}  (undecodable datum)`);
    }
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "--help":
    case "-h":
    case "help":
      console.log(HELP);
      break;
    case "lock":
      await lock(args);
      break;
    case "claim":
      await claimOrCancel("claim", args);
      break;
    case "cancel":
      await claimOrCancel("cancel", args);
      break;
    case "list":
      await list();
      break;
    default:
      throw new Error(`Unknown command "${command}". Use: status | lock | claim | cancel | list | --help`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
