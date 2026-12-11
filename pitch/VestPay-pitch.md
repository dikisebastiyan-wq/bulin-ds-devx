# VestPay — Pitch

**Tim bulin-ds — Diki Sebastiyan (solo) — Cardano DevX Hackathon, 10–13 Desember 2026**

> Gaji dan fee freelance seharusnya mengalir seperti jam kerja — sedikit demi
> sedikit, otomatis, dan tidak bisa diutak-atik siapa pun. VestPay membuat
> janji bayar itu menjadi kode yang tidak bisa dibatalkan sepihak.

---

## 1. Masalah

Bayaran freelance dan gaji proyek hari ini selalu lump sum dan berbasis
kepercayaan — dan kedua belah pihak dirugikan:

- **Pekerja kerja dulu, dibayar belakangan** — risiko tidak dibayar setelah
  pekerjaan selesai. Sengketa berakhir di chat, bukan di bukti.
- **Klien bayar penuh di muka** — risiko uang dibawa kabur sebelum pekerjaan
  selesai.
- **Escrow konvensional** butuh perantara, biaya besar, lambat, dan tidak
  transparan: uangnya ada di rekening siapa, dan siapa yang memutuskan
  pencairannya?

Di Indonesia saja, jutaan pekerja lepas dan UMKM (contoh: usaha laundry
dengan karyawan harian dan freelancer) membayar upah secara manual dan
rentan sengketa. Tidak ada alat sederhana yang membuat jadwal bayar
**ditegakkan oleh kode, bukan oleh janji**.

## 2. Solusi: VestPay

VestPay adalah **vault vesting linear on-chain** di Cardano. Pemberi kerja
(*locker*) mengunci lovelace ke sebuah smart contract dengan jadwal yang
tidak bisa diubah; penerima (*beneficiary*) mengklaim bagiannya sedikit demi
sedikit sesuai waktu yang sudah berjalan.

- **Kunci sekali, jadwal terkunci.** Setelah `lock`, tidak ada siapa pun —
  termasuk locker sendiri — yang bisa mengubah beneficiary, total, atau
  jadwal.
- **Vesting linear dengan cliff.** Sebelum cliff: 0 yang bisa diklaim.
  Setelah cliff sampai end: bagian vested tumbuh linear dengan waktu.
  Setelah end: seluruh total bisa diklaim.
- **Pemulihan yang adil.** Setelah `recovery_time`, locker boleh `cancel`
  dan menarik kembali sisa yang tidak pernah ter-vesting (mis. pekerja
  berhenti di tengah jalan). Yang sudah vested tetap milik beneficiary.

Satu vault = satu UTxO = satu jadwal vesting. Sederhana, bisa diaudit, dan
murah: tidak ada token, tidak ada admin key, tidak ada minting policy.

## 3. Cara kerja

Tiga aksi, semuanya lewat CLI atau dApp web (CIP-30):

| Aksi | Siapa | Apa yang terjadi |
|---|---|---|
| `lock` | Locker | Kunci N lovelace + datum jadwal (beneficiary, locker, start, cliff, end, recovery_time, total, claimed = 0) ke alamat script VestPay |
| `claim` | Beneficiary | Klaim `vested(now) - claimed`. Bila belum 100% vested, sisa kembali ke vault dengan datum `claimed` yang diperbarui |
| `cancel` | Locker, setelah `recovery_time` | Tarik seluruh sisa yang belum ter-vesting |

Rumus vested (identik on-chain dan off-chain):

```
now < cliff  -> 0
now >= end   -> total
lainnya      -> total * (now - start) / (end - start)
```

**Demo live (preprod):** lock 5 ADA, cliff 10 menit, end 1 jam,
recovery 2 jam — klaim pertama bisa didemonstrasikan dalam satu sesi
presentasi. Alamat script dan tx hash demo ada di `README.md` dan
`deploy/PREPROD.md`.

## 4. Keamanan — apa yang TIDAK bisa dilakukan penyerang

Validator VestPay adalah satu spending validator Plutus V3 tanpa parameter
(Plutus V3, tanpa `applyParams`), dibaca semua komponen dari
`blueprint/plutus.json`. Invarian yang ditegakkan on-chain:

1. **Hanya beneficiary yang bisa `claim`** — transaksi claim wajib
   ditandatangani beneficiary (`guard.pubKey(beneficiary)`).
2. **Hanya locker yang bisa `cancel`, dan hanya setelah `recovery_time`.**
3. **Tidak bisa klaim lebih dari yang vested** — output lanjutan wajib
   bernilai `total - vested(now)` dengan datum `claimed = vested(now)`;
   validator memeriksa nilai dan datum lanjutan.
4. **Jadwal tidak bisa diubah** — datum disimpan inline di UTxO vault;
   tidak ada redeemer atau jalur apa pun yang memutasi jadwal.
5. **Tidak ada admin / backdoor** — validator tanpa parameter berarti tidak
   ada kunci admin yang bisa disisipkan; tidak ada minting policy yang bisa
   mencetak token klaim palsu.
6. **Tidak bisa menguras vault sebelum waktunya** — sebelum cliff,
   `claimable = 0` dan klaim ditolak off-chain maupun on-chain.

Yang **sengaja tidak** dijanjikan: validator tidak memeriksa identitas
dunia nyata (itu tugas KYC di luar chain), dan tidak melindungi dari
locker yang memang sengaja mengunci dengan jadwal yang merugikan —
jadwal terlihat transparan di datum sebelum beneficiary menyetujui
pekerjaan. Pengujian: unit test Aiken di `on-chain/`, 23 test off-chain
(MeshJS, termasuk build klaim parsial dengan output lanjutan), dan
integration test devnet (Yaci DevKit).

## 5. Model bisnis — kenapa ini berkelanjutan

**Siapa yang membayar:**

- **Per vault (B2C):** fee kecil saat `lock`, mis. 2 ADA atau 0,5% dari
  total (mana yang lebih kecil) — dibayar locker sekali, tanpa langganan.
  Pada 1.000 vault/bulan @ rata-rata 500 ADA, fee 0,5% = 2.500 ADA/bulan.
- **Payroll SaaS untuk UMKM (B2B):** paket bulanan untuk usaha seperti
  laundry, warung, dan studio kecil: pemilik mengunci gaji mingguan
  karyawan/freelance sekali di awal bulan; karyawan klaim harian sesuai
  jam kerja. Harga langganan Rp 50–100 ribu/bulan per usaha — jauh lebih
  murah dari sengketa gaji satu kali.
- **DAO & tim token (B2B):** vesting contributor dan tim proyek — pasar
  yang sudah terbukti membayar untuk alat vesting (lihat pasar vesting
  di chain lain).

**Kenapa berkelanjutan:** biaya marginal per vault hampir nol (satu
transaksi lock + beberapa claim), tidak ada kustodi (dana tidak pernah
dipegang VestPay — selalu di script), dan setiap vault yang berhasil
menjadi bukti yang menarik vault berikutnya. Jalur ke mainnet: audit
eksternal + fee switch yang transparan di kontrak (bukan di tangan admin).

## 6. Kenapa VestPay menang

1. **Selesai end-to-end, bukan slideware.** Validator Aiken + CLI MeshJS
   + dApp web (CIP-30) + deploy preprod + test — semuanya di repo ini dan
   bisa dijalankan dengan `just build`, `just test`, `just frontend`.
2. **Menggunakan toolkit dengan benar.** Dibangun dari `cardano-init`
   (Aiken + MeshJS + Yaci DevKit) mengikuti kontrak interface-nya:
   blueprint sebagai sumber kebenaran, `.env` sebagai connection seam.
3. **Keamanan sebagai fitur utama, bukan catatan kaki.** Invarian
   ditulis di spesifikasi (`spec/vestpay.md`), diuji on-chain dan
   off-chain, dan dijelaskan apa yang *tidak* bisa dilakukan penyerang.
4. **Masalah nyata, pasar nyata.** Bukan DeFi untuk DeFi — ini alat bayar
   untuk pekerja dan UMKM yang hari ini masih mengandalkan janji.
5. **Tim solo yang mengeksekusi penuh.** Satu orang, satu minggu
   hackathon: spek, validator, off-chain, frontend, dan deploy.

---

*VestPay — bayaran yang mengalir seperti jam kerja. Dibangun di Cardano,
diuji di preprod, siap ke mainnet.*
