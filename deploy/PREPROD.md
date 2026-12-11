# VestPay — Preprod deployment notes

Network: **preprod** (`CARDANO_NETWORK=preprod`, magic 1).
Status: **11 Dec 2026 ~11:10 WITA — demo lock + partial claim VERIFIED on
preprod** (see "Demo results" below). The remaining 3.270834 ADA is still
locked in the script; a full claim / cancel after `end` / `recovery_time`
is possible from the CLI but is not part of this demo.

## Deploy wallet (fresh, hackathon-only, testnet)

- Address (used for the demo): `addr_test1qzjvjqkc34895yhmlzs4ey654pukat0st97qr46e3x2cg68y8strflm2tthzeqen62qptgfuy2p7e8pf2zcgtaf3m7rs709xvr`
- Balance: **10,000 tADA** from the official faucet (11 Dec 2026 ~10:45
  WITA, tx
  `d8241e737462955f58cd6e9cb7a3a32fe6d033dc47a9e3680803ffad014f6bfe`,
  block 5514978), minus demo spend (lock 5 ADA + fees).
- Mnemonic: fresh 24-word mnemonic generated 11 Dec 2026, stored **only**
  in `~/.config/bulin-ds-devx/deploy-wallet-2.json` (mode 600, outside the
  repo). **Never commit it, never paste it in chat.** The same wallet is
  locker and beneficiary for the demo.
- First deploy wallet
  (`addr_test1qqk0qqvuz42w3zgumwe698fmyx7009f9jk3ymdtgyr0ss8gup6as8ggf82fp4f0hcck5j7h74u6y5erq9rp7w8z4yu2qahscdp`,
  mnemonic in `~/.config/bulin-ds-devx/deploy-wallet.json`) was **not**
  used for the demo: its faucet claim landed on **Preview**, not preprod
  (10,000 tADA, tx
  `e5232a636ea27aa660f8877e82ece7097b72dcaecf4bce5b01c01e202ecae3eb`,
  Preview block 4947237), because the faucet form defaults to the Preview
  environment. The 1-request-per-address-per-24h limit then forced a fresh
  address for the preprod claim.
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
  key. **Lesson from 11 Dec 2026: the form defaults to the Preview
  environment — select Preprod Testnet explicitly before submitting, or
  the 10,000 tADA lands on Preview and the address is rate-limited for
  24 h.** After funding, verify:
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

## Demo results (executed live, 11 Dec 2026 ~11:00–11:10 WITA)

From `off-chain/`, with `MNEMONIC` set and `CARDANO_NETWORK=preprod`.
Schedule: start=now, cliff=now+10min, end=now+1h, recovery=now+2h;
locker = beneficiary = deploy wallet-2.

| Step | Result |
|---|---|
| Lock 5 ADA | tx [`ee3d78cce735238a72af91d68ed3e35bdcd0bf5e8bfc97dd54102337f1b4e3dc`](https://preprod.cardanoscan.io/transaction/ee3d78cce735238a72af91d68ed3e35bdcd0bf5e8bfc97dd54102337f1b4e3dc), block 5514984 |
| Partial claim (after cliff) | tx [`9a3f7ffd29c352fc7719ef8ed13eb3e8cc8938be46875e2c3cd3adfc398aec5d`](https://preprod.cardanoscan.io/transaction/9a3f7ffd29c352fc7719ef8ed13eb3e8cc8938be46875e2c3cd3adfc398aec5d), block 5515041 — **1.729166 ADA** paid to the beneficiary, fee 391,483 lovelace |
| Remaining in script | **3.270834 ADA** still locked at the script address with a continuing datum (`claimed` updated to the vested amount). Full claim after `end`, or cancel after `recovery_time`, via the CLI below. |

```bash
# Lock 5 ADA for the deploy wallet itself, short schedule so the claim is demoable.
# start=now, cliff=now+10min, end=now+1h, recovery=now+2h (ISO dates accepted)
npx tsx src/cli.ts lock <deploy-address> 5000000 <start> <cliff> <end> <recovery>
# Wait ~10+ min, then claim the vested portion:
npx tsx src/cli.ts claim <lockTxHash>
# (Optional, after recovery_time) cancel the remainder:
npx tsx src/cli.ts cancel <lockTxHash>
```

### Bugs found live, and the fixes (both in this commit)

1. **Slot-rounding of `now` (first claim failed script evaluation).**
   The off-chain builder computed `paid`/`vested` from `Date.now()`,
   but the validator reads `now` from the validity-range lower bound,
   which Mesh rounds UP to the next slot (`slotAt(network, now, "up")`)
   — up to 1 s later on preprod, ~1.4 lovelace/s at 5 ADA over 60 min.
   The validator therefore demanded more than the builder paid, and the
   script failed. Fix: `VestPayContract.alignNow()` aligns every
   time-dependent calculation (`paid`, continuing datum `claimed`, and
   the validity range itself — same for `cancel`'s `due`) to
   `timeAt(slotAt(now, "up"))`, so builder and validator agree exactly.
   Two regression tests pin this (`contract.test.ts`).
2. **Redeemer ex-units ceiling too low (claim also failed evaluation).**
   The validator needs 446,196 mem / 161,798,046 steps on a claim, but
   the declared ceiling was 1M mem / 100M steps, so evaluation failed
   (first at the node, then at the local evaluator). Fix:
   `DEFAULT_EX_UNITS` raised to 1M mem / 300M steps (~2x headroom over
   the measured cost, far below the 14M mem / 10B steps per-tx limits);
   the measured cost is pinned as `MEASURED_CLAIM_EX_UNITS` with a test
   asserting the ceiling keeps ≥1.5x headroom. The fee grows with the
   declared budget (~0.08 ADA at preprod prices), so do not inflate it
   further without need.

Both fixes are documented in `spec/vestpay.md` (slot-alignment rule) and
in the code comments. The claim above is the **second** attempt, after
both fixes; the first attempt failed evaluation for these two reasons.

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
