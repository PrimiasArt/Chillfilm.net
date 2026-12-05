import { metric } from '@vercel/functions';
import { getServerGeminiConfig, getSql, normalizeMovieSlug } from '../_lib/db.js';
import {
  checkAndIncrementAiQuota,
  jsonResponse,
  optionsResponse,
  readJsonBody,
  requireAuth,
} from '../_lib/auth.js';
import {
  isAudioHallucinationLine,
  transcribeAudioChunkServerSide,
  translateAndPolishWhisperCuesServerSide,
} from '../_lib/gemini.js';
import { transcribeAudioWithGroqWhisper } from '../_lib/groq.js';

export async function OPTIONS() {
  return optionsResponse();
}

export async function POST(request) {
  const startedAt = performance.now();
  try {
    const body = await readJsonBody(request);
    if (!body) return jsonResponse({ error: 'Invalid JSON payload' }, 400);

    const auth = await requireAuth(request, body);
    if (auth.errorResponse) return auth.errorResponse;
    const { user } = auth;

    const audioBase64 = String(body.audioBase64 || '').trim();
    if (!audioBase64 || audioBase64.length < 100) {
      return jsonResponse({ error: 'audioBase64 payload is required' }, 400);
    }
    if (audioBase64.length > 6_500_000) {
      return jsonResponse({ error: 'Audio chunk too large (max ~4.8MB base64)' }, 413);
    }

    let movieContext = body.movieContext || null;
    const needGlossaryFetch = Boolean(movieContext && movieContext.slug && !movieContext.glossary);

    const [aiCfg, quota, glossaryRows] = await Promise.all([
      getServerGeminiConfig(),
      checkAndIncrementAiQuota(user, { audioDelta: 1 }),
      needGlossaryFetch
        ? getSql()`SELECT glossary_json FROM nki_movie_glossaries WHERE movie_slug = ${normalizeMovieSlug(movieContext.slug)} LIMIT 1`.catch(() => [])
        : Promise.resolve([]),
    ]);

    const customGroqKey = typeof body.groqApiKey === 'string' ? body.groqApiKey.trim() : '';
    const effectiveGroqKey = customGroqKey || aiCfg.groqApiKey || '';
    const costMode = String(body.costMode || 'economy').trim().toLowerCase(); // 'economy' | 'free' | 'full'

    if (!aiCfg.apiKey && !effectiveGroqKey) {
      metric('ai.audio_sub', 1, { outcome: 'no_server_key' });
      return jsonResponse({ error: 'Server Gemini/Groq API Key is not configured yet by Admin' }, 503);
    }
    if (!quota.allowed) {
      metric('ai.audio_sub', 1, { outcome: 'quota_exceeded' });
      return jsonResponse(
        { error: `Daily AI audio quota exceeded (${quota.used}/${quota.limit})`, quota },
        429
      );
    }
    if (needGlossaryFetch && glossaryRows?.[0]?.glossary_json) {
      movieContext = { ...movieContext, glossary: glossaryRows[0].glossary_json };
    }

    const preferredModel = String(body.model || aiCfg.defaultModel || 'gemini-flash-lite-latest').trim();
    const targetLang = String(body.targetLang || 'vi').trim();
    const chunkStartOffsetMs = Number(body.chunkStartOffsetMs || 0);
    const chunkDurationMs = Number(body.chunkDurationMs || 36000);
    const segmentTimeline = Array.isArray(body.segmentTimeline) ? body.segmentTimeline.slice(0, 64) : null;
    const mimeType = String(body.mimeType || 'audio/aac');

    // ==================== GÓI 2: GROQ WHISPER LARGE-V3-TURBO + HYBRID ECONOMY POLISH ====================
    // Slash audio token costs by ~98% and spend 0 Gemini tokens on fight/music/BGM scenes!
    if (effectiveGroqKey && costMode !== 'full') {
      try {
        const whisperRes = await transcribeAudioWithGroqWhisper({
          audioBase64,
          mimeType,
          chunkStartOffsetMs,
          chunkDurationMs,
          segmentTimeline,
          groqApiKey: effectiveGroqKey,
          isHallucinationFn: isAudioHallucinationLine,
        });
        if (!whisperRes.rawCues.length) {
          metric('ai.audio_sub', 1, { outcome: 'whisper_empty', model: whisperRes.modelUsed });
          return jsonResponse({
            ok: true,
            cues: [],
            modelUsed: whisperRes.modelUsed,
            quota,
          });
        }

        const { cues, modelUsed } = await translateAndPolishWhisperCuesServerSide({
          rawCues: whisperRes.rawCues,
          detectedLanguage: whisperRes.detectedLanguage,
          targetLang,
          apiKey: aiCfg.apiKey,
          preferredModel,
          costMode,
          movieContext,
        });
        metric('ai.audio_sub', 1, { outcome: 'success_groq', model: modelUsed });
        return jsonResponse({
          ok: true,
          cues,
          modelUsed,
          quota,
        });
      } catch (groqErr) {
        console.warn('[api/ai/audio-sub] Groq Whisper failed, falling back to Gemini Gói 1:', groqErr?.message || groqErr);
        if (!aiCfg.apiKey) {
          throw groqErr;
        }
      }
    }

    // ==================== GÓI 1: GEMINI DYNAMIC ECONOMY FLASH-LITE AUDIO PIPELINE ====================
    if (!aiCfg.apiKey) {
      return jsonResponse({ error: 'Gemini API Key is required when Groq Whisper is unavailable' }, 503);
    }
    const previousLines = Array.isArray(body.previousLines)
      ? body.previousLines.map((l) => String(l || '').trim().slice(0, 110)).filter(Boolean).slice(-4)
      : [];
    const economyMode = costMode !== 'full';
    const { cues, modelUsed } = await transcribeAudioChunkServerSide({
      audioBase64,
      mimeType,
      chunkStartOffsetMs,
      chunkDurationMs,
      segmentTimeline,
      targetLang,
      apiKey: aiCfg.apiKey,
      preferredModel,
      economyMode,
      preferTurboFlash: Boolean(body.preferTurboFlash) || economyMode,
      retrySensitive: Boolean(body.retrySensitive),
      movieContext,
      previousLines,
    });

    metric('ai.audio_sub', 1, { outcome: 'success', model: modelUsed });
    return jsonResponse({
      ok: true,
      cues,
      modelUsed,
      quota,
    });
  } catch (err) {
    console.error('[api/ai/audio-sub] error:', err);
    metric('ai.audio_sub', 1, { outcome: 'error' });
    return jsonResponse({ error: err?.message || 'AI audio subtitle generation failed' }, 502);
  } finally {
    metric('ai.audio_sub.duration_ms', performance.now() - startedAt);
  }
}
