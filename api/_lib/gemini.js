import { applyGlossaryTermsToText, mapConcatAudioMsToVideoMs, translateGoogleFreeServerSide } from './groq.js';

const LANGUAGE_INSTRUCTIONS = {
  vi: 'natural cinema-quality Vietnamese (Tiếng Việt, Latin script with Vietnamese diacritics — NEVER output Chinese/Hanzi, Japanese, or Korean)',
  en: 'natural cinema-quality English (Latin script only — NEVER output Chinese/Hanzi, Japanese, or Korean)',
  th: 'natural cinema-quality Thai (ภาษาไทยธรรมชาติ — NEVER output Chinese/Hanzi)',
  zh: 'natural cinema-quality Simplified Chinese (简体中文)',
  'zh-tw': 'natural cinema-quality Traditional Chinese (繁體中文)',
  ko: 'natural cinema-quality Korean (한국어)',
  ja: 'natural cinema-quality Japanese (日本語)',
  fr: 'natural cinema-quality French (Français)',
  es: 'natural cinema-quality Spanish (Español)',
  de: 'natural cinema-quality German (Deutsch)',
  id: 'natural cinema-quality Indonesian (Bahasa Indonesia)',
  ru: 'natural cinema-quality Russian (Русский)',
  pt: 'natural cinema-quality Portuguese (Português)',
  it: 'natural cinema-quality Italian (Italiano)',
  ar: 'natural cinema-quality Modern Standard Arabic (العربية)',
  hi: 'natural cinema-quality Hindi (हिन्दी)',
  ms: 'natural cinema-quality Malay (Bahasa Melayu)',
  lo: 'natural cinema-quality Lao (ພາສາລາວ)',
  km: 'natural cinema-quality Khmer (ភាសាខ្មែរ)',
};

const LANGUAGE_DISPLAY_NAMES = {
  vi: 'Vietnamese (Tiếng Việt)',
  en: 'English',
  th: 'Thai (ภาษาไทย)',
  zh: 'Simplified Chinese (简体中文)',
  'zh-tw': 'Traditional Chinese (繁體中文)',
  ko: 'Korean (한국어)',
  ja: 'Japanese (日本語)',
  fr: 'French',
  es: 'Spanish',
  de: 'German',
  id: 'Indonesian',
  ru: 'Russian',
  pt: 'Portuguese',
  it: 'Italian',
  ar: 'Arabic',
  hi: 'Hindi',
  ms: 'Malay',
  lo: 'Lao',
  km: 'Khmer',
};

export function resolveLangInstruction(targetLang) {
  const clean = String(targetLang || 'vi').trim();
  const key = clean.toLowerCase();
  return LANGUAGE_INSTRUCTIONS[key] || `natural cinema-quality movie subtitles in ${clean}`;
}

export function resolveLangDisplayName(targetLang) {
  const clean = String(targetLang || 'vi').trim();
  const key = clean.toLowerCase();
  return LANGUAGE_DISPLAY_NAMES[key] || clean;
}

const RE_HAN = /[\u4e00-\u9fff\u3400-\u4dbf]/g;
const RE_KANA = /[\u3040-\u30ff]/g;
const RE_HANGUL = /[\uac00-\ud7af]/g;
const RE_ALL_LETTERS = /[\p{L}]/gu;

function countForbiddenScriptChars(text, langKey) {
  const s = String(text || '');
  if (!s) return { forbidden: 0, letters: 0 };
  const letters = (s.match(RE_ALL_LETTERS) || []).length;
  if (!letters) return { forbidden: 0, letters: 0 };

  const han = (s.match(RE_HAN) || []).length;
  const kana = (s.match(RE_KANA) || []).length;
  const hangul = (s.match(RE_HANGUL) || []).length;

  if (langKey === 'zh' || langKey === 'zh-tw' || langKey === 'zh-cn') {
    return { forbidden: kana + hangul, letters };
  }
  if (langKey === 'ja') {
    return { forbidden: hangul, letters };
  }
  if (langKey === 'ko') {
    // Allow occasional Hanja, reject pure Chinese text lacking Hangul
    return { forbidden: hangul === 0 ? han + kana : kana, letters };
  }
  // All non-CJK languages (vi, en, th, fr, es, de, id, ru, pt, it, ar, hi, ms, lo, km, ...)
  return { forbidden: han + kana + hangul, letters };
}

export function isSingleLineWrongScript(text, targetLang = 'vi') {
  const key = String(targetLang || 'vi').trim().toLowerCase();
  const { forbidden, letters } = countForbiddenScriptChars(text, key);
  return forbidden >= 2 && letters > 0 && forbidden / letters >= 0.3;
}

/**
 * Returns true if a batch/bundle of subtitles is predominantly in a forbidden foreign script
 * for `targetLang` (e.g. Chinese Hanzi characters inside a Vietnamese `vi` subtitle track).
 */
export function hasWrongScriptForTarget(cuesOrTexts, targetLang = 'vi') {
  if (!Array.isArray(cuesOrTexts) || !cuesOrTexts.length) return false;
  const key = String(targetLang || 'vi').trim().toLowerCase();
  let nonEmpty = 0;
  let badCues = 0;
  let totalForbidden = 0;
  let totalLetters = 0;

  for (const item of cuesOrTexts) {
    const txt = typeof item === 'string' ? item : String(item?.text ?? item?.t ?? '');
    const { forbidden, letters } = countForbiddenScriptChars(txt, key);
    if (letters === 0) continue;
    nonEmpty += 1;
    totalForbidden += forbidden;
    totalLetters += letters;
    if (forbidden >= 2 && forbidden / letters >= 0.3) {
      badCues += 1;
    }
  }
  if (!nonEmpty || !totalLetters) return false;
  if (nonEmpty <= 5) {
    return badCues >= 1 && totalForbidden >= 4 && totalForbidden / totalLetters >= 0.22;
  }
  return badCues / nonEmpty >= 0.18 || totalForbidden / totalLetters >= 0.2;
}

/* ==================== DYNAMIC LIVE GEMINI MODEL DISCOVERY & TIER RESOLVER ==================== */
// Rolling evergreen aliases ONLY as ultimate fallback when Google /v1beta/models is unreachable.
// Never hardcode versioned model IDs (e.g. 2.0 / 2.5) that Google may deprecate or retire.
const EVERGREEN_LITE_ALIAS = 'gemini-flash-lite-latest';
const EVERGREEN_FAST_ALIAS = 'gemini-flash-latest';

const LIVE_MODELS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const DEAD_MODEL_TTL_MS = 30 * 60 * 1000; // 30 minutes
const _liveModelsCache = new Map(); // cacheKey -> { models, expiresAt }
const _liveModelsInFlight = new Map(); // cacheKey -> Promise<models[]>
const _deadModelsMap = new Map(); // modelId -> expiresAt

function modelCacheKey(apiKey) {
  const s = String(apiKey || '').trim();
  if (!s) return 'anon';
  return `${s.slice(0, 6)}_${s.length}_${s.slice(-4)}`;
}

export function isExcludedSpecializedModel(id) {
  const low = String(id || '').trim().replace(/^models\//, '').toLowerCase();
  if (!low) return true;
  return (
    low.includes('embedding') ||
    low.includes('imagen') ||
    low.includes('veo') ||
    low.includes('aqa') ||
    low.includes('tts') ||
    low.includes('image') ||
    low.includes('live') ||
    low.includes('robotics') ||
    low.includes('computer-use') ||
    low.includes('deep-research') ||
    low.includes('learnlm') ||
    low.includes('medlm')
  );
}

/**
 * Dynamically classifies any present or future Gemini model ID by cost/capability tier:
 * - 'lite': ultra-low-cost high-volume models (*-flash-lite*, *-lite*)
 * - 'heavy': expensive reasoning/flagship models (*-pro*, *ultra*, *carbon*, *neon*, *argon*)
 * - 'fast': general fast multimodal models (*-flash*, *hydrogen*)
 * - 'other': other text models (e.g. gemma)
 */
export function classifyGeminiModelTier(modelId) {
  const low = String(modelId || '').trim().replace(/^models\//, '').toLowerCase();
  if (!low.startsWith('gemini')) return 'other';
  if (/flash-lite|-lite\b/.test(low)) return 'lite';
  if (/\bpro\b|ultra|carbon|neon|argon|thinking/.test(low)) return 'heavy';
  if (/\bflash\b|hydrogen/.test(low)) return 'fast';
  return 'other';
}

export function scoreGeminiModelFreshness(modelId) {
  const low = String(modelId || '').trim().replace(/^models\//, '').toLowerCase();
  const isGemini = low.startsWith('gemini') ? 1000 : 0;
  if (low.endsWith('-latest')) {
    return isGemini + 345;
  }
  const verMatch = low.match(/gemini-(\d+)(?:\.(\d+))?/);
  const major = verMatch ? Number(verMatch[1]) : 0;
  const minor = verMatch && verMatch[2] ? Number(verMatch[2]) : 0;
  const stabilityBonus = /exp|-\d{3}$/.test(low) ? -4 : low.includes('preview') ? 1 : 6;
  return isGemini + major * 100 + minor * 10 + stabilityBonus;
}

export function evictDeadGeminiModel(apiKey, modelId) {
  const clean = String(modelId || '').trim().replace(/^models\//, '');
  if (!clean) return;
  _deadModelsMap.set(clean.toLowerCase(), Date.now() + DEAD_MODEL_TTL_MS);
  const cKey = modelCacheKey(apiKey);
  const cached = _liveModelsCache.get(cKey);
  if (cached && Array.isArray(cached.models)) {
    cached.models = cached.models.filter((m) => m.id.toLowerCase() !== clean.toLowerCase());
  }
}

function isModelMarkedDead(modelId) {
  const clean = String(modelId || '').trim().replace(/^models\//, '').toLowerCase();
  const exp = _deadModelsMap.get(clean);
  if (!exp) return false;
  if (exp <= Date.now()) {
    _deadModelsMap.delete(clean);
    return false;
  }
  return true;
}

export async function getLiveGeminiModelsCached(apiKey, { timeoutMs = 3500 } = {}) {
  const cKey = modelCacheKey(apiKey);
  const now = Date.now();
  const hit = _liveModelsCache.get(cKey);
  if (hit && hit.expiresAt > now && hit.models.length) {
    return hit.models.filter((m) => !isModelMarkedDead(m.id));
  }
  if (_liveModelsInFlight.has(cKey)) {
    return _liveModelsInFlight.get(cKey);
  }
  const p = (async () => {
    try {
      const models = await Promise.race([
        fetchLiveGeminiModels(apiKey),
        new Promise((_, reject) => setTimeout(() => reject(new Error('model list timeout')), timeoutMs)),
      ]);
      if (Array.isArray(models) && models.length) {
        _liveModelsCache.set(cKey, { models, expiresAt: Date.now() + LIVE_MODELS_CACHE_TTL_MS });
        return models.filter((m) => !isModelMarkedDead(m.id));
      }
    } catch {
      // Fall back to stale cache if present, else empty (caller uses evergreen aliases)
      if (hit?.models?.length) return hit.models.filter((m) => !isModelMarkedDead(m.id));
    } finally {
      _liveModelsInFlight.delete(cKey);
    }
    return [];
  })();
  _liveModelsInFlight.set(cKey, p);
  return p;
}

/**
 * Resolves an ordered fallback chain of LIVE Gemini models dynamically from `/v1beta/models`:
 * - When `economyMode: true` (default for bulk subtitles & audio): prioritizes newest live `lite`
 *   models first, then `fast` models, strictly blocking `heavy` (`pro`/`carbon`/`neon`/`ultra`) models.
 * - Never relies on hardcoded version numbers; falls back only to evergreen `-latest` aliases if offline.
 */
export async function resolveDynamicModelChain({
  apiKey,
  preferredModel = '',
  economyMode = false,
  preferTurboFlash = false,
}) {
  const liveModels = apiKey ? await getLiveGeminiModelsCached(apiKey) : [];
  const geminiOnly = liveModels.filter(
    (m) => m.id.toLowerCase().startsWith('gemini') && !isExcludedSpecializedModel(m.id) && !isModelMarkedDead(m.id)
  );

  const byFreshness = (a, b) => scoreGeminiModelFreshness(b.id) - scoreGeminiModelFreshness(a.id);
  const liteIds = geminiOnly.filter((m) => classifyGeminiModelTier(m.id) === 'lite').sort(byFreshness).map((m) => m.id);
  const fastIds = geminiOnly.filter((m) => classifyGeminiModelTier(m.id) === 'fast').sort(byFreshness).map((m) => m.id);
  const liveIdSet = new Set(geminiOnly.map((m) => m.id.toLowerCase()));

  const cleanPref = String(preferredModel || '').trim().replace(/^models\//, '');
  const prefLow = cleanPref.toLowerCase();
  const prefIsLiveOrAlias =
    Boolean(cleanPref) &&
    !isModelMarkedDead(cleanPref) &&
    (liveIdSet.has(prefLow) || prefLow.endsWith('-latest') || geminiOnly.length === 0);
  const prefTier = classifyGeminiModelTier(cleanPref);

  const ordered = [];
  if (economyMode) {
    if (prefIsLiveOrAlias && prefTier === 'lite') ordered.push(cleanPref);
    ordered.push(...liteIds);
    if (prefIsLiveOrAlias && prefTier === 'fast') ordered.push(cleanPref);
    ordered.push(...fastIds);
    ordered.push(EVERGREEN_LITE_ALIAS, EVERGREEN_FAST_ALIAS);
  } else if (preferTurboFlash) {
    if (prefIsLiveOrAlias && (prefTier === 'fast' || prefTier === 'lite')) ordered.push(cleanPref);
    ordered.push(...fastIds, ...liteIds);
    if (prefIsLiveOrAlias && prefTier === 'heavy') ordered.push(cleanPref);
    ordered.push(EVERGREEN_FAST_ALIAS, EVERGREEN_LITE_ALIAS);
  } else {
    if (prefIsLiveOrAlias) ordered.push(cleanPref);
    ordered.push(...fastIds, ...liteIds, EVERGREEN_FAST_ALIAS, EVERGREEN_LITE_ALIAS);
  }

  const deduped = [];
  const seen = new Set();
  for (const id of ordered) {
    if (!id || isModelMarkedDead(id)) continue;
    const k = id.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(id);
    if (deduped.length >= 4) break;
  }
  return deduped.length ? deduped : [EVERGREEN_LITE_ALIAS, EVERGREEN_FAST_ALIAS];
}

function modelSupportsLegacyTemperature(cleanModelId) {
  // Gemini 3.5+, 3.6+, 3.8+, 4.x+, and rolling -latest aliases deprecate `temperature`.
  if (!cleanModelId || cleanModelId.endsWith('-latest')) return false;
  const m = cleanModelId.match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] ? Number(m[2]) : 0;
  if (major >= 4) return false;
  if (major === 3 && minor >= 5) return false;
  return true;
}

export function buildLowLatencyGenConfig(
  modelId,
  includeThinkingConfig = true,
  maxOutputTokens = 0,
  { jsonOutput = true, includeTemperature = true } = {}
) {
  const clean = String(modelId || '').trim().replace(/^models\//, '').toLowerCase();
  const cfg = {};
  if (includeTemperature && modelSupportsLegacyTemperature(clean)) {
    cfg.temperature = 0.15;
  }
  if (jsonOutput) {
    cfg.responseMimeType = 'application/json';
  }
  if (maxOutputTokens > 0) {
    cfg.maxOutputTokens = maxOutputTokens;
  }
  if (!includeThinkingConfig) return cfg;

  const tier = classifyGeminiModelTier(clean);
  const verMatch = clean.match(/^gemini-(\d+)/);
  const major = verMatch ? Number(verMatch[1]) : 0;

  if (major >= 3) {
    cfg.thinkingConfig = { thinkingLevel: tier === 'heavy' ? 'LOW' : 'MINIMAL' };
  } else if (clean.startsWith('gemini-2.5')) {
    cfg.thinkingConfig = { thinkingBudget: tier === 'heavy' ? 128 : 0 };
  }
  return cfg;
}

async function callGeminiWithFallback({
  apiKey,
  contents,
  systemInstruction = '',
  preferredModel,
  economyMode = false,
  preferTurboFlash = false,
  jsonOutput = true,
  perAttemptTimeoutMs = 18000,
  maxOutputTokens = 0,
}) {
  const chain = await resolveDynamicModelChain({
    apiKey,
    preferredModel,
    economyMode,
    preferTurboFlash,
  });
  let lastError = 'Gemini request failed';

  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    let allowThinking = true;
    let allowTemp = true;

    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), perAttemptTimeoutMs);
      let res;
      let bodyText = '';
      try {
        const reqBody = {
          contents,
          generationConfig: buildLowLatencyGenConfig(model, allowThinking, maxOutputTokens, {
            jsonOutput,
            includeTemperature: allowTemp,
          }),
        };
        if (systemInstruction) {
          reqBody.systemInstruction = { parts: [{ text: systemInstruction }] };
        }
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ctrl.signal,
          body: JSON.stringify(reqBody),
        });
        bodyText = await res.text();
      } catch (fetchErr) {
        clearTimeout(timer);
        const isTimeout = fetchErr?.name === 'AbortError';
        lastError = isTimeout
          ? `Gemini (${model}) timed out after ${Math.round(perAttemptTimeoutMs / 1000)}s`
          : `Gemini (${model}) network error: ${String(fetchErr?.message || fetchErr).slice(0, 120)}`;
        if (i === chain.length - 1) throw new Error(lastError);
        break; // move immediately to next live fallback model
      }
      clearTimeout(timer);

      if (!res.ok) {
        let errDetail = '';
        try {
          errDetail = JSON.parse(bodyText)?.error?.message || '';
        } catch {
          errDetail = bodyText.slice(0, 140);
        }
        const errLow = errDetail.toLowerCase();
        lastError = `Gemini (${model}) HTTP ${res.status}: ${errDetail.slice(0, 140)}`;

        if (res.status === 404 || errLow.includes('not found') || errLow.includes('deprecated') || errLow.includes('no longer available')) {
          evictDeadGeminiModel(apiKey, model);
          if (i === chain.length - 1) throw new Error(lastError);
          break;
        }
        if (attempt === 0 && res.status === 400 && (errLow.includes('thinking') || errLow.includes('temperature'))) {
          if (errLow.includes('thinking')) allowThinking = false;
          if (errLow.includes('temperature')) allowTemp = false;
          continue; // retry same model without unsupported config field
        }
        const retryableOnNextModel =
          [408, 429, 500, 502, 503, 504].includes(res.status) ||
          (res.status === 400 && (errLow.includes('model') || errLow.includes('modality') || errLow.includes('audio') || errLow.includes('mime') || errLow.includes('supported')));
        if (!retryableOnNextModel || i === chain.length - 1) {
          throw new Error(lastError);
        }
        break; // move to next model in chain
      }

      const json = JSON.parse(bodyText);
      const parts = json?.candidates?.[0]?.content?.parts || [];
      let rawText = '';
      for (const p of parts) {
        if (!p.thought && p.text) rawText = String(p.text).trim();
      }
      return { rawText, modelUsed: model };
    }
  }
  throw new Error(lastError);
}

function buildMovieContextLine(movieContext) {
  if (!movieContext || typeof movieContext !== 'object') return '';
  const title = String(movieContext.title || '').trim().slice(0, 100);
  const genres = Array.isArray(movieContext.genres)
    ? movieContext.genres.map((g) => String(g || '').trim()).filter(Boolean).slice(0, 4).join(', ')
    : String(movieContext.genres || '').trim().slice(0, 80);
  const lines = [];
  if (title || genres) {
    const parts = [];
    if (title) parts.push(`"${title}"`);
    if (genres) parts.push(`[${genres}]`);
    lines.push(`Movie context: ${parts.join(' ')} — match tone, era, pronouns, and honorifics naturally to the genre.`);
  }
  const gl = movieContext.glossary;
  if (gl && typeof gl === 'object') {
    const terms = Array.isArray(gl.terms)
      ? gl.terms
          .filter((t) => t && t.src && t.dst)
          .slice(0, 22)
          .map((t) => `${String(t.src).trim()}=${String(t.dst).trim()}`)
          .join('; ')
      : '';
    const tone = String(gl.tone || '').trim().slice(0, 180);
    if (terms) lines.push(`Strict character/term glossary (ALWAYS keep consistent): ${terms}`);
    if (tone) lines.push(`Pronoun & style rule: ${tone}`);
  }
  return lines.join('\n');
}

/**
 * Parses compact pipe-delimited indexed subtitle lines (`0|Translated text`) OR legacy JSON array (`[{"i":0,"t":"..."}]`).
 * Compact format cuts output tokens by ~38% and avoids JSON quote-escaping failures.
 */
export function parseCompactIndexedLines(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```(?:json|text)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  const map = new Map();
  if (!cleaned) return map;

  // Try JSON array if model returned JSON
  if (cleaned.startsWith('[')) {
    const s = cleaned.indexOf('[');
    const e = cleaned.lastIndexOf(']');
    if (s >= 0 && e > s) {
      try {
        const arr = JSON.parse(cleaned.slice(s, e + 1));
        if (Array.isArray(arr)) {
          arr.forEach((o, idx) => {
            const key = typeof o?.i === 'number' ? o.i : idx;
            if (typeof o?.t === 'string' && o.t.trim()) {
              map.set(key, o.t.trim());
            }
          });
          if (map.size > 0) return map;
        }
      } catch {
        // Fall through to line parser
      }
    }
  }

  const lines = cleaned.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^\[?(\d+)\]?\s*\|\s*(.+)$/);
    if (m) {
      const idx = Number(m[1]);
      const txt = m[2].trim();
      if (Number.isInteger(idx) && txt) {
        map.set(idx, txt);
      }
    }
  }
  return map;
}

/**
 * Translates an array of dialogue texts (`string[]`) via server-side Gemini API using compact `i|text` format.
 * Uses 0-token Google Neural + Glossary repair if any line echoes CJK/wrong script (zero double-billing!).
 */
export async function translateTextsServerSide({
  texts,
  targetLang,
  apiKey,
  preferredModel,
  economyMode = true,
  movieContext = null,
}) {
  const langInstruction = resolveLangInstruction(targetLang);
  const langName = resolveLangDisplayName(targetLang);
  const ctxLine = buildMovieContextLine(movieContext);
  const compactInput = texts
    .map((t, idx) => `${idx}|${String(t || '').replace(/\r?\n/g, ' ').replace(/\|/g, ' ').trim()}`)
    .join('\n');

  const systemInstruction = `You are a professional cinema subtitle translator. EVERY output subtitle line MUST be written strictly in ${langName}. Never leave source-language text untranslated and never output Chinese/Japanese/Korean characters unless ${langName} itself uses them.`;

  const prompt = [
    `Translate EVERY movie dialogue line below into ${langInstruction}.`,
    `STRICT RULE: Output text MUST be 100% in ${langName}. Keep exact 1-to-1 line indices.`,
    ...(ctxLine ? [ctxLine] : []),
    'Output ONLY plain lines in exact format: index|translated subtitle (no markdown, no JSON, no extra commentary).',
    'Input:',
    compactInput,
  ].join('\n');

  const { rawText, modelUsed } = await callGeminiWithFallback({
    apiKey,
    systemInstruction,
    preferredModel,
    economyMode,
    preferTurboFlash: !economyMode,
    jsonOutput: false,
    perAttemptTimeoutMs: 18000,
    maxOutputTokens: 4096,
    contents: [{ parts: [{ text: prompt }] }],
  });

  const map = parseCompactIndexedLines(rawText);
  if (map.size === 0) {
    throw new Error('Gemini returned unparseable subtitle translation output');
  }
  const translated = texts.map((orig, idx) => map.get(idx) || String(orig || ''));

  // Zero-token wrong-script safety net via free Google Neural + Glossary (never double-bills Gemini!)
  const badIndices = [];
  for (let idx = 0; idx < translated.length; idx++) {
    if (isSingleLineWrongScript(translated[idx], targetLang)) {
      badIndices.push(idx);
    }
  }
  if (badIndices.length > 0) {
    try {
      const fixedList = await translateGoogleFreeServerSide(
        badIndices.map((idx) => texts[idx] || translated[idx]),
        targetLang,
        movieContext?.glossary || null
      );
      for (let k = 0; k < badIndices.length; k++) {
        const fixed = fixedList[k];
        if (fixed && !isSingleLineWrongScript(fixed, targetLang)) {
          translated[badIndices[k]] = fixed;
        }
      }
    } catch {
      // Keep existing line if free fallback fails
    }
  }

  return { translated, modelUsed };
}

/**
 * Heuristic selector for Hybrid Token-Saver Mode (Gói 1 + Gói 2):
 * Identifies only the ~20-35% of Google-Free-translated lines that genuinely benefit from AI polishing
 * (ambiguous machine pronouns like tôi/bạn/anh ấy/cô ấy, multi-clause idioms, or leftover foreign script),
 * skipping short exclamations, names, and clean simple sentences to cut ~75-85% text tokens!
 */
const RE_VI_MACHINE_PRONOUNS = /\b(tôi|bạn|chúng tôi|các bạn|anh ấy|cô ấy|ông ấy|bà ấy|họ|của bạn|cho bạn|với bạn|của tôi)\b/i;

export function needsSelectivePolish(line, targetLang = 'vi', hasGenreOrGlossary = false) {
  const s = String(line || '').trim();
  if (!s) return false;
  if (isSingleLineWrongScript(s, targetLang)) return true;

  const words = s.split(/\s+/).filter(Boolean);
  // Short exclamations / names / shouts ("Chạy mau!", "Đường Tam!", "Không thể nào!") need 0 AI tokens
  if (words.length <= 2 && s.length <= 14) return false;

  const langKey = String(targetLang || 'vi').trim().toLowerCase();
  if (langKey === 'vi') {
    if (RE_VI_MACHINE_PRONOUNS.test(s)) return true;
    if (hasGenreOrGlossary && words.length >= 9) return true;
    return s.length >= 46;
  }
  if (langKey === 'zh' || langKey === 'zh-tw' || langKey === 'ja' || langKey === 'ko' || langKey === 'th') {
    return s.length >= 24;
  }
  return words.length >= 10 || s.length >= 52;
}

/**
 * Gói 1 Hybrid Free-First + Selective Economy Polish:
 * 1. Translates 100% of lines via 0-token Google Neural + Movie Glossary locking.
 * 2. Sends ONLY the ~20-35% complex/pronoun-sensitive lines in compact `i|text` format
 *    to the dynamically discovered `Flash-Lite` model (`economyMode: true`).
 * 3. Gracefully returns the 100% Google Free + Glossary translation if Gemini quota is exhausted.
 */
export async function translateHybridSelectiveServerSide({
  texts,
  targetLang,
  apiKey,
  preferredModel,
  movieContext = null,
}) {
  const glossary = movieContext?.glossary || null;
  const rough = await translateGoogleFreeServerSide(texts, targetLang, glossary);
  const postGlossary = rough.map((line) => applyGlossaryTermsToText(line, glossary));

  if (!apiKey) {
    return { translated: postGlossary, polishedCount: 0, modelUsed: 'google-free+glossary' };
  }

  const hasGenreOrGlossary = Boolean(
    glossary?.tone ||
      (Array.isArray(glossary?.terms) && glossary.terms.length) ||
      (Array.isArray(movieContext?.genres) && movieContext.genres.length) ||
      movieContext?.genres
  );

  const selectedIndices = [];
  for (let i = 0; i < postGlossary.length; i++) {
    if (needsSelectivePolish(postGlossary[i], targetLang, hasGenreOrGlossary)) {
      selectedIndices.push(i);
    }
  }

  if (!selectedIndices.length) {
    return { translated: postGlossary, polishedCount: 0, modelUsed: 'google-free+glossary' };
  }

  try {
    const subsetTexts = selectedIndices.map((idx) => postGlossary[idx]);
    const { translated: polishedSubset, modelUsed } = await polishSubtitleTextsServerSide({
      texts: subsetTexts,
      targetLang,
      apiKey,
      preferredModel,
      economyMode: true,
      movieContext,
    });
    const merged = [...postGlossary];
    for (let k = 0; k < selectedIndices.length; k++) {
      const origIdx = selectedIndices[k];
      const candidate = String(polishedSubset[k] || '').trim();
      if (candidate && !isSingleLineWrongScript(candidate, targetLang)) {
        merged[origIdx] = candidate;
      }
    }
    return {
      translated: merged,
      polishedCount: selectedIndices.length,
      modelUsed: `hybrid:${modelUsed}`,
    };
  } catch (err) {
    console.warn('[gemini hybrid] selective polish skipped, keeping Google Free + Glossary:', err?.message || err);
    return { translated: postGlossary, polishedCount: 0, modelUsed: 'google-free+glossary' };
  }
}

/**
 * Batch-translates up to 20 catalog items (foreign MacCMS / global titles + short synopses)
 * into verified Original Title ("orig") + all 5 UI languages ("en", "vi", "th", "zh", "ko")
 * + concise English ("de") and Vietnamese ("dv") synopses in a single Gemini call.
 */
export async function translateCatalogItemsBilingual({ items, apiKey, preferredModel }) {
  if (!Array.isArray(items) || !items.length || !apiKey) return [];
  const payload = items.map((it, idx) => ({
    i: idx,
    t: String(it.name || '').trim().slice(0, 110),
    o: String(it.origin_name || '').trim().slice(0, 90),
    a: Array.isArray(it.countries_json)
      ? it.countries_json.slice(0, 2).join('/')
      : String(it.countries || '').slice(0, 40),
    c: String(it.content || '').trim().slice(0, 180),
  }));

  const prompt = [
    'Cinema metadata translator: for each movie/series below, provide:',
    '- "orig": the authentic original release title in its home country or international release title (NEVER Chinese pinyin like "qingyuniandierji"; use English for US/UK/Western films, native or official international title for KR/JP/TH/CN/VN).',
    '- "en": official/natural English title',
    '- "vi": natural cinema Vietnamese title (Tiếng Việt)',
    '- "th": natural cinema Thai title (ภาษาไทย)',
    '- "zh": natural Simplified Chinese title (简体中文)',
    '- "ko": natural Korean title (한국어)',
    '- "de": concise 1-sentence English synopsis',
    '- "dv": concise 1-sentence Vietnamese synopsis',
    'Return ONLY JSON array: [{"i":0,"orig":"...","en":"...","vi":"...","th":"...","zh":"...","ko":"...","de":"...","dv":"..."}]',
    'Input:',
    JSON.stringify(payload),
  ].join('\n');

  const { rawText } = await callGeminiWithFallback({
    apiKey,
    preferredModel: preferredModel || EVERGREEN_LITE_ALIAS,
    economyMode: true,
    maxOutputTokens: 4096,
    contents: [{ parts: [{ text: prompt }] }],
  });

  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  const s = cleaned.indexOf('[');
  const e = cleaned.lastIndexOf(']');
  if (s < 0 || e <= s) return [];
  const arr = JSON.parse(cleaned.slice(s, e + 1));
  const map = new Map();
  arr.forEach((o, idx) => {
    if (!o) return;
    const key = typeof o.i === 'number' ? o.i : idx;
    map.set(key, {
      nameOrig: String(o.orig || '').trim().slice(0, 180),
      nameEn: String(o.en || '').trim().slice(0, 180),
      nameVi: String(o.vi || '').trim().slice(0, 180),
      nameTh: String(o.th || '').trim().slice(0, 180),
      nameZh: String(o.zh || '').trim().slice(0, 180),
      nameKo: String(o.ko || '').trim().slice(0, 180),
      contentEn: String(o.de || '').trim().slice(0, 280),
      contentVi: String(o.dv || '').trim().slice(0, 280),
    });
  });
  return items.map((it, idx) => ({
    itemKey: it.item_key,
    ...(map.get(idx) || {
      nameOrig: '',
      nameEn: '',
      nameVi: '',
      nameTh: '',
      nameZh: '',
      nameKo: '',
      contentEn: '',
      contentVi: '',
    }),
  }));
}

function parseFlexibleSeconds(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const s = String(val ?? '').trim();
  if (!s) return null;
  if (s.includes(':')) {
    const parts = s.split(':').map(Number);
    if (parts.some((n) => !Number.isFinite(n))) return null;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
  }
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

export function extractCueObjectsRobust(cleaned) {
  const text = String(cleaned || '').trim();
  if (!text || /^none$/i.test(text) || text === '[]') return [];

  const s = text.indexOf('[');
  const e = text.lastIndexOf(']');
  let arr = [];
  if (s >= 0 && e > s && text.slice(s, s + 20).includes('{')) {
    try {
      const parsed = JSON.parse(text.slice(s, e + 1));
      if (Array.isArray(parsed)) arr = parsed;
    } catch {
      arr = [];
    }
  }
  if (!arr.length && s >= 0 && text.slice(s, s + 20).includes('{')) {
    const slice = text.slice(s);
    const objRegex = /\{[^{}]*"(?:t|text)"\s*:\s*"(?:\\.|[^"\\])*"[^{}]*\}/g;
    const matches = slice.match(objRegex) || [];
    for (const m of matches) {
      try {
        arr.push(JSON.parse(m));
      } catch {
        // Ignore single broken object
      }
    }
  }
  if (arr.length) return arr;

  // Compact pipe-delimited audio cue parser: `startSec|endSec|subtitle text`
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^none$/i.test(line)) continue;
    const firstPipe = line.indexOf('|');
    if (firstPipe <= 0) continue;
    const secondPipe = line.indexOf('|', firstPipe + 1);
    if (secondPipe <= firstPipe) continue;
    const sVal = line.slice(0, firstPipe).trim();
    const eVal = line.slice(firstPipe + 1, secondPipe).trim();
    const cueText = line.slice(secondPipe + 1).trim();
    if (!cueText) continue;
    const sNum = parseFlexibleSeconds(sVal);
    const eNum = parseFlexibleSeconds(eVal);
    if (sNum !== null) {
      arr.push({ s: sNum, e: eNum ?? sNum + 2.4, t: cueText });
    }
  }
  return arr;
}

const RE_AUDIO_HALLUCINATION = /(?:cảm ơn (?:các )?bạn đã (?:xem|theo dõi|lắng nghe)|hãy (?:like|đăng ký|subscribe) kênh|đăng ký kênh để không bỏ lỡ|nhấn chuông thông báo|subtitles?\s+by|translated\s+by|amara\.org|thank(?:s| you)\s+for\s+watching|please\s+subscribe|subscribe\s+to\s+(?:our|my|the)\s+channel|mbc\s*뉴스|ご視聴ありがとう|チャンネル登録|请不吝点赞|请订阅|字幕由|感謝觀看|谢谢观看|감사합니다\s*구독)/i;
const RE_ONLY_BRACKET_NOISE = /^[\s♪♫♬♩🎵🎶*~_\-=.,?!:;()[\]{}<>]+$|^(?:\[|\()(?:music|nhạc|âm nhạc|nhạc nền|tiếng nhạc|silence|im lặng|applause|vỗ tay|laughter|tiếng cười|sfx|sound|inaudible|không nghe rõ)(?:\]|\))$/i;

export function isAudioHallucinationLine(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (RE_ONLY_BRACKET_NOISE.test(s)) return true;
  if (RE_AUDIO_HALLUCINATION.test(s)) return true;
  // Detect runaway stutter loops like "ha ha ha ha ha ha" or "ờ ờ ờ ờ ờ"
  const words = s.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 6) {
    let run = 1;
    for (let i = 1; i < words.length; i++) {
      if (words[i] === words[i - 1]) {
        run += 1;
        if (run >= 5) return true;
      } else {
        run = 1;
      }
    }
  }
  return false;
}

function splitLongCueText(text) {
  const s = String(text || '').trim();
  if (s.length <= 80) return [s];
  const minPos = Math.floor(s.length * 0.34);
  const maxPos = Math.floor(s.length * 0.68);
  const mid = Math.floor(s.length / 2);

  // Prefer splitting after sentence/clause punctuation near the midpoint
  let best = -1;
  let bestDist = Infinity;
  for (let i = minPos; i <= maxPos; i++) {
    const ch = s[i];
    if (ch === '.' || ch === '?' || ch === '!' || ch === '…' || ch === ';' || ch === ',') {
      if (i + 1 < s.length && s[i + 1] === ' ') {
        const weight = (ch === ',' || ch === ';') ? 6 : 0;
        const dist = Math.abs(i - mid) + weight;
        if (dist < bestDist) {
          bestDist = dist;
          best = i + 1;
        }
      }
    }
  }
  if (best < 0) {
    for (let i = minPos; i <= maxPos; i++) {
      if (s[i] === ' ') {
        const dist = Math.abs(i - mid);
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
    }
  }
  if (best < 0) return [s];
  const left = s.slice(0, best).trim();
  const right = s.slice(best).trim();
  if (left.length < 10 || right.length < 10) return [s];
  return [left, right];
}

export function sanitizeAndPolishAudioCues(rawCues) {
  if (!Array.isArray(rawCues) || !rawCues.length) return [];
  // 1. Filter hallucinations & runaway chunk-level repetition loops (>= 3 identical lines in one chunk)
  const normCounts = new Map();
  const filtered = [];
  for (const c of rawCues) {
    if (!c || !c.text) continue;
    const text = String(c.text).replace(/\s+/g, ' ').trim();
    if (isAudioHallucinationLine(text)) continue;
    const key = text.toLowerCase();
    const count = (normCounts.get(key) || 0) + 1;
    normCounts.set(key, count);
    filtered.push({ ...c, text, _normKey: key });
  }
  const noLoops = [];
  const keptLoopKey = new Set();
  for (const c of filtered) {
    const freq = normCounts.get(c._normKey) || 0;
    if (freq >= 3) {
      if (keptLoopKey.has(c._normKey)) continue;
      keptLoopKey.add(c._normKey);
    }
    noLoops.push({ id: c.id, startMs: c.startMs, endMs: c.endMs, text: c.text });
  }
  noLoops.sort((a, b) => a.startMs - b.startMs);

  // 2. Auto-split overly long single cues (> 80 chars, >= 2.6s) into 2 natural reading beats
  const splitOut = [];
  for (const c of noLoops) {
    const dur = Math.max(500, c.endMs - c.startMs);
    if (c.text.length > 80 && dur >= 2600) {
      const parts = splitLongCueText(c.text);
      if (parts.length === 2) {
        const ratio = parts[0].length / Math.max(1, parts[0].length + parts[1].length);
        const splitMs = c.startMs + Math.max(1100, Math.min(dur - 1100, Math.round(dur * ratio)));
        splitOut.push({ id: 0, startMs: c.startMs, endMs: Math.max(c.startMs + 950, splitMs - 40), text: parts[0] });
        splitOut.push({ id: 0, startMs: splitMs, endMs: Math.max(splitMs + 1000, c.endMs), text: parts[1] });
        continue;
      }
    }
    splitOut.push({ ...c });
  }

  // 3. Enforce minimum readable duration (1.1s) & clean 40ms gap before next sequential cue
  for (let i = 0; i < splitOut.length; i++) {
    const cur = splitOut[i];
    const next = splitOut[i + 1];
    const minEnd = cur.startMs + 1100;
    if (cur.endMs < minEnd) {
      cur.endMs = next ? Math.min(minEnd, Math.max(cur.startMs + 550, next.startMs - 40)) : minEnd;
    }
    if (next && next.startMs > cur.startMs + 650 && cur.endMs > next.startMs - 40) {
      cur.endMs = Math.max(cur.startMs + 550, next.startMs - 40);
    }
    cur.id = i + 1;
  }
  return splitOut;
}

/**
 * Transcribes + translates a base64 audio chunk into time-aligned subtitles via server-side Gemini (Gói 1).
 * Uses dynamic live Flash-Lite/Flash discovery, minimal/0 thinking tokens, compact `s|e|text` output,
 * zero empty-clip double-billing, and 0-token Google Free wrong-script repair.
 */
export async function transcribeAudioChunkServerSide({
  audioBase64,
  mimeType,
  chunkStartOffsetMs,
  chunkDurationMs,
  segmentTimeline = null,
  targetLang,
  apiKey,
  preferredModel,
  economyMode = true,
  preferTurboFlash = false,
  retrySensitive = false,
  movieContext = null,
  previousLines = [],
}) {
  const durMs = Math.max(4000, Number(chunkDurationMs || 36000));
  const durationSecNum = durMs / 1000;
  const durationSec = durationSecNum.toFixed(1);
  const langInstruction = resolveLangInstruction(targetLang);
  const langName = resolveLangDisplayName(targetLang);
  const ctxLine = buildMovieContextLine(movieContext);
  const cleanPrev = Array.isArray(previousLines)
    ? previousLines.map((l) => String(l || '').trim().slice(0, 110)).filter(Boolean).slice(-4)
    : [];
  const continuityLine = cleanPrev.length
    ? `Preceding dialogue right before 0.0s (CONTEXT ONLY for consistent pronouns/names — DO NOT repeat):\n${cleanPrev.map((l) => `- ${l}`).join('\n')}`
    : '';
  const systemInstruction = `You are a cinema subtitle translator. Output complete time-aligned subtitles WRITTEN STRICTLY IN ${langName}. NEVER transcribe in the original spoken language. NEVER invent outro/subscribe phrases or hallucinate lines during music/SFX/silence. NEVER output Chinese characters (汉字) unless translating into Chinese.`;
  const sensitivityLine = retrySensitive
    ? `Listen closely to soft or fast dialogue over music across 0.0s-${durationSec}s.`
    : `Translate EVERY spoken sentence across 0.0s-${durationSec}s.`;
  const prompt = [
    `Clip duration: 0.0s to ${durationSec}s. Translate ALL spoken dialogue into ${langInstruction}.`,
    sensitivityLine,
    ...(ctxLine ? [ctxLine] : []),
    ...(continuityLine ? [continuityLine] : []),
    `Output ONLY plain lines in exact pipe format: startSec|endSec|subtitle in ${langName}`,
    `Example: 1.2|3.6|... (0.0 <= startSec < endSec <= ${durationSec}, 1.1s-4.6s per cue, max ~76 chars).`,
    'If the entire clip has ZERO spoken words (only silence, BGM, or fight SFX), output exactly: NONE',
  ].join('\n');

  const { rawText, modelUsed } = await callGeminiWithFallback({
    apiKey,
    systemInstruction,
    preferredModel,
    economyMode,
    preferTurboFlash: !economyMode || preferTurboFlash,
    jsonOutput: false,
    perAttemptTimeoutMs: 24000,
    maxOutputTokens: 3072,
    contents: [
      {
        parts: [
          {
            inline_data: {
              mime_type: mimeType || 'audio/aac',
              data: audioBase64,
            },
          },
          { text: prompt },
        ],
      },
    ],
  });

  const cleaned = rawText
    .replace(/^```(?:json|text)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();

  const cues = [];
  const arr = extractCueObjectsRobust(cleaned);
  if (arr.length) {
    const maxRelMs = durMs + 5000;
    const baseOffset = Number(chunkStartOffsetMs || 0);
    const baseOffsetSec = baseOffset / 1000;
    for (let i = 0; i < arr.length; i++) {
      const obj = arr[i];
      if (!obj) continue;
      const text = String(obj.t || obj.text || '').trim();
      if (!text) continue;
      let sSec = parseFlexibleSeconds(obj.s ?? obj.start);
      if (sSec === null) continue;
      let eSec = parseFlexibleSeconds(obj.e ?? obj.end) ?? (sSec + 2.5);
      if (sSec > durationSecNum * 2.2 && sSec <= durMs + 5000) {
        sSec /= 1000;
        if (eSec > durationSecNum * 2.2 && eSec <= durMs + 8000) eSec /= 1000;
      } else if (baseOffsetSec > 10 && sSec >= baseOffsetSec - 2 && sSec <= baseOffsetSec + durationSecNum + 4) {
        sSec -= baseOffsetSec;
        eSec -= baseOffsetSec;
      }
      if (sSec > durationSecNum + 4) continue;
      const relStart = Math.max(0, Math.min(maxRelMs, Math.round(sSec * 1000)));
      const relEnd = Math.max(relStart + 500, Math.min(maxRelMs + 2000, Math.round(eSec * 1000)));
      const startMs = mapConcatAudioMsToVideoMs(relStart, segmentTimeline, baseOffset);
      const endMs = Math.max(startMs + 500, mapConcatAudioMsToVideoMs(relEnd, segmentTimeline, baseOffset));
      cues.push({
        id: i + 1,
        startMs,
        endMs,
        text,
      });
    }
    cues.sort((a, b) => a.startMs - b.startMs);
  }

  // Zero-token wrong-script safety net: translate leftover CJK/foreign script via Google Neural + Glossary!
  if (cues.length && (hasWrongScriptForTarget(cues, targetLang) || cues.some((c) => isSingleLineWrongScript(c.text, targetLang)))) {
    const badIdx = [];
    const needFull = hasWrongScriptForTarget(cues, targetLang);
    for (let i = 0; i < cues.length; i++) {
      if (needFull || isSingleLineWrongScript(cues[i].text, targetLang)) {
        badIdx.push(i);
      }
    }
    if (badIdx.length) {
      try {
        const fixedList = await translateGoogleFreeServerSide(
          badIdx.map((i) => cues[i].text),
          targetLang,
          movieContext?.glossary || null
        );
        for (let k = 0; k < badIdx.length; k++) {
          const fixed = fixedList[k];
          if (fixed && !isSingleLineWrongScript(fixed, targetLang)) {
            cues[badIdx[k]].text = fixed;
          }
        }
      } catch (repairErr) {
        console.warn('[gemini audio-sub] free wrong-script repair failed:', repairErr?.message || repairErr);
      }
    }
  }

  const polishedCues = sanitizeAndPolishAudioCues(cues);
  return { cues: polishedCues, modelUsed };
}

/**
 * Gói 2 Post-Whisper Translation & Selective Economy Polish:
 * Takes raw time-aligned speech segments from Groq Whisper (`whisper-large-v3-turbo`),
 * translates via 0-token Google Neural + Movie Glossary, and selectively polishes ambiguous lines
 * with the live Economy `Flash-Lite` model (costing <150 VND per full movie, or 0 VND in `free` mode).
 */
export async function translateAndPolishWhisperCuesServerSide({
  rawCues,
  detectedLanguage = '',
  targetLang = 'vi',
  apiKey = '',
  preferredModel = '',
  costMode = 'economy',
  movieContext = null,
}) {
  if (!Array.isArray(rawCues) || !rawCues.length) {
    return { cues: [], modelUsed: 'whisper-large-v3-turbo' };
  }
  const glossary = movieContext?.glossary || null;
  const normTarget = String(targetLang || 'vi').trim().toLowerCase();
  const detLow = String(detectedLanguage || '').trim().toLowerCase();

  const langMatchesTarget =
    (normTarget === 'vi' && (detLow === 'vi' || detLow === 'vietnamese')) ||
    (normTarget === 'en' && (detLow === 'en' || detLow === 'english')) ||
    (normTarget === 'th' && (detLow === 'th' || detLow === 'thai')) ||
    ((normTarget === 'zh' || normTarget === 'zh-cn') && (detLow === 'zh' || detLow === 'chinese')) ||
    (normTarget === 'ko' && (detLow === 'ko' || detLow === 'korean')) ||
    (normTarget === 'ja' && (detLow === 'ja' || detLow === 'japanese'));

  const srcTexts = rawCues.map((c) => c.text);
  let workingTexts;
  let modelBadge = 'whisper-large-v3-turbo+google-free';

  if (langMatchesTarget && !hasWrongScriptForTarget(srcTexts, normTarget)) {
    workingTexts = srcTexts.map((t) => applyGlossaryTermsToText(t, glossary));
    modelBadge = 'whisper-large-v3-turbo';
  } else if (costMode === 'free' || !apiKey) {
    const freeTrans = await translateGoogleFreeServerSide(srcTexts, normTarget, glossary);
    workingTexts = freeTrans.map((t) => applyGlossaryTermsToText(t, glossary));
  } else {
    const hybrid = await translateHybridSelectiveServerSide({
      texts: srcTexts,
      targetLang: normTarget,
      apiKey,
      preferredModel,
      movieContext,
    });
    workingTexts = hybrid.translated;
    modelBadge = `whisper-turbo+${hybrid.modelUsed}`;
  }

  const mergedCues = rawCues.map((c, idx) => ({
    ...c,
    text: String(workingTexts[idx] || c.text || '').trim(),
  }));
  return {
    cues: sanitizeAndPolishAudioCues(mergedCues),
    modelUsed: modelBadge,
  };
}

/**
 * Cinema AI Subtitle Polisher (text-only batch) using compact `i|text` I/O (~38% fewer tokens).
 */
export async function polishSubtitleTextsServerSide({
  texts,
  targetLang,
  apiKey,
  preferredModel,
  economyMode = true,
  movieContext = null,
}) {
  const langInstruction = resolveLangInstruction(targetLang);
  const langName = resolveLangDisplayName(targetLang);
  const ctxLine = buildMovieContextLine(movieContext);
  const compactInput = texts
    .map((t, idx) => `${idx}|${String(t || '').replace(/\r?\n/g, ' ').replace(/\|/g, ' ').trim()}`)
    .join('\n');

  const systemInstruction = `You are a senior cinema subtitle editor. Polish the already-translated ${langName} subtitles so they read like an official theatrical release while keeping the EXACT same meaning and 1-to-1 cue indices.`;

  const prompt = [
    `Polish these ${texts.length} movie subtitle lines into ${langInstruction}.`,
    ...(ctxLine ? [ctxLine] : []),
    'Goals: 1) Fix character/sect/place names per glossary. 2) Enforce consistent genre pronouns/honorifics (cổ trang/tiên hiệp: ta/ngươi/huynh/muội/tiền bối; hiện đại: anh/em/tôi/cậu). 3) Smooth stiff machine phrasing into natural concise dialogue.',
    `Output ONLY plain lines in exact format: index|polished ${langName} subtitle (keep every index, no JSON, no markdown).`,
    'Input:',
    compactInput,
  ].join('\n');

  const { rawText, modelUsed } = await callGeminiWithFallback({
    apiKey,
    systemInstruction,
    preferredModel,
    economyMode,
    preferTurboFlash: !economyMode,
    jsonOutput: false,
    perAttemptTimeoutMs: 20000,
    maxOutputTokens: 4096,
    contents: [{ parts: [{ text: prompt }] }],
  });

  const map = parseCompactIndexedLines(rawText);
  if (map.size === 0) {
    throw new Error('Gemini polish returned unparseable output');
  }
  const translated = texts.map((orig, idx) => {
    const val = map.get(idx);
    if (val && !isSingleLineWrongScript(val, targetLang)) return val;
    return String(orig || '').trim();
  });
  return { translated, modelUsed };
}

/**
 * Fetches all live generative models directly from Google Gemini API (v1beta/models),
 * filtering strictly to `generateContent`-capable chat/multimodal models and sorting newest first.
 */
export async function fetchLiveGeminiModels(apiKey) {
  const collected = [];
  let pageToken = '';
  for (let page = 0; page < 3; page++) {
    const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
    const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100${tokenParam}&key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url);
    const bodyText = await res.text();
    if (!res.ok) {
      let msg = `Gemini models HTTP ${res.status}`;
      try {
        msg = JSON.parse(bodyText)?.error?.message || msg;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const json = JSON.parse(bodyText);
    const list = Array.isArray(json.models) ? json.models : [];
    for (const m of list) {
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (!methods.includes('generateContent')) continue;
      const rawName = String(m.name || '').trim();
      const id = rawName.replace(/^models\//, '');
      if (!id) continue;
      const lower = id.toLowerCase();
      if (isExcludedSpecializedModel(lower)) {
        continue;
      }
      if (!lower.startsWith('gemini') && !lower.startsWith('gemma')) continue;
      collected.push({
        id,
        tier: classifyGeminiModelTier(id),
        displayName: String(m.displayName || id).trim(),
        description: String(m.description || '').trim().slice(0, 140),
        inputTokenLimit: Number(m.inputTokenLimit || 0),
        outputTokenLimit: Number(m.outputTokenLimit || 0),
      });
    }
    pageToken = json.nextPageToken || '';
    if (!pageToken) break;
  }

  // Deduplicate and rank newest/highest-version Gemini models first
  const seen = new Set();
  const deduped = collected.filter((m) => {
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });

  const versionScore = (id) => {
    const tier = classifyGeminiModelTier(id);
    const tierWeight = tier === 'fast' ? 18 : tier === 'lite' ? 15 : tier === 'heavy' ? 12 : 4;
    return scoreGeminiModelFreshness(id) + tierWeight;
  };

  deduped.sort((a, b) => {
    const diff = versionScore(b.id) - versionScore(a.id);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });

  return deduped;
}

/**
 * Generates a consistent character/terminology & pronoun glossary for a movie/series
 * so every translated batch & episode uses the exact same names and tone (e.g. wuxia/xianxia/K-drama).
 */
export async function generateMovieGlossaryServerSide({
  title = '',
  originTitle = '',
  synopsis = '',
  genres = [],
  targetLang = 'vi',
  apiKey,
  preferredModel = EVERGREEN_FAST_ALIAS,
}) {
  if (!apiKey) return { terms: [], tone: '' };
  const langInstruction = resolveLangInstruction(targetLang);
  const genreStr = Array.isArray(genres) ? genres.join(', ') : String(genres || '');
  const prompt = [
    `Cinema subtitle chief editor: create a concise translation glossary in ${langInstruction} for this movie/series so all episodes translate character names, realms, techniques, places, and pronouns consistently.`,
    `Title: "${String(title || '').slice(0, 120)}"`,
    originTitle ? `Original title: "${String(originTitle).slice(0, 120)}"` : '',
    genreStr ? `Genres: ${genreStr.slice(0, 100)}` : '',
    synopsis ? `Synopsis: ${String(synopsis).slice(0, 500)}` : '',
    'Rules:',
    '- Return ONLY JSON object: {"tone":"1 concise rule on pronouns/honorifics/style","terms":[{"src":"original name or term","dst":"consistent localized translation"}]}',
    '- Include 6 to 18 most important character names, factions, places, or iconic terms (especially for xianxia/wuxia/anime/historical/sci-fi).',
    '- If it is Vietnamese xianxia/wuxia (tiên hiệp/kiếm hiệp), use canonical Hán-Việt translations (e.g., 萧炎 -> Tiêu Viêm, 斗帝 -> Đấu Đế) and appropriate xưng hô (huynh/đệ, tiền bối/tại hạ).',
  ].filter(Boolean).join('\n');

  const { rawText } = await callGeminiWithFallback({
    apiKey,
    preferredModel,
    preferTurboFlash: true,
    perAttemptTimeoutMs: 14000,
    maxOutputTokens: 1024,
    contents: [{ parts: [{ text: prompt }] }],
  });

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/, '').trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s < 0 || e <= s) return { terms: [], tone: '' };
  try {
    const obj = JSON.parse(cleaned.slice(s, e + 1));
    const terms = Array.isArray(obj.terms)
      ? obj.terms
          .filter((t) => t && t.src && t.dst)
          .slice(0, 22)
          .map((t) => ({
            src: String(t.src).trim().slice(0, 60),
            dst: String(t.dst).trim().slice(0, 80),
          }))
      : [];
    const tone = String(obj.tone || '').trim().slice(0, 200);
    return { terms, tone };
  } catch {
    return { terms: [], tone: '' };
  }
}

/**
 * Parses a natural-language movie mood/vibe query (Vietnamese or English) into structured
 * search keywords, genre, country, and year filters for AI Vibe Search.
 */
export async function parseAiVibeSearchQuery({ query, apiKey, preferredModel = EVERGREEN_LITE_ALIAS }) {
  const cleanQ = String(query || '').trim().slice(0, 220);
  if (!cleanQ || !apiKey) {
    return { keywords: cleanQ ? [cleanQ] : [], genre: '', country: '', minYear: 0, vibeSummary: '' };
  }
  const prompt = [
    'Movie catalog search assistant: convert this user mood/vibe request into structured movie search parameters.',
    `User request: "${cleanQ}"`,
    'Allowed genres: action, romance, sci-fi, horror, comedy, drama, thriller, crime, historical, documentary, anime (or empty string "").',
    'Allowed country slugs: han-quoc, trung-quoc, au-my, nhat-ban, thai-lan, viet-nam, hong-kong, dai-loan, an-do, phap, anh (or empty string "").',
    'Return ONLY JSON object:',
    '{"vibeSummary":"short 1-sentence friendly Vietnamese explanation of what we are finding","keywords":["2 to 5 strong Vietnamese/English/Chinese movie title or theme keywords to search"],"genre":"","country":"","minYear":0}',
  ].join('\n');

  const { rawText } = await callGeminiWithFallback({
    apiKey,
    preferredModel,
    preferTurboFlash: true,
    perAttemptTimeoutMs: 10000,
    maxOutputTokens: 512,
    contents: [{ parts: [{ text: prompt }] }],
  });

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/, '').trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s < 0 || e <= s) return { keywords: [cleanQ], genre: '', country: '', minYear: 0, vibeSummary: '' };
  try {
    const obj = JSON.parse(cleaned.slice(s, e + 1));
    const keywords = Array.isArray(obj.keywords)
      ? obj.keywords.map((k) => String(k || '').trim()).filter((k) => k.length >= 2).slice(0, 5)
      : [cleanQ];
    return {
      vibeSummary: String(obj.vibeSummary || '').trim().slice(0, 200),
      keywords: keywords.length ? keywords : [cleanQ],
      genre: String(obj.genre || '').trim().toLowerCase(),
      country: String(obj.country || '').trim().toLowerCase(),
      minYear: Number(obj.minYear || 0) || 0,
    };
  } catch {
    return { keywords: [cleanQ], genre: '', country: '', minYear: 0, vibeSummary: '' };
  }
}
