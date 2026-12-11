# VestPay protocol

> Spesifikasi protokol **VestPay** — linear vesting vault untuk gaji / pembayaran
> freelance streaming. Menggantikan contoh gift-card. Dokumen ini adalah
> **kontrak off-chain ↔ on-chain** untuk VestPay. Validator Aiken (Lane A,
> `on-chain/`) adalah sumber kebenaran on-chain; bila dokumen ini dan validator
> berbeda, validator yang menang dan dokumen ini harus diperbaiki.
>
> Desain diadaptasi dari [Linear Vesting spec](https://github.com/input-output-hk/contracts-library/blob/main/docs/vesting/spec.md)
> milik IOG contracts-library (datum immutable, multi-aset, `Credential`),
> dengan penyederhanaan yang disengaja untuk hackathon ini: **satu aset saja
> (lovelace)**, **datum mutable** (field `claimed` diakumulasi tiap klaim),
> **`cliff`**, dan **aktor bertipe `Address`** (otorisasi selalu lewat tanda
> tangan key).

## Aktor

| Aktor | Peran |
|---|---|
| **Locker** | Mengunci lovelace, menetapkan jadwal. Satu-satunya yang bisa `Cancel`, hanya setelah `recovery_time`. |
| **Beneficiary** | Satu-satunya yang bisa `Claim` bagian yang sudah vested. |

## Datum — `VestPayDatum`

Disimpan inline di output yang dikunci di alamat script. Satu UTxO =
satu jadwal vesting.

| Field | Type | Meaning |
|---|---|---|
| `beneficiary` | `Address` | Yang boleh `Claim`. Harus alamat key (payment credential `VerificationKey`). |
| `locker` | `Address` | Yang boleh `Cancel`. Harus alamat key. |
| `start` | `Int` | POSIX ms: vesting mulai berjalan. |
| `cliff` | `Int` | POSIX ms: sebelum ini tidak ada yang bisa diklaim. |
| `end` | `Int` | POSIX ms: pada/sesudah ini seluruh total vested. |
| `recovery_time` | `Int` | POSIX ms: pada/sesudah ini locker boleh cancel. |
| `total` | `Int` | Total lovelace yang di-vest. |
| `claimed` | `Int` | Lovelace yang sudah dibayarkan ke beneficiary (kumulatif). |

Serialisasi CBOR: `Constr 0 [beneficiary, locker, start, cliff, end,
recovery_time, total, claimed]` — urutan field ini WAJIB sama dengan
definisi datum di `blueprint/plutus.json` (`definitions`). `beneficiary` /
`locker` adalah `Address` (payment credential + stake credential opsional),
**bukan** vkh mentah — modul `off-chain/src/datum.ts` harus menserialisasi
`Address`, bukan `ByteArray`.

### Invarian datum (dicek on-chain pada `Claim` dan `Cancel`)

```
start < cliff, cliff <= end, end <= recovery_time, 0 <= claimed <= total
```

Datum yang melanggar ditolak validator — dana di UTxO semacam itu tidak bisa
bergerak (fail closed). Di sisi builder, `total > 0` juga wajib (off-chain).

## Rumus vested (cermin on-chain)

`vested(now)` — semua waktu POSIX ms. `now` dibaca dari **lower bound**
validity range transaksi (harus `Finite`; range tanpa lower bound ditolak).
Karena ledger menjamin slot asli `>= lower bound` dan `vested` monoton naik,
beneficiary tidak pernah menarik lebih dari yang benar-benar sudah vest saat
inklusi.

> **Penyelarasan slot (ditemukan live di preprod, 11 Des 2026).** Mesh
> mengubah `validity({ from: now })` menjadi slot dengan
> `slotAt(network, now, "up")`, dan ledger melaporkan lower bound sebagai
> waktu POSIX awal slot itu — jadi `now` yang dilihat validator adalah
> `timeAt(slotAt(now, "up"))`, sampai satu slot (1 detik di preprod) LEBIH
> LAMBAT dari jam dinding. Pada 5 ADA selama 60 menit itu ≈ 1,4 lovelace
> per detik: cukup untuk membuat validator menuntut `paid` lebih besar dari
> yang dibayar builder, dan script gagal. Karena itu builder WAJIB menghitung
> SEMUA besaran yang bergantung waktu (`paid`, datum lanjutan `claimed'`,
> dan validity range itu sendiri) dari `now` yang sudah disejajarkan slot,
> bukan dari jam dinding mentah — klaim yang dibangun dari `Date.now()`
> tanpa penyelarasan bisa gagal evaluasi script. Aturan yang sama berlaku
> untuk `cancel` (`due` dihitung pada `now` yang disejajarkan).

```
now < cliff  -> 0
now >= end   -> total
lainnya      -> total * (now - start) / (end - start)   (pembagian bulat ke bawah)
```

Cabang tengah hanya tercapai saat `now >= cliff > start`, jadi pembilang dan
penyebut selalu positif — pembagian integer Aiken di sini sama dengan floor.
`paid = vested(now) - claimed`; klaim dengan `paid <= 0` ditolak.

## Redeemer

| Aksi | Redeemer |
|---|---|
| `Claim` | `Constr 0 []` |
| `Cancel` | `Constr 1 []` |

## Transaksi

### `lock` — locker mengunci lovelace

- 1 output ke alamat script VestPay, nilai `{ lovelace: total }`
  (+ buffer min-UTxO bila perlu, lihat § Aset di bawah),
  datum inline `VestPayDatum` dengan `claimed = 0`.
- Tidak menjalankan script (tidak ada input script).
- Off-chain menolak jadwal yang melanggar invarian di atas.

### `claim` — beneficiary klaim bagian vested

- Input: UTxO vesting (script), redeemer `Claim`.
- Beneficiary harus menandatangani tx.
- `validity({ from: now })`: lower bound validity range adalah `now` yang
  dipakai menghitung vested.
- Validator **memaksa** ada output ke alamat `beneficiary` dengan total
  lovelace `>= paid` — jadi `claim` HARUS dijalankan dengan wallet
  beneficiary (change address payer = alamat beneficiary).
- Bila `claimed' = claimed + paid < total`, output lanjutan ke alamat script
  yang sama dengan nilai `>= total - claimed'` (= `total - vested(now)`) dan
  datum yang sama kecuali `claimed = claimed'` (= `vested(now)`).
- Bila `claimed' == total`, tidak ada output lanjutan.
- Gagal (ditolak off-chain) bila `paid <= 0`, atau bila sisa
  `total - vested(now)` di bawah min-UTxO (~1.500.000 lovelace) tapi > 0:
  output lanjutan sekecil itu tidak valid di ledger, jadi klaim parsial
  semacam itu tidak bisa dibangun — klaim penuh hanya mungkin setelah `end`.

### `cancel` — locker memulihkan sisa setelah recovery_time

- Input: UTxO vesting (script), redeemer `Cancel`.
- Locker harus menandatangani tx.
- `validity({ from: now })`, dengan `now >= recovery_time`
  (ditolak off-chain bila belum waktunya).
- Validator **memaksa** pembagian eksplisit (bukan sekadar "sisa ke change"):
  dengan `due = vested(now) - claimed` (= `total - claimed`, karena
  `now >= recovery_time >= end`) dan `vault` = lovelace di UTxO vault,
  tx harus membayar `>= due` ke alamat `beneficiary` (bila `due > 0`) dan
  `>= vault - due` ke alamat `locker`. Bila `due == 0` (sudah diklaim penuh),
  seluruh sisa ke locker.
- Tidak ada output lanjutan ke script (UTxO ditutup). `cancel` HARUS
  dijalankan dengan wallet locker agar output locker menjadi change-nya.

## Aset

- **Lovelace saja.** Vault UTxO memegang lovelace; tidak ada token.
- Nilai vault yang sehat adalah `total - claimed` lovelace. Locker **boleh**
  mendanai vault di atas itu (mis. buffer min-UTxO): kelebihan itu **tidak**
  dilindungi jadwal — pada `Claim` pertama, kelebihan boleh disapu
  beneficiary; pada `Cancel`, kelebihan kembali ke locker. Lock builder harus
  mendanai tepat `total` lovelace kecuali buffer min-UTxO yang disadari.

## Validator

- Satu spending validator `vestpay` (Plutus V3, tanpa parameter),
  dibaca dari `blueprint/plutus.json` lewat `findValidator(..., "vestpay.spend")`.
  Off-chain TIDAK PERNAH meng-hardcode script bytes.
- Alamat script diturunkan dari blueprint (`scriptAddress`), bukan
  di-hardcode — frontend dan CLI memakai cara yang sama.
- Validator tidak memakai parameter (tanpa `applyParamsToScript`).

## Invariants

1. **Otorisasi klaim.** `Claim` hanya valid bila beneficiary menandatangani.
2. **Tidak ada over-release.** Setelah `Claim` pada `now`, tiap instance
   menyimpan sedikitnya `total - vested(now)` lovelace di sedikitnya `k`
   output lanjutan (satu per instance, `k` = jumlah input berdatum sama di
   tx), jadi kumulatif yang ditarik dari satu instance tidak pernah melebihi
   `vested(now)` — lintas transaksi juga. Aturan penghitungan `k` menutup
   serangan double-satisfaction dan merge pada klaim batch.
3. **Integritas jadwal.** Output lanjutan mereproduksi datum byte-for-byte
   kecuali `claimed`, di alamat yang sama persis; jadwal, aktor, dan total
   tidak bisa diedit di tengah jalan.
4. **Vesting penuh ⇒ bebas.** Saat `now >= end`, sisa boleh ditarik seluruhnya
   tanpa output lanjutan.
5. **Otorisasi & waktu cancel.** `Cancel` hanya valid bila locker
   menandatangani dan `now >= recovery_time`, dengan datum yang memenuhi
   invarian. Locker tidak pernah bisa merebut dana yang belum vest.
6. **Komposabilitas.** Validator hanya menegaskan tentang input-inputnya
   sendiri (yang cocok alamat + datum), output lanjutan, validity range, dan
   signer. Tidak ada batasan jumlah input/output total di tx.

## Out of scope / asumsi

- **Lock tidak divalidasi on-chain.** Kebenaran datum dan pendanaan saat lock
  adalah tanggung jawab off-chain builder. Instance yang datumnya melanggar
  invarian tidak bisa di-`Claim` maupun di-`Cancel` (fail closed); instance
  yang kurang dana gagal klaim sampai ada yang menambal (fail closed).
- **Instance berdatum identik harus didanai identik.** Aturan penghitungan
  `k` mengasumsikan semua instance dengan datum yang sama memegang nilai yang
  sama (`total - claimed`). Instance identik yang didanai berbeda bisa membuat
  klaim batch yang jujur gagal (fail closed, bukan over-release).
- **Beneficiary/locker harus alamat key.** Alamat script sebagai aktor akan
  selalu gagal di cek signer (validator tidak mendukung otorisasi withdraw-0).
- **Surplus tidak dilindungi** (lihat § Aset).

## Implementation

- Validator + unit test: `on-chain/validators/vestpay.ak`.
- Blueprint: `blueprint/plutus.json` (validator `vestpay`, tanpa parameter).
- Transaksi: `off-chain/` (MeshJS) — mengikuti bentuk tx di atas.
