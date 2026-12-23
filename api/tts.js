import { guard } from "./_lib/guard.js";

const TTS_MODEL = process.env.TTS_MODEL || "gemini-2.5-flash-preview-tts";
const ALLOWED_VOICES = new Set(["Kore", "Aoede", "Leda", "Zephyr", "Puck", "Charon"]);
const MAX_TEXT_LENGTH = 12_000;

// Total waktu untuk Gemini dibatasi 55 detik (batas fungsi Vercel = 60 detik),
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
  if (!guard(req, res)) return;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "GEMINI_API_KEY belum diatur di Environment Variables Vercel.",
    });
  }

  try {
    const { narrationText, voiceName } = req.body || {};

    if (!narrationText || typeof narrationText !== "string") {
      return res
        .status(400)
        .json({ error: "Teks narasi (narrationText) wajib dikirim." });
    }

    const cleanText = narrationText.trim();
    if (!cleanText) {
      return res
        .status(400)
        .json({ error: "Teks narasi tidak boleh kosong." });
    }

    if (cleanText.length > MAX_TEXT_LENGTH) {
      return res.status(413).json({
        error: "Teks narasi terlalu panjang untuk diproses TTS.",
      });
    }

    const selectedVoice =
      typeof voiceName === "string" && ALLOWED_VOICES.has(voiceName)
        ? voiceName
        : "Kore";

    const ttsPrompt = `Bacakan narasi berikut dalam Bahasa Indonesia dengan suara yang natural, hangat, lembut, jelas, dan profesional seperti seorang konsultan pendidikan yang sedang berbicara langsung dengan orang tua:\n\n${cleanText}`;

    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      TTS_MODEL
    )}:generateContent`;

    const payload = {
      contents: [
        {
          parts: [{ text: ttsPrompt }],
        },
      ],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: selectedVoice,
            },
          },
        },
      },
    };

    const result = await fetchGeminiWithRetry(apiUrl, payload, apiKey);
    const audioPart = result?.candidates?.[0]?.content?.parts?.find(
      (part) => part?.inlineData && part.inlineData.data
    );

    if (!audioPart) {
      return res.status(502).json({
        error: "Layanan Gemini TTS tidak mengembalikan data audio.",
      });
    }

    return res.status(200).json({
      audioBase64: audioPart.inlineData.data,
      mimeType: audioPart.inlineData.mimeType || "audio/L16;rate=24000",
    });
  } catch (error) {
    console.error("Error /api/tts:", error?.message || error);
    if (error?.code === "TIMEOUT") {
      return res.status(504).json({
        error: "Pembuatan audio memakan waktu terlalu lama. Coba lagi sebentar lagi.",
        code: "TTS_TIMEOUT",
      });
    }
    return res.status(500).json({
      error: "Gagal membuat audio TTS di server. Silakan coba lagi.",
    });
  }
}