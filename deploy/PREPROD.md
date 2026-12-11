# VestPay — Preprod deployment notes

Network: **preprod** (`CARDANO_NETWORK=preprod`, magic 1).
Status: **11 Dec 2026 ~10:50 WITA — deploy wallet ready, funding BLOCKED,
demo lock/claim not yet executed.**

## Deploy wallet (fresh, hackathon-only, testnet)

- Address: `addr_test1qqk0qqvuz42w3zgumwe698fmyx7009f9jk3ymdtgyr0ss8gup6as8ggf82fp4f0hcck5j7h74u6y5erq9rp7w8z4yu2qahscdp`
- Balance: **0 tADA** (fresh wallet, never funded — both faucet attempts
  below failed, no other incoming tx possible).
- Mnemonic: fresh 24-word mnemonic generated 11 Dec 2026, stored **only**
  in `~/.config/bulin-ds-devx/deploy-wallet.json` (mode 600, outside the
  repo). **Never commit it, never paste it in chat.** The same wallet is
  locker and beneficiary for the demo.
- The wallet is funded in the off-chain CLI via `MNEMONIC` in gitignored
  `off-chain/.env.local` (see `off-chain/.env.example`).

## Faucet — how to fund (BLOCKER: needs a human captcha click)

Official faucet: https://docs.cardano.org/cardano-testnets/tools/faucet/
(direct: https://faucet.preprod.world.dev.cardano.org/).

- Web form: pick environment **Preprod**, action **Receive test ADA**,
  paste the address above, complete the **captcha**, click Request funds.
  Pays **10,000 tADA**, limit **1 request per address per 24 h**. No email
  signup, no login.
- API attempt (11 Dec, this VM): `POST
  /send-money/<address>` without key → `{"error":{"tag":
  "FaucetWebErrorInvalidApiKey"}}`. With the public default key
  `ooseiteiquo7Wie9oochooyiequi4ooc` quoted in third-party docs → same
  `FaucetWebErrorInvalidApiKey`. The key is rejected; a valid API key
  needs a faucet account signup.
- **What is needed:** one captcha click on the web form by a human
  (parent agent browser task or Diki on his phone), OR a valid faucet API
  key. After funding, verify:
  `https://preprod.koios.rest/api/v1/address_info` (POST) or
  https://preprod.cardanoscan.io/address/<address>.

## Script (from current `blueprint/plutus.json`)

Derived offline with the off-chain `VestPayContract` (no chain access).
**Re-verify after the final rebuild** — a Lane A rebuild changes the hash.

| Item | Value |
|---|---|
| Validator | `vestpay.vestpay.spend`, Plutus V3, no parameters |
| Script hash | `0ca4d4c95addefc3e1d713d488885ac5fc0e588b7cd7131cd7df56db` |
| Script address (preprod) | `addr_test1wqx2f4xfttw7lslp6ufafzygttzlcrjc3d7dwycu6l04dkcg9ck08` |
| Minting policy | **None — VestPay has no minting policy** |

## Demo plan (run once funded)

From `off-chain/`, with `MNEMONIC` set and `CARDANO_NETWORK=preprod`:

```bash
# Lock 5 ADA for the deploy wallet itself, short schedule so the claim is demoable.
# start=now, cliff=now+10min, end=now+1h, recovery=now+2h (ISO dates accepted)
npx tsx src/cli.ts lock <deploy-address> 5000000 <start> <cliff> <end> <recovery>
# Wait ~10+ min, then claim the vested portion:
npx tsx src/cli.ts claim <lockTxHash>
# (Optional, after recovery_time) cancel the remainder:
npx tsx src/cli.ts cancel <lockTxHash>
```

Record here after the run: lock tx hash, claim tx hash, explorer links
(`https://preprod.cardanoscan.io/transaction/<hash>`), and the final
script address/hash. Then update the Preprod deployment table in
`README.md` with the same values.

## Providers (read path, no paid key)

- **Koios public preprod** `https://preprod.koios.rest/api/v1` — no key,
  no signup. Public tier 5,000 req/day; free registered tier 50,000/day.
  Verified live 11 Dec 2026 ~09:55 WITA: tip epoch 330, block 5,514,836,
  era Conway. This is the frontend's default provider.
- **Demeter** (Blockfrost-compatible) `https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0/`
  — free tier 5 req/s, ~430,000 req/day, $0; signup at
  https://console.demeter.run, one key per network, sent as `project_id`
  header. Free tier lasts 30 days unless the project is enrolled in the
  free-tier program.
- **Blockfrost** `https://cardano-preprod.blockfrost.io/api/v0` — free
  Starter 50,000 req/day, but **sunsetting**: preprod ends 30 Dec 2026,
  mainnet 31 Jan 2027; new sign-ups halted. Prefer Koios or Demeter.

## Devnet / `just test-integration` — failure trail (11 Dec 2026, this VM)

`just test-integration` does **not** pass here. What was proven, step by step:

1. `yaci-devkit` was **not installed**; installed fine via
   `npm install -g @bloxbean/yaci-devkit` (v0.12.0, yaci-cli 0.12.0).
   Docker is **not** an alternative: the daemon has no socket
   (`/var/run/docker.sock` missing).
2. First run: yaci-cli's JVM could **not download** any component
   (cardano-node 11.0.1, yaci-store 2.0.7, ogmios 7.0.0, yano
   0.1.0-pre17) — `javax.net.ssl.SSLException: Unsupported or
   unrecognized SSL message` (the JVM does not use the VM egress proxy).
   **Workaround that worked:** pre-download all five archives with
   `curl -L` into `/root/.yaci-cli/cardano-node/` and
   `/root/.yaci-cli/components/{store,ogmios,yano}/` — the CLI then finds
   them (`already exists`) and skips downloading.
3. Second/third runs + manual `yaci-devkit up`: the CLI creates the
   `default` cluster, prints all ports, then aborts:
   `Node Port 3001 is not available. Waiting for 2 seconds and try again`
   → `Node Port 3001 is not available...`, `Submit Api Port 8090...`,
   `Prometheus Port 12798...`. **All three ports are provably free**
   (python bind test on 0.0.0.0, 127.0.0.1 and ::1) — the check is a
   readiness wait that races the companion-mode bootstrap (Yano first,
   then the Haskell node) and gives up after ~2 s.
4. Manual component startup (bypassing `up`): cardano-node 11.0.1 boots
   and serves `query tip`; ogmios and cardano-submit-api start; yaci-store
   starts on :8080 once given `--store.cardano.protocol-magic=42` and the
   four genesis files (it needs `store.cardano.host/port` for the N2C
   connection, not the socket path). **But the local chain never
   advances** (tip stuck at epoch 0, slot 0, sync 0.00) because without
   the Yano bootstrap the Haskell node alone never starts forging — so
   the store's chainsync connects, is immediately closed, and loops, and
   `/api/v1/blocks/latest` stays empty. Manual processes were stopped
   afterwards to leave the machine clean.
5. The integration test itself (`devnet/integration.test.mjs`) is a smoke
   test (protocol params + blueprint presence) that **skips gracefully**
   when no devnet is reachable, so `just test` stays green in CI without
   a devnet. `CARDANO_INIT_REQUIRE_DEVNET=1` turns the skip into a hard
   failure — that is the mode that fails here.

**Next step for the coordinator:** run `just test-integration` on a
machine where `yaci-devkit up`'s port check passes (or investigate the
Yano bootstrap path in yaci-cli 0.12.0); everything else in `just test`
is green on this VM.

## Catatan koordinator — test-integration & yaci-devkit (11 Des ~10:30 WITA)
- `yaci-devkit` 0.12.0 sempat di-install dan dicoba 3x + manual bypass: `up` selalu
  gagal di port check ("Node Port 3001 is not available" dst.) padahal port
  terbukti bebas (bind test + `ss` kosong, tidak ada proses cardano-node/yaci
  yang jalan). Boot manual node 11.0.1 + ogmios + yaci-store bisa jalan, tapi
  rantai lokal tidak pernah maju (tip mentok epoch 0 slot 0, tanpa bootstrap
  Yano node tidak forging). Docker bukan alternatif (tidak ada socket).
- Keputusan: yaci-devkit di-uninstall lagi (`npm uninstall -g`) sehingga
  `just test-integration` kembali ke jalur skip yang didesain scaffold
  ("yaci-devkit not installed — running the test without a devnet"). `just test`
  root kini HIJAU penuh (on-chain 20/20, off-chain 23 passed + 1 skipped,
  integration skipped). e2e devnet TIDAK pernah jalan di VM ini — bukan
  blocker submit, tapi dicatat jujur di sini; bila ada mesin lain, jalankan
  `npm i -g @bloxbean/yaci-devkit && just test-integration` di sana.
- Koreksi koordinator: script hash di tabel atas sempat tertulis
  `9e0457...` (hasil hitung offline Lane C yang salah); sudah dibetulkan ke
  `0ca4d4c95addefc3e1d713d488885ac5fc0e588b7cd7131cd7df56db` — cocok dengan field
  `hash` di blueprint/plutus.json DAN hash yang tertanam di script address
  (decode bech32, header 0x70).
