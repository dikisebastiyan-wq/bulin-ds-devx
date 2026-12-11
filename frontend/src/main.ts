// VestPay dApp — single page, preprod. CIP-30 wallet connect (Eternl / Nami /
// Lace via window.cardano), lock / claim / cancel against the VestPay script.
//
// The script address comes from the blueprint (public/plutus.json, copied
// from ../blueprint/plutus.json at build/dev time) — never hardcoded.
// Provider default: Koios public API (preprod, no key); override with
// VITE_BLOCKFROST_API_KEY or VITE_KOIOS_URL (see .env.example).
import {
  BlockfrostProvider,
  BrowserWallet,
  KoiosProvider,
  TxBuilder,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
} from "@meshsdk/core";

import {
  buildCancelTx,
  buildClaimTx,
  buildLockTx,
  claimableOf,
  datumOf,
  getVestPayScript,
  scriptAddressOf,
  utxoLovelace,
  utxoRef,
  vestedOf,
  type Blueprint,
  type VestPayDatum,
  type VestPayProvider,
} from "./vestpay.js";

type NetworkName = "preprod" | "preview" | "mainnet";

const NETWORK = (import.meta.env.VITE_CARDANO_NETWORK ?? "preprod") as NetworkName;
const NETWORK_ID: 0 | 1 = NETWORK === "mainnet" ? 1 : 0;
const EXPLORER =
  NETWORK === "mainnet"
    ? "https://cardanoscan.io"
    : `https://${NETWORK}.cardanoscan.io`;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const logEl = $("log") as HTMLPreElement;
function log(msg: string): void {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}\n`;
  logEl.textContent += line;
  logEl.scrollTop = logEl.scrollHeight;
}

function createProvider(): VestPayProvider {
  const blockfrostKey = (import.meta.env.VITE_BLOCKFROST_API_KEY as string | undefined)?.trim();
  if (blockfrostKey) return new BlockfrostProvider(blockfrostKey) as VestPayProvider;
  const koiosUrl = (import.meta.env.VITE_KOIOS_URL as string | undefined)?.trim();
  if (koiosUrl) return new KoiosProvider(koiosUrl) as VestPayProvider;
  return new KoiosProvider(NETWORK) as VestPayProvider;
}

function providerLabel(): string {
  if ((import.meta.env.VITE_BLOCKFROST_API_KEY as string | undefined)?.trim()) {
    return "Blockfrost (VITE_BLOCKFROST_API_KEY)";
  }
  const koiosUrl = (import.meta.env.VITE_KOIOS_URL as string | undefined)?.trim();
  if (koiosUrl) return `Koios (${koiosUrl})`;
  return `Koios public https://${NETWORK}.koios.rest/api/v1 (no key)`;
}

const provider = createProvider();
const builder = new TxBuilder({
  network: NETWORK as NetworkInput,
  provider: provider as IFetcher & ISubmitter,
});

let blueprint: Blueprint | null = null;
let scriptAddr = "";
let scriptHash = "";
let wallet: BrowserWallet | null = null;
let changeAddress = "";

function shortAddr(a: string): string {
  return a.length > 24 ? `${a.slice(0, 14)}…${a.slice(-8)}` : a;
}

function fmtAda(lovelace: bigint): string {
  return `${(Number(lovelace) / 1_000_000).toLocaleString("id-ID", { maximumFractionDigits: 6 })} ADA`;
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString("id-ID");
}

async function loadBlueprint(): Promise<void> {
  const statusEl = $("blueprint-status");
  try {
    const res = await fetch("./plutus.json");
    blueprint = (await res.json()) as Blueprint;
    const { script, hash } = getVestPayScript(blueprint);
    scriptHash = hash;
    scriptAddr = scriptAddressOf(script, NETWORK as NetworkInput, provider);
    statusEl.textContent =
      `Blueprint OK — vestpay validator ${hash.slice(0, 12)}… · provider: ${providerLabel()}`;
    statusEl.className = "status";
    $("script-address").textContent = `Script: ${scriptAddr}`;
  } catch (e) {
    statusEl.textContent =
      `Blueprint belum ada / validator vestpay tidak ditemukan (${e instanceof Error ? e.message : e}). ` +
      `Bangun on-chain dulu (just -f ../on-chain/Justfile build) lalu refresh.`;
    $("script-address").textContent = "";
  }
}

async function refreshWallets(): Promise<void> {
  const select = $("wallet-select") as HTMLSelectElement;
  select.innerHTML = "";
  const installed = BrowserWallet.getInstalledWallets();
  const names = installed.length > 0 ? installed.map((w) => w.name) : ["eternl", "nami", "lace"];
  for (const name of names) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    select.appendChild(opt);
  }
  if (installed.length === 0) {
    $("wallet-info").textContent =
      "Tidak ada wallet CIP-30 terdeteksi di browser ini. Pasang Eternl / Nami / Lace (mode preprod), lalu refresh.";
  }
}

async function connect(): Promise<void> {
  const name = ($("wallet-select") as HTMLSelectElement).value;
  try {
    wallet = await BrowserWallet.enable(name);
    changeAddress = await wallet.getChangeAddress();
    const netId = await wallet.getNetworkId();
    $("wallet-info").textContent = `Terhubung: ${name} — ${shortAddr(changeAddress)} (network id ${netId})`;
    if (netId !== NETWORK_ID) {
      log(`PERINGATAN: wallet di network id ${netId}, tapi dApp menarget ${NETWORK} (id ${NETWORK_ID}). Ganti jaringan wallet ke ${NETWORK}.`);
    }
    ($("beneficiary") as HTMLInputElement).value = changeAddress;
    log(`Wallet terhubung: ${name} ${changeAddress}`);
    await refreshList();
  } catch (e) {
    log(`Gagal connect ${name}: ${e instanceof Error ? e.message : e}`);
  }
}

function disconnect(): void {
  wallet = null;
  changeAddress = "";
  $("wallet-info").textContent = "Belum terhubung.";
  log("Wallet disconnected.");
}

function requireWallet(): BrowserWallet {
  if (!wallet) throw new Error("Hubungkan wallet dulu.");
  return wallet;
}

async function submitBuilt(
  built: Awaited<ReturnType<typeof buildLockTx>>,
): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

function statusOf(d: VestPayDatum, now: number): { label: string; cls: string } {
  if (now >= d.recoveryTime) return { label: "Bisa di-cancel locker", cls: "warn" };
  if (vestedOf(d, now) >= d.total) return { label: "Fully vested", cls: "ok" };
  if (now >= d.cliff) return { label: "Vesting berjalan", cls: "" };
  return { label: "Sebelum cliff", cls: "" };
}

async function refreshList(): Promise<void> {
  const listEl = $("vesting-list");
  if (!scriptAddr) {
    listEl.innerHTML = `<p class="small">Script address belum tersedia (blueprint belum ada).</p>`;
    return;
  }
  listEl.innerHTML = `<p class="small">Memuat…</p>`;
  try {
    const utxos = await provider.fetchAddressUTxOs(scriptAddr);
    const now = Date.now();
    $("list-count").textContent = `${utxos.length} vesting UTxO`;
    if (utxos.length === 0) {
      listEl.innerHTML = `<p class="small">Belum ada vesting di script ini. Buat satu lewat form Lock di atas.</p>`;
      return;
    }
    listEl.innerHTML = "";
    for (const utxo of utxos) {
      let d: VestPayDatum;
      try {
        d = datumOf(utxo, NETWORK_ID);
      } catch {
        continue;
      }
      const vested = vestedOf(d, now);
      const claimable = claimableOf(d, now);
      const vault = utxoLovelace(utxo) ?? 0n;
      const st = statusOf(d, now);
      const div = document.createElement("div");
      div.className = "vesting";
      const canClaim =
        wallet !== null &&
        changeAddress.toLowerCase() === d.beneficiary.toLowerCase() &&
        claimable > 0n;
      const canCancel =
        wallet !== null &&
        changeAddress.toLowerCase() === d.locker.toLowerCase() &&
        now >= d.recoveryTime;
      div.innerHTML = `
        <div><span class="badge ${st.cls}">${st.label}</span></div>
        <div class="mono">UTxO: ${utxoRef(utxo)}</div>
        <div>Beneficiary: <span class="mono">${shortAddr(d.beneficiary)}</span></div>
        <div>Locker: <span class="mono">${shortAddr(d.locker)}</span></div>
        <div>Total: ${fmtAda(d.total)} · Claimed: ${fmtAda(d.claimed)} · Vault: ${fmtAda(vault)}</div>
        <div>Vested sekarang: ${fmtAda(vested)} · Bisa diklaim: ${fmtAda(claimable)}</div>
        <div class="small">Cliff ${fmtTime(d.cliff)} · End ${fmtTime(d.end)} · Recovery ${fmtTime(d.recoveryTime)}</div>
        <div class="actions"></div>`;
      const actions = div.querySelector(".actions") as HTMLDivElement;
      const claimBtn = document.createElement("button");
      claimBtn.type = "button";
      claimBtn.textContent = `Claim ${fmtAda(claimable)}`;
      claimBtn.disabled = !canClaim;
      claimBtn.title = canClaim ? "" : "Hanya beneficiary (wallet terhubung) dan bila ada yang vested";
      claimBtn.addEventListener("click", () => doClaim(utxo));
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.textContent = "Cancel";
      cancelBtn.className = "danger";
      cancelBtn.disabled = !canCancel;
      cancelBtn.title = canCancel ? "" : "Hanya locker (wallet terhubung) dan setelah recovery_time";
      cancelBtn.addEventListener("click", () => doCancel(utxo));
      actions.append(claimBtn, cancelBtn);
      listEl.appendChild(div);
    }
  } catch (e) {
    listEl.innerHTML = `<p class="small">Gagal memuat daftar: ${e instanceof Error ? e.message : e}</p>`;
    log(`Gagal memuat daftar: ${e instanceof Error ? e.message : e}`);
  }
}

async function doClaim(utxo: Parameters<typeof buildClaimTx>[2]): Promise<void> {
  try {
    const w = requireWallet();
    const { script } = getVestPayScript(blueprint!);
    log("Membangun claim…");
    const built = await buildClaimTx(builder, w, utxo, script, { networkId: NETWORK_ID });
    const txHash = await submitBuilt(built);
    log(`Claim terkirim: ${txHash} — ${EXPLORER}/transaction/${txHash}`);
    await refreshList();
  } catch (e) {
    log(`Claim gagal: ${e instanceof Error ? e.message : e}`);
  }
}

async function doCancel(utxo: Parameters<typeof buildCancelTx>[2]): Promise<void> {
  try {
    const w = requireWallet();
    const { script } = getVestPayScript(blueprint!);
    log("Membangun cancel…");
    const built = await buildCancelTx(builder, w, utxo, script, { networkId: NETWORK_ID });
    const txHash = await submitBuilt(built);
    log(`Cancel terkirim: ${txHash} — ${EXPLORER}/transaction/${txHash}`);
    await refreshList();
  } catch (e) {
    log(`Cancel gagal: ${e instanceof Error ? e.message : e}`);
  }
}

function defaultTimes(): void {
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  const toLocal = (ms: number): string => {
    const d = new Date(ms - new Date().getTimezoneOffset() * 60_000);
    return d.toISOString().slice(0, 16);
  };
  ($("start") as HTMLInputElement).value = toLocal(now);
  ($("cliff") as HTMLInputElement).value = toLocal(now + 7 * DAY);
  ($("end") as HTMLInputElement).value = toLocal(now + 30 * DAY);
  ($("recovery") as HTMLInputElement).value = toLocal(now + 37 * DAY);
}

async function doLock(e: SubmitEvent): Promise<void> {
  e.preventDefault();
  try {
    const w = requireWallet();
    if (!blueprint) throw new Error("Blueprint belum ada.");
    const { script } = getVestPayScript(blueprint);
    const beneficiary = ($("beneficiary") as HTMLInputElement).value.trim();
    const amountAda = Number(($("amount-ada") as HTMLInputElement).value);
    if (!Number.isFinite(amountAda) || amountAda <= 0) throw new Error("Jumlah ADA harus > 0");
    const total = BigInt(Math.round(amountAda * 1_000_000));
    const readTime = (id: string): number => {
      const v = ($(id) as HTMLInputElement).value;
      const ms = Date.parse(v);
      if (!Number.isFinite(ms)) throw new Error(`Waktu ${id} tidak valid`);
      return ms;
    };
    log(`Membangun lock ${amountAda} ADA untuk ${shortAddr(beneficiary)}…`);
    const built = await buildLockTx(builder, w, scriptAddr, {
      beneficiary,
      locker: changeAddress,
      start: readTime("start"),
      cliff: readTime("cliff"),
      end: readTime("end"),
      recoveryTime: readTime("recovery"),
      total,
    });
    const txHash = await submitBuilt(built);
    log(`Lock terkirim: ${txHash} — ${EXPLORER}/transaction/${txHash}`);
    await refreshList();
  } catch (err) {
    log(`Lock gagal: ${err instanceof Error ? err.message : err}`);
  }
}

$("connect-btn").addEventListener("click", () => void connect());
$("disconnect-btn").addEventListener("click", disconnect);
$("refresh-btn").addEventListener("click", () => void refreshList());
$("lock-form").addEventListener("submit", (e) => void doLock(e as SubmitEvent));

defaultTimes();
await loadBlueprint();
await refreshWallets();
await refreshList();
log(`VestPay dApp siap · network ${NETWORK} · provider: ${providerLabel()}`);
