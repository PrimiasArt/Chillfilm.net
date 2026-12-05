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
  polishSubtitleTextsServerSide,
  translateHybridSelectiveServerSide,
  translateTextsServerSide,
} from '../_lib/gemini.js';
import { applyGlossaryTermsToText, translateGoogleFreeServerSide } from '../_lib/groq.js';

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

    const rawTexts = Array.isArray(body.texts)
      ? body.texts
      : Array.isArray(body.cues)
        ? body.cues.map((c) => (typeof c === 'string' ? c : c?.text ?? ''))
        : [];
    if (!rawTexts.length) {
      return jsonResponse({ error: 'texts or cues array is required' }, 400);
    }
    if (rawTexts.length > 120) {
      return jsonResponse({ error: 'Maximum 120 lines per batch' }, 400);
    }

    const targetLang = String(body.targetLang || 'vi').trim();
    const mode = String(body.mode || 'translate').trim().toLowerCase(); // 'translate' | 'hybrid' | 'polish' | 'free'
    const costMode = String(body.costMode || 'economy').trim().toLowerCase(); // 'economy' | 'free' | 'full'
    let movieContext = body.movieContext || null;
    const needGlossaryFetch = Boolean(movieContext && movieContext.slug && !movieContext.glossary);

    const isZeroTokenFree = mode === 'free' || costMode === 'free';
    const [aiCfg, quota, glossaryRows] = await Promise.all([
      getServerGeminiConfig(),
      isZeroTokenFree
        ? Promise.resolve({ allowed: true, used: 0, limit: 0 })
        : checkAndIncrementAiQuota(user, { cuesDelta: mode === 'hybrid' || costMode === 'economy' ? Math.max(1, Math.ceil(rawTexts.length * 0.3)) : rawTexts.length }),
      needGlossaryFetch
        ? getSql()`SELECT glossary_json FROM nki_movie_glossaries WHERE movie_slug = ${normalizeMovieSlug(movieContext.slug)} LIMIT 1`.catch(() => [])
        : Promise.resolve([]),
    ]);

    if (needGlossaryFetch && glossaryRows?.[0]?.glossary_json) {
      movieContext = { ...movieContext, glossary: glossaryRows[0].glossary_json };
    }

    // 0-Token Free Neural + Glossary mode (also automatic graceful fallback if server has no Gemini key!)
    if (isZeroTokenFree || !aiCfg.apiKey) {
      const glossary = movieContext?.glossary || null;
      const freeOut = await translateGoogleFreeServerSide(rawTexts, targetLang, glossary);
      const translated = freeOut.map((t) => applyGlossaryTermsToText(t, glossary));
      metric('ai.translate', 1, { outcome: 'success_free', mode: 'free' });
      return jsonResponse({
        ok: true,
        translated,
        polished: false,
        modelUsed: 'google-free+glossary',
        quota,
      });
    }

    if (!quota.allowed) {
      metric('ai.translate', 1, { outcome: 'quota_exceeded' });
      return jsonResponse(
        { error: `Daily AI translation quota exceeded (${quota.used}/${quota.limit})`, quota },
        429
      );
    }

    const preferredModel = String(body.model || aiCfg.defaultModel || 'gemini-flash-lite-latest').trim();
    const economyMode = costMode !== 'full';

    let result;
    if (mode === 'polish') {
      result = await polishSubtitleTextsServerSide({
        texts: rawTexts,
        targetLang,
        apiKey: aiCfg.apiKey,
        preferredModel,
        economyMode,
        movieContext,
      });
    } else if (mode === 'hybrid' || (mode === 'translate' && costMode === 'economy')) {
      result = await translateHybridSelectiveServerSide({
        texts: rawTexts,
        targetLang,
        apiKey: aiCfg.apiKey,
        preferredModel,
        movieContext,
      });
    } else {
      result = await translateTextsServerSide({
        texts: rawTexts,
        targetLang,
        apiKey: aiCfg.apiKey,
        preferredModel,
        economyMode,
        movieContext,
      });
    }

    metric('ai.translate', 1, { outcome: 'success', mode, model: result.modelUsed });
    return jsonResponse({
      ok: true,
      translated: result.translated,
      polished: mode === 'polish' || Boolean(result.polishedCount),
      polishedCount: result.polishedCount ?? (mode === 'polish' ? rawTexts.length : 0),
      modelUsed: result.modelUsed,
      quota,
    });
  } catch (err) {
    console.error('[api/ai/translate] error:', err);
    metric('ai.translate', 1, { outcome: 'error' });
    return jsonResponse({ error: err?.message || 'AI translation failed' }, 502);
  } finally {
    metric('ai.translate.duration_ms', performance.now() - startedAt);
  }
}
