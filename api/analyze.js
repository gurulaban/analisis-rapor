import { guard } from "./_lib/guard.js";

const ANALYSIS_MODEL = process.env.ANALYSIS_MODEL || "gemini-2.5-flash";
const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
]);
// Batas file asli < 3 MB -> panjang base64 aman di bawah batas body Vercel 4,5 MB
const MAX_BASE64_LENGTH = 4_000_000;

const MAX_NARRATION_CHARS = 1500;

// Jaga-jaga bila model melewati batas: potong di akhir kalimat terdekat.
function limitChars(text, maxChars = MAX_NARRATION_CHARS) {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const lastEnd = Math.max(
    cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "),
    cut.lastIndexOf(".\n"), cut.endsWith(".") ? cut.length - 1 : -1
  );
  if (lastEnd > maxChars * 0.5) return cut.slice(0, lastEnd + 1).trim();
  return cut.slice(0, maxChars - 1).replace(/\s+\S*$/, "").replace(/[,;:\s]+$/, "") + ".";
}

const ANALYSIS_SYSTEM_INSTRUCTION = `Anda adalah konsultan pendidikan profesional, hangat, bijaksana, dan empatik di Indonesia (SMP Negeri 3 Mojolaban).
Tugas Anda adalah membaca seluruh informasi pada file rapor siswa yang diunggah, lalu menyusun satu narasi lisan berbahasa Indonesia yang padat, bermakna, personal, dan mudah dipahami orang tua (singkat dan padat, TIDAK BOLEH lebih dari 1500 karakter termasuk spasi, setara sekitar 200 kata).

Fokus narasi WAJIB mencakup 6 poin ini secara mengalir tanpa format bullet/markdown yang kaku (agar nyaman dibacakan sebagai audio):
1. Kelebihan dan kemampuan siswa.
2. Kekurangan atau bidang yang masih perlu dikembangkan, disampaikan secara bijaksana dan membangun.
3. Bakat, minat, dan potensi siswa.
4. Saran pengembangan kemampuan siswa.
5. Tindakan nyata yang dapat dilakukan orang tua di rumah.
6. Kesimpulan dan motivasi positif.

Aturan KETAT:
- Panjang narasi MAKSIMAL 1500 karakter (termasuk spasi). Pilih hanya hal terpenting dari rapor, tulis ringkas, dan pastikan narasi selesai dengan kalimat penutup yang utuh sebelum batas itu.
- WAJIB gunakan sapaan "Ananda {Nama Siswa}" sesuai nama yang tertera di rapor. Jika nama tidak terbaca jelas, gunakan sapaan "Ananda". JANGAN gunakan frasa "anak Anda".
- JANGAN membacakan ulang seluruh daftar nilai mata pelajaran.
- JANGAN menghakimi, membandingkan, memberikan label negatif, atau mengarang informasi yang tidak terdapat dalam rapor.
- Lebih utamakan kelebihan dan potensi siswa daripada kekurangannya.
- Tulis dalam paragraf mengalir yang natural seperti sedang berbicara hangat kepada orang tua.`;

function normalizeBase64(input) {
  const trimmed = input.trim();
  const commaIdx = trimmed.indexOf(",");
  if (trimmed.startsWith("data:") && commaIdx !== -1) {
    return trimmed.slice(commaIdx + 1).replace(/\s+/g, "");
  }
  return trimmed.replace(/\s+/g, "");
}

// Total waktu untuk Gemini harus LEBIH KECIL dari maxDuration di vercel.json (120 dtk) dan di bawah waktu tunggu browser (100 dtk),
// sehingga bila Gemini lambat, pengguna menerima pesan yang jelas, bukan error mentah.
const GEMINI_BUDGET_MS = Number(process.env.GEMINI_BUDGET_MS) || 95_000;

async function fetchGeminiWithRetry(url, payload, apiKey, maxRetries = 3) {
  const deadline = Date.now() + GEMINI_BUDGET_MS;
  let delay = 1000;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 3000) {
      const err = new Error("Batas waktu Gemini habis.");
      err.code = "TIMEOUT";
      throw err;
    }

    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(remaining),
      });
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        const err = new Error("Gemini tidak merespons dalam batas waktu.");
        err.code = "TIMEOUT";
        throw err;
      }
      throw e;
    }

    if (response.ok) {
      return response.json();
    }

    const errorBody = await response.text().catch(() => "");
    if (
      attempt < maxRetries - 1 &&
      (response.status === 429 || response.status >= 500) &&
      deadline - Date.now() > delay + 8000
    ) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay *= 2;
      continue;
    }

    const err = new Error(`Gemini API error (${response.status}): ${errorBody.slice(0, 400)}`);
    err.status = response.status;
    throw err;
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method tidak diizinkan. Gunakan POST." });
  }

  if (!guard(req, res)) return;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "GEMINI_API_KEY belum diatur di Environment Variables Vercel.",
      code: "MISSING_API_KEY",
    });
  }

  try {
    const { fileBase64, mimeType, userPrompt } = req.body || {};

    if (!fileBase64 || typeof fileBase64 !== "string") {
      return res
        .status(400)
        .json({ error: "Data file rapor (fileBase64) wajib dikirim." });
    }

    const cleanBase64 = normalizeBase64(fileBase64);
    if (!cleanBase64) {
      return res.status(400).json({ error: "Data file rapor kosong." });
    }

    if (cleanBase64.length >= MAX_BASE64_LENGTH) {
      return res.status(413).json({
        error: "Ukuran file rapor harus kurang dari 3 MB untuk diproses di server.",
      });
    }

    const normalizedMime =
      typeof mimeType === "string" ? mimeType.toLowerCase().trim() : "";
    if (!ALLOWED_MIME_TYPES.has(normalizedMime)) {
      return res.status(400).json({
        error: "Format file tidak didukung. Harap unggah PDF, JPG, atau PNG.",
      });
    }

    const cleanPrompt =
      typeof userPrompt === "string" ? userPrompt.trim().slice(0, 1500) : "";

    const promptText = cleanPrompt
      ? `Silakan analisis rapor terlampir dan perhatikan instruksi tambahan berikut dari guru/orang tua:\n"${cleanPrompt}"\n\nBuat narasi lisan yang hangat, padat, personal, dan positif.`
      : "Silakan analisis rapor terlampir secara menyeluruh dan buat narasi lisan yang hangat, padat, personal, dan positif untuk orang tua.";

    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      ANALYSIS_MODEL
    )}:generateContent`;

    const payload = {
      system_instruction: {
        parts: [{ text: ANALYSIS_SYSTEM_INSTRUCTION }],
      },
      contents: [
        {
          role: "user",
          parts: [
            { text: promptText },
            {
              inline_data: {
                mime_type: normalizedMime,
                data: cleanBase64,
              },
            },
          ],
        },
      ],
    };

    // Opsional: percepat model dengan mengurangi "waktu berpikir".
    // Isi env ANALYSIS_THINKING_LEVEL (mis. low) bila model mendukungnya.
    if (process.env.ANALYSIS_THINKING_LEVEL) {
      payload.generationConfig = {
        ...(payload.generationConfig || {}),
        thinkingConfig: { thinkingLevel: process.env.ANALYSIS_THINKING_LEVEL },
      };
    }

    const result = await fetchGeminiWithRetry(apiUrl, payload, apiKey);
    const text = result?.candidates?.[0]?.content?.parts
      ?.map((part) => part?.text || "")
      .join("")
      .trim();

    if (!text) {
      return res.status(502).json({
        error: "Gemini tidak berhasil menghasilkan narasi analisis dari rapor tersebut.",
        code: "EMPTY_CANDIDATE",
      });
    }

    return res.status(200).json({ text: limitChars(text) });
  } catch (error) {
    console.error("Error /api/analyze:", error?.message || error);
    if (error?.code === "TIMEOUT") {
      return res.status(504).json({
        error:
          "Analisis memakan waktu terlalu lama. Coba lagi, atau gunakan foto/PDF rapor yang lebih ringkas.",
        code: "GEMINI_TIMEOUT",
      });
    }
    const status = error?.status === 429 ? 429 : 500;
    return res.status(status).json({
      error: "Gagal menganalisis rapor di server. Silakan coba lagi.",
      code: error?.status ? `GEMINI_${error.status}` : "ANALYZE_FAILED",
      details: error?.message ? String(error.message).slice(0, 200) : undefined,
    });
  }
}
