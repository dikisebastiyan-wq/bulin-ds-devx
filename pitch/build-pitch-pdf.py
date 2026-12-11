#!/usr/bin/env python3
"""Build pitch/VestPay-pitch.pdf from structured content (mirrors VestPay-pitch.md).
Run: python3 pitch/build-pitch-pdf.py  (from repo root)
"""
import os
from fpdf import FPDF

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "pitch", "VestPay-pitch.pdf")

TITLE = "VestPay"
SUBTITLE = "Bayaran yang mengalir seperti jam kerja - vault vesting linear on-chain di Cardano"
META = "Tim bulin-ds  |  Diki Sebastiyan (solo)  |  Cardano DevX Hackathon, 10-13 Desember 2026"

SECTIONS = [
    ("1. Masalah",
     "Bayaran freelance dan gaji proyek hari ini selalu lump sum dan berbasis kepercayaan - dan kedua belah pihak dirugikan:\n"
     "\u2022  Pekerja kerja dulu, dibayar belakangan: risiko tidak dibayar setelah pekerjaan selesai. Sengketa berakhir di chat, bukan di bukti.\n"
     "\u2022  Klien bayar penuh di muka: risiko uang dibawa kabur sebelum pekerjaan selesai.\n"
     "\u2022  Escrow konvensional butuh perantara, biaya besar, lambat, dan tidak transparan: uangnya ada di rekening siapa, dan siapa yang memutuskan pencairannya?\n"
     "Di Indonesia saja, jutaan pekerja lepas dan UMKM (contoh: usaha laundry dengan karyawan harian dan freelancer) membayar upah secara manual dan rentan sengketa. "
     "Tidak ada alat sederhana yang membuat jadwal bayar ditegakkan oleh kode, bukan oleh janji."),
    ("2. Solusi: VestPay",
     "VestPay adalah vault vesting linear on-chain di Cardano. Pemberi kerja (locker) mengunci lovelace ke sebuah smart contract dengan jadwal yang tidak bisa diubah; "
     "penerima (beneficiary) mengklaim bagiannya sedikit demi sedikit sesuai waktu yang sudah berjalan.\n"
     "\u2022  Kunci sekali, jadwal terkunci. Setelah lock, tidak ada siapa pun - termasuk locker sendiri - yang bisa mengubah beneficiary, total, atau jadwal.\n"
     "\u2022  Vesting linear dengan cliff. Sebelum cliff: 0 yang bisa diklaim. Setelah cliff sampai end: bagian vested tumbuh linear dengan waktu. Setelah end: seluruh total bisa diklaim.\n"
     "\u2022  Pemulihan yang adil. Setelah recovery_time, locker boleh cancel dan menarik kembali sisa yang tidak pernah ter-vesting (mis. pekerja berhenti di tengah jalan). Yang sudah vested tetap milik beneficiary.\n"
     "Satu vault = satu UTxO = satu jadwal vesting. Sederhana, bisa diaudit, dan murah: tidak ada token, tidak ada admin key, tidak ada minting policy."),
    ("3. Cara kerja",
     "Tiga aksi, semuanya lewat CLI atau dApp web (CIP-30):\n"
     "\u2022  lock (locker): kunci N lovelace + datum jadwal (beneficiary, locker, start, cliff, end, recovery_time, total, claimed = 0) ke alamat script VestPay.\n"
     "\u2022  claim (beneficiary): klaim vested(now) - claimed. Bila belum 100% vested, sisa kembali ke vault dengan datum claimed yang diperbarui.\n"
     "\u2022  cancel (locker, setelah recovery_time): tarik seluruh sisa yang belum ter-vesting.\n"
     "Rumus vested (identik on-chain dan off-chain):  now < cliff -> 0;  now >= end -> total;  lainnya -> total * (now - start) / (end - start).\n"
     "Demo live (preprod): lock 5 ADA, cliff 10 menit, end 1 jam, recovery 2 jam - klaim pertama bisa didemonstrasikan dalam satu sesi presentasi. Alamat script dan tx hash demo ada di README.md dan deploy/PREPROD.md."),
    ("4. Keamanan - apa yang TIDAK bisa dilakukan penyerang",
     "Validator VestPay adalah satu spending validator Plutus V3 tanpa parameter, dibaca semua komponen dari blueprint/plutus.json. Invarian yang ditegakkan on-chain:\n"
     "1. Hanya beneficiary yang bisa claim - transaksi claim wajib ditandatangani beneficiary.\n"
     "2. Hanya locker yang bisa cancel, dan hanya setelah recovery_time.\n"
     "3. Tidak bisa klaim lebih dari yang vested - output lanjutan wajib bernilai total - vested(now) dengan datum claimed = vested(now).\n"
     "4. Jadwal tidak bisa diubah - datum disimpan inline di UTxO vault; tidak ada redeemer atau jalur apa pun yang memutasi jadwal.\n"
     "5. Tidak ada admin / backdoor - validator tanpa parameter berarti tidak ada kunci admin; tidak ada minting policy yang bisa mencetak token klaim palsu.\n"
     "6. Tidak bisa menguras vault sebelum waktunya - sebelum cliff, claimable = 0 dan klaim ditolak off-chain maupun on-chain.\n"
     "Yang sengaja tidak dijanjikan: validator tidak memeriksa identitas dunia nyata (itu tugas KYC di luar chain), dan tidak melindungi dari locker yang memang sengaja mengunci dengan jadwal yang merugikan - jadwal terlihat transparan di datum sebelum beneficiary menyetujui pekerjaan. "
     "Pengujian: unit test Aiken di on-chain/, 23 test off-chain (MeshJS, termasuk build klaim parsial dengan output lanjutan), dan integration test devnet (Yaci DevKit)."),
    ("5. Model bisnis - kenapa ini berkelanjutan",
     "Siapa yang membayar:\n"
     "\u2022  Per vault (B2C): fee kecil saat lock, mis. 2 ADA atau 0,5% dari total (mana yang lebih kecil) - dibayar locker sekali, tanpa langganan. Pada 1.000 vault/bulan @ rata-rata 500 ADA, fee 0,5% = 2.500 ADA/bulan.\n"
     "\u2022  Payroll SaaS untuk UMKM (B2B): paket bulanan untuk usaha seperti laundry, warung, dan studio kecil: pemilik mengunci gaji mingguan karyawan/freelance sekali di awal bulan; karyawan klaim harian sesuai jam kerja. Harga langganan Rp 50-100 ribu/bulan per usaha - jauh lebih murah dari sengketa gaji satu kali.\n"
     "\u2022  DAO & tim token (B2B): vesting contributor dan tim proyek - pasar yang sudah terbukti membayar untuk alat vesting.\n"
     "Kenapa berkelanjutan: biaya marginal per vault hampir nol (satu transaksi lock + beberapa claim), tidak ada kustodi (dana tidak pernah dipegang VestPay - selalu di script), dan setiap vault yang berhasil menjadi bukti yang menarik vault berikutnya. "
     "Jalur ke mainnet: audit eksternal + fee switch yang transparan di kontrak (bukan di tangan admin)."),
    ("6. Kenapa VestPay menang",
     "1. Selesai end-to-end, bukan slideware. Validator Aiken + CLI MeshJS + dApp web (CIP-30) + deploy preprod + test - semuanya di repo ini dan bisa dijalankan dengan just build, just test, just frontend.\n"
     "2. Menggunakan toolkit dengan benar. Dibangun dari cardano-init (Aiken + MeshJS + Yaci DevKit) mengikuti kontrak interface-nya: blueprint sebagai sumber kebenaran, .env sebagai connection seam.\n"
     "3. Keamanan sebagai fitur utama, bukan catatan kaki. Invarian ditulis di spesifikasi (spec/vestpay.md), diuji on-chain dan off-chain, dan dijelaskan apa yang tidak bisa dilakukan penyerang.\n"
     "4. Masalah nyata, pasar nyata. Bukan DeFi untuk DeFi - ini alat bayar untuk pekerja dan UMKM yang hari ini masih mengandalkan janji.\n"
     "5. Tim solo yang mengeksekusi penuh. Satu orang, satu minggu hackathon: spek, validator, off-chain, frontend, dan deploy."),
]

FOOTER = "VestPay - bayaran yang mengalir seperti jam kerja. Dibangun di Cardano, diuji di preprod, siap ke mainnet."


def tx(text):
    """Core fonts (Helvetica) are latin-1 only: fold unsupported glyphs."""
    return (
        text.replace("\u2022", "-")
        .replace("\u2014", "-")
        .replace("\u2013", "-")
        .replace("\u2019", "'")
        .replace("\u201c", '"')
        .replace("\u201d", '"')
        .replace("\u2026", "...")
    )


class PitchPDF(FPDF):
    def header(self):
        if self.page_no() == 1:
            return
        self.set_font("Helvetica", "I", 8)
        self.set_text_color(120, 120, 120)
        self.cell(0, 8, "VestPay  |  Cardano DevX Hackathon  |  Tim bulin-ds", align="R")
        self.ln(12)

    def footer(self):
        self.set_y(-15)
        self.set_font("Helvetica", "I", 8)
        self.set_text_color(120, 120, 120)
        self.cell(0, 10, f"Halaman {self.page_no()}/{{nb}}", align="C")


def main():
    pdf = PitchPDF()
    pdf.alias_nb_pages()
    pdf.set_auto_page_break(auto=True, margin=20)
    pdf.set_margins(20, 18, 20)
    pdf.add_page()

    # Title block
    pdf.set_font("Helvetica", "B", 34)
    pdf.set_text_color(10, 40, 90)
    pdf.cell(0, 16, tx(TITLE), new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", "", 13)
    pdf.set_text_color(40, 40, 40)
    pdf.multi_cell(0, 7, tx(SUBTITLE))
    pdf.ln(3)
    pdf.set_font("Helvetica", "I", 10)
    pdf.set_text_color(100, 100, 100)
    pdf.multi_cell(0, 6, tx(META))
    pdf.ln(4)
    pdf.set_draw_color(10, 40, 90)
    pdf.set_line_width(0.8)
    pdf.line(pdf.l_margin, pdf.get_y(), pdf.w - pdf.r_margin, pdf.get_y())
    pdf.ln(6)

    for heading, body in SECTIONS:
        pdf.set_font("Helvetica", "B", 14)
        pdf.set_text_color(10, 40, 90)
        pdf.multi_cell(0, 8, tx(heading))
        pdf.ln(1)
        pdf.set_font("Helvetica", "", 11)
        pdf.set_text_color(30, 30, 30)
        pdf.multi_cell(0, 6.5, tx(body))
        pdf.ln(5)

    pdf.set_draw_color(10, 40, 90)
    pdf.line(pdf.l_margin, pdf.get_y(), pdf.w - pdf.r_margin, pdf.get_y())
    pdf.ln(4)
    pdf.set_font("Helvetica", "I", 10)
    pdf.set_text_color(80, 80, 80)
    pdf.multi_cell(0, 6, tx(FOOTER))

    pdf.output(OUT)
    print("wrote", OUT)


if __name__ == "__main__":
    main()
