import { createHash, timingSafeEqual } from "node:crypto";

// Pengaman bersama untuk /api/analyze dan /api/tts:
// 1) hanya POST, 2) asal permintaan harus sama dengan situs ini,
// 3) kode akses wajib benar, 4) pembatasan jumlah permintaan per IP.
//
// Catatan: pembatasan di memori ini bersifat "best effort" (tiap instance
// serverless punya memori sendiri). Untuk perlindungan penuh, aktifkan juga
// Vercel Firewall -> Rate Limiting di dasbor (lihat README).

const WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS = Number(process.env.RATE_LIMIT_MAX) || 60; // per IP / 10 menit (audio dikirim per bagian)
const MAX_FAILED = 8; // salah kode akses per IP / 10 menit

const requestLog = new Map();
const failedLog = new Map();

function hit(store, key, limit) {
  const now = Date.now();
  const recent = (store.get(key) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  store.set(key, recent);
  if (store.size > 5000) {
    for (const [k, v] of store) {
      if (!v.some((t) => now - t < WINDOW_MS)) store.delete(k);
    }
  }
  return recent.length > limit;
}

function clientIp(req) {
  const h = req.headers || {};
  const real = h["x-real-ip"];
  if (typeof real === "string" && real) return real.trim();
  const xff = h["x-forwarded-for"];
  if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

function sameOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return true; // permintaan same-origin dari browser kadang tanpa Origin
  let host;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  if (host === req.headers.host) return true;
  const extra = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return extra.includes(origin);
}

function codeMatches(given, expected) {
  const a = createHash("sha256").update(String(given || "")).digest();
  const b = createHash("sha256").update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

// Mengembalikan true bila permintaan boleh dilanjutkan.
// Bila false, respons error sudah dikirim.
export function guard(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Metode tidak diizinkan. Gunakan POST." });
    return false;
  }

  if (!sameOrigin(req)) {
    res.status(403).json({ error: "Permintaan ditolak (asal tidak diizinkan)." });
    return false;
  }

  const ip = clientIp(req);
  if (hit(requestLog, ip, MAX_REQUESTS)) {
    res.setHeader("Retry-After", "600");
    res.status(429).json({
      error: "Terlalu banyak permintaan. Mohon tunggu beberapa menit lalu coba lagi.",
    });
    return false;
  }

  const expected = process.env.ACCESS_CODE;
  if (!expected) {
    res.status(500).json({
      error: "ACCESS_CODE belum diatur di Environment Variables Vercel.",
    });
    return false;
  }

  if (!codeMatches(req.headers["x-access-code"], expected)) {
    if (hit(failedLog, ip, MAX_FAILED)) {
      res.setHeader("Retry-After", "600");
      res.status(429).json({
        error: "Terlalu banyak percobaan kode akses salah. Coba lagi beberapa menit lagi.",
      });
      return false;
    }
    res.status(401).json({ error: "Kode akses salah atau belum diisi." });
    return false;
  }

  return true;
}
