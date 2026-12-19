# Analisis Rapor Audio – SMP Negeri 3 Mojolaban

Unggah rapor (PDF/JPG/PNG, maks 3 MB) → Gemini membuat narasi potensi siswa → diubah menjadi audio MP3.

## Deploy ke Vercel
1. Import repo (Framework Preset: **Other**, tanpa build command).
2. Settings → Environment Variables (centang Production, Preview, Development):
   - `GEMINI_API_KEY` – API key Gemini
   - `ACCESS_CODE` – kode akses untuk pengguna (wajib; tanpa ini API menolak semua permintaan)
3. **Redeploy** (variabel baru hanya berlaku setelah redeploy).

## Pengamanan yang aktif di kode
- Kode akses wajib (dibandingkan secara timing-safe), batas percobaan salah per IP
- Batas 20 permintaan / IP / 10 menit (`RATE_LIMIT_MAX`)
- Permintaan dari domain lain ditolak (cek Origin)
- Header keamanan (CSP, HSTS, X-Frame-Options, dll.) di `vercel.json`
- API key hanya di server, dikirim via header, tidak pernah ke browser

## Pengamanan tambahan di dasbor (disarankan)
- Vercel → Firewall → Rate Limiting: batasi `/api/*` (mis. 10 permintaan/menit per IP)
- Vercel → Settings → Deployment Protection: aktifkan untuk Preview deployments
- Google AI Studio / Cloud Console: set batas kuota/anggaran pada API key
- Ganti `ACCESS_CODE` berkala (ubah env lalu Redeploy)

## Jalankan lokal
```
npm i -g vercel
cp .env.example .env   # isi GEMINI_API_KEY & ACCESS_CODE
vercel dev
```
