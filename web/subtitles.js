/**
 * ChillFilm Universal Multi-Language AI Subtitle Engine (Web App)
 * Supports OpenSubtitles v3 auto-fetch, local .SRT/.VTT/.ASS upload,
 * Gemini AI cinema translation (ANY language) + free Neural fallback,
 * and Dual-Language rendering with independent size/color/sync controls.
 */

export const SUBTITLE_LANGUAGES = [
  { code: 'vi', badge: 'VI', name: 'Tiếng Việt', native: 'Tiếng Việt', os3: 'vie', prompt: 'natural cinema-quality Vietnamese movie subtitles' },
  { code: 'en', badge: 'EN', name: 'English', native: 'English', os3: 'eng', prompt: 'natural cinema-quality English movie subtitles' },
  { code: 'th', badge: 'TH', name: 'Tiếng Thái', native: 'ภาษาไทย', os3: 'tha', prompt: 'natural cinema-quality Thai movie subtitles (ภาษาไทยธรรมชาติ)' },
  { code: 'zh', badge: 'ZH', name: 'Tiếng Trung', native: '简体中文', os3: 'chi', prompt: 'natural cinema-quality Simplified Chinese subtitles' },
  { code: 'zh-TW', badge: 'TW', name: 'Trung Phồn Thể', native: '繁體中文', os3: 'zht', prompt: 'natural cinema-quality Traditional Chinese subtitles' },
  { code: 'ko', badge: 'KO', name: 'Tiếng Hàn', native: '한국어', os3: 'kor', prompt: 'natural cinema-quality Korean movie subtitles' },
  { code: 'ja', badge: 'JA', name: 'Tiếng Nhật', native: '日本語', os3: 'jpn', prompt: 'natural cinema-quality Japanese movie subtitles' },
  { code: 'fr', badge: 'FR', name: 'Tiếng Pháp', native: 'Français', os3: 'fre', prompt: 'natural cinema-quality French movie subtitles' },
  { code: 'es', badge: 'ES', name: 'Tây Ban Nha', native: 'Español', os3: 'spa', prompt: 'natural cinema-quality Spanish movie subtitles' },
  { code: 'de', badge: 'DE', name: 'Tiếng Đức', native: 'Deutsch', os3: 'ger', prompt: 'natural cinema-quality German movie subtitles' },
  { code: 'id', badge: 'ID', name: 'Indonesian', native: 'Bahasa Indonesia', os3: 'ind', prompt: 'natural cinema-quality Indonesian movie subtitles' },
  { code: 'ru', badge: 'RU', name: 'Tiếng Nga', native: 'Русский', os3: 'rus', prompt: 'natural cinema-quality Russian movie subtitles' },
  { code: 'pt', badge: 'PT', name: 'Bồ Đào Nha', native: 'Português', os3: 'por', prompt: 'natural cinema-quality Portuguese movie subtitles' },
  { code: 'it', badge: 'IT', name: 'Tiếng Ý', native: 'Italiano', os3: 'ita', prompt: 'natural cinema-quality Italian movie subtitles' },
  { code: 'ar', badge: 'AR', name: 'Tiếng Ả Rập', native: 'العربية', os3: 'ara', prompt: 'natural cinema-quality Modern Standard Arabic subtitles' },
  { code: 'hi', badge: 'HI', name: 'Tiếng Hindi', native: 'हिन्दी', os3: 'hin', prompt: 'natural cinema-quality Hindi movie subtitles' },
  { code: 'ms', badge: 'MS', name: 'Mã Lai', native: 'Bahasa Melayu', os3: 'may', prompt: 'natural cinema-quality Malay movie subtitles' },
  { code: 'lo', badge: 'LO', name: 'Tiếng Lào', native: 'ພາສາລາວ', os3: 'lao', prompt: 'natural cinema-quality Lao movie subtitles' },
  { code: 'km', badge: 'KM', name: 'Tiếng Khmer', native: 'ភាសាខ្មែរ', os3: 'khm', prompt: 'natural cinema-quality Khmer movie subtitles' },
];

export function resolveLanguage(codeOrName) {
  const clean = (codeOrName || 'vi').trim();
  const lower = clean.toLowerCase();
  const found = SUBTITLE_LANGUAGES.find(
    (l) => l.code.toLowerCase() === lower || l.os3 === lower || l.name.toLowerCase() === lower
  );
  if (found) return found;
  const badge = clean.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'AI';
  return {
    code: clean,
    badge,
    name: clean,
    native: clean,
    os3: lower.slice(0, 3),
    prompt: `natural cinema-quality movie subtitles in ${clean}`,
  };
}

const RE_HAN_WEB = /[\u4e00-\u9fff\u3400-\u4dbf]/g;
const RE_KANA_WEB = /[\u3040-\u30ff]/g;
const RE_HANGUL_WEB = /[\uac00-\ud7af]/g;
const RE_LETTERS_WEB = /[\p{L}]/gu;

function countForbiddenScriptWeb(text, langKey) {
  const s = String(text || '');
  if (!s) return { forbidden: 0, letters: 0 };
  const letters = (s.match(RE_LETTERS_WEB) || []).length;
  if (!letters) return { forbidden: 0, letters: 0 };
  const han = (s.match(RE_HAN_WEB) || []).length;
  const kana = (s.match(RE_KANA_WEB) || []).length;
  const hangul = (s.match(RE_HANGUL_WEB) || []).length;
  if (langKey === 'zh' || langKey === 'zh-tw' || langKey === 'zh-cn') {
    return { forbidden: kana + hangul, letters };
  }
  if (langKey === 'ja') return { forbidden: hangul, letters };
  if (langKey === 'ko') return { forbidden: hangul === 0 ? han + kana : kana, letters };
  return { forbidden: han + kana + hangul, letters };
}

export function isSingleLineWrongScript(text, targetLang = 'vi') {
  const key = String(targetLang || 'vi').trim().toLowerCase();
  const { forbidden, letters } = countForbiddenScriptWeb(text, key);
  return forbidden >= 2 && letters > 0 && forbidden / letters >= 0.3;
}

export function hasWrongScriptForLang(cuesOrTexts, targetLang = 'vi') {
  if (!Array.isArray(cuesOrTexts) || !cuesOrTexts.length) return false;
  const key = String(targetLang || 'vi').trim().toLowerCase();
  let nonEmpty = 0;
  let badCues = 0;
  let totalForbidden = 0;
  let totalLetters = 0;
  for (const item of cuesOrTexts) {
    const txt = typeof item === 'string' ? item : String(item?.text ?? item?.t ?? '');
    const { forbidden, letters } = countForbiddenScriptWeb(txt, key);
    if (!letters) continue;
    nonEmpty += 1;
    totalForbidden += forbidden;
    totalLetters += letters;
    if (forbidden >= 2 && forbidden / letters >= 0.3) badCues += 1;
  }
  if (!nonEmpty || !totalLetters) return false;
  if (nonEmpty <= 5) {
    return badCues >= 1 && totalForbidden >= 4 && totalForbidden / totalLetters >= 0.22;
  }
  return badCues / nonEmpty >= 0.18 || totalForbidden / totalLetters >= 0.2;
}

function parseTimestampMs(raw) {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    return Math.round((Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2])) * 1000);
  }
  if (parts.length === 2) {
    return Math.round((Number(parts[0]) * 60 + Number(parts[1])) * 1000);
  }
  return 0;
}

export function parseSubtitleText(raw) {
  if (!raw) return [];
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // ASS/SSA Dialogue lines
  if (text.includes('[Events]') && text.includes('Dialogue:')) {
    const cues = [];
    const lines = text.split('\n');
    let id = 1;
    for (const line of lines) {
      if (!line.startsWith('Dialogue:')) continue;
      const cols = line.slice(9).split(',');
      if (cols.length < 10) continue;
      const startMs = parseTimestampMs(cols[1]);
      const endMs = parseTimestampMs(cols[2]);
      const body = cols
        .slice(9)
        .join(',')
        .replace(/\{[^}]*\}/g, '')
        .replace(/\\N|\\n/g, '\n')
        .trim();
      if (body) cues.push({ id: id++, startMs, endMs: Math.max(endMs, startMs + 500), text: body });
    }
    return cues.sort((a, b) => a.startMs - b.startMs);
  }

  // SRT & WebVTT
  const blocks = text.split(/\n{2,}/);
  const cues = [];
  let id = 1;
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;
    const [sPart, ePartRaw] = lines[timeIdx].split('-->');
    if (!ePartRaw) continue;
    const ePart = ePartRaw.trim().split(/\s+/)[0];
    const startMs = parseTimestampMs(sPart);
    const endMs = parseTimestampMs(ePart);
    const body = lines
      .slice(timeIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (body) cues.push({ id: id++, startMs, endMs: Math.max(endMs, startMs + 500), text: body });
  }
  return cues.sort((a, b) => a.startMs - b.startMs);
}

export function findActiveCueText(cues, effectiveMs) {
  if (!cues || !cues.length || !Number.isFinite(effectiveMs) || effectiveMs < -250) return '';
  // Binary search for the last cue whose startMs <= effectiveMs + 80ms grace
  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;
  const upperProbe = effectiveMs + 80;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if ((cues[mid].startMs || 0) <= upperProbe) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return '';

  // Overlap-safe backward window scan (up to 16 preceding cues) with fuzzy near-duplicate suppression!
  const windowStart = Math.max(0, candidate - 16);
  const matched = [];
  for (let i = windowStart; i <= candidate; i++) {
    const c = cues[i];
    if (!c || !c.text) continue;
    const sMs = c.startMs || 0;
    const eMs = Math.max(c.endMs || sMs + 2000, sMs + 450);
    if (effectiveMs >= sMs - 60 && effectiveMs <= eMs + 140) {
      const dupIdx = matched.findIndex((m) => {
        if (m.text === c.text) return true;
        const sim = cueTextSimilarity(m.text, c.text);
        if (sim >= 0.48) return true;
        const ov = timeOverlapRatio(m.startMs, m.endMs, sMs, eMs);
        // Same spoken moment translated twice by 2 different AI passes -> keep only the better line!
        if (Math.abs(m.startMs - sMs) <= 850 && ov >= 0.65 && (Math.abs(m.endMs - eMs) <= 950 || sim >= 0.36)) {
          return true;
        }
        return false;
      });
      if (dupIdx >= 0) {
        if (scoreSubtitleCueQuality(c.text, eMs - sMs) > scoreSubtitleCueQuality(matched[dupIdx].text, matched[dupIdx].endMs - matched[dupIdx].startMs)) {
          matched[dupIdx] = { startMs: sMs, endMs: eMs, text: c.text };
        }
      } else {
        matched.push({ startMs: sMs, endMs: eMs, text: c.text });
      }
    }
  }
  if (!matched.length) return '';
  return matched.slice(-2).map((m) => m.text).join('\n');
}

export async function fetchOpenSubtitlesV3(imdbId, isSeries, season = 1, episode = 1) {
  if (!imdbId || !imdbId.startsWith('tt')) return [];
  const endpoint = isSeries
    ? `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${season}:${episode}.json`
    : `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`;
  try {
    const res = await fetch(endpoint);
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data.subtitles) ? data.subtitles : [];
    return list
      .filter((s) => s && s.url && s.lang)
      .slice(0, 24)
      .map((s, idx) => {
        const langObj = resolveLanguage(s.lang);
        return {
          id: s.id || `osv3_${idx}`,
          langCode: langObj.code,
          label: `${langObj.native} (OpenSubtitles #${idx + 1})`,
          url: s.url,
          proxyUrl: `/api/catalog/subproxy?url=${encodeURIComponent(s.url)}`,
        };
      });
  } catch {
    return [];
  }
}

/* ==================== DYNAMIC CLIENT MODEL RESOLVER & GÓI 1 + GÓI 2 TOKEN-SAVER HELPERS ==================== */
const EVERGREEN_CLIENT_LITE = 'gemini-flash-lite-latest';
const EVERGREEN_CLIENT_FAST = 'gemini-flash-latest';

export function classifyClientGeminiTier(modelId) {
  const low = String(modelId || '').trim().replace(/^models\//, '').toLowerCase();
  if (!low.startsWith('gemini')) return 'other';
  if (/flash-lite|-lite\b/.test(low)) return 'lite';
  if (/\bpro\b|ultra|carbon|neon|argon|thinking/.test(low)) return 'heavy';
  if (/\bflash\b|hydrogen/.test(low)) return 'fast';
  return 'other';
}

function scoreClientModelFreshness(modelId) {
  const low = String(modelId || '').trim().replace(/^models\//, '').toLowerCase();
  if (low.endsWith('-latest')) return 1345;
  const m = low.match(/gemini-(\d+)(?:\.(\d+))?/);
  const major = m ? Number(m[1]) : 0;
  const minor = m && m[2] ? Number(m[2]) : 0;
  const bonus = /exp|-\d{3}$/.test(low) ? -4 : low.includes('preview') ? 1 : 6;
  return 1000 + major * 100 + minor * 10 + bonus;
}

export function pickClientGeminiModel({ preferredModel = '', liveModels = [], economyMode = true } = {}) {
  const validLive = Array.isArray(liveModels)
    ? liveModels
        .map((m) => (typeof m === 'string' ? m : m?.id || ''))
        .map((id) => id.trim().replace(/^models\//, ''))
        .filter((id) => id.toLowerCase().startsWith('gemini') && !/embedding|imagen|veo|tts|image|live/i.test(id))
    : [];
  const liveSet = new Set(validLive.map((id) => id.toLowerCase()));
  const byFresh = (a, b) => scoreClientModelFreshness(b) - scoreClientModelFreshness(a);
  const liteList = validLive.filter((id) => classifyClientGeminiTier(id) === 'lite').sort(byFresh);
  const fastList = validLive.filter((id) => classifyClientGeminiTier(id) === 'fast').sort(byFresh);

  const cleanPref = String(preferredModel || '').trim().replace(/^models\//, '');
  const prefOk = Boolean(cleanPref) && (liveSet.has(cleanPref.toLowerCase()) || cleanPref.endsWith('-latest') || !validLive.length);
  const prefTier = classifyClientGeminiTier(cleanPref);

  if (economyMode) {
    if (prefOk && prefTier === 'lite') return cleanPref;
    if (liteList.length) return liteList[0];
    if (prefOk && prefTier === 'fast') return cleanPref;
    if (fastList.length) return fastList[0];
    return EVERGREEN_CLIENT_LITE;
  }
  if (prefOk) return cleanPref;
  return fastList[0] || liteList[0] || EVERGREEN_CLIENT_FAST;
}

function buildClientGeminiGenConfig(modelId, { jsonOutput = false, maxOutputTokens = 3072 } = {}) {
  const clean = String(modelId || '').trim().replace(/^models\//, '').toLowerCase();
  const cfg = {};
  if (maxOutputTokens > 0) cfg.maxOutputTokens = maxOutputTokens;
  if (jsonOutput) cfg.responseMimeType = 'application/json';

  // Omit deprecated `temperature` on Gemini 3.5+, 4.x+, and rolling -latest aliases
  const verMatch = clean.match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (verMatch && !clean.endsWith('-latest')) {
    const major = Number(verMatch[1]);
    const minor = verMatch[2] ? Number(verMatch[2]) : 0;
    if (major < 3 || (major === 3 && minor < 5)) {
      cfg.temperature = 0.15;
    }
  }

  const tier = classifyClientGeminiTier(clean);
  if (verMatch && Number(verMatch[1]) >= 3) {
    cfg.thinkingConfig = { thinkingLevel: tier === 'heavy' ? 'LOW' : 'MINIMAL' };
  } else if (clean.startsWith('gemini-2.5')) {
    cfg.thinkingConfig = { thinkingBudget: tier === 'heavy' ? 128 : 0 };
  }
  return cfg;
}

function applyGlossaryToTextLocal(text, movieContext) {
  let out = String(text || '');
  const terms = movieContext?.glossary?.terms;
  if (!out || !Array.isArray(terms) || !terms.length) return out;
  const sorted = terms
    .filter((t) => t && String(t.src || '').trim().length >= 2 && String(t.dst || '').trim())
    .sort((a, b) => String(b.src).length - String(a.src).length);
  for (const pair of sorted) {
    const src = String(pair.src).trim();
    const dst = String(pair.dst).trim();
    if (!src || !dst || src === dst) continue;
    if (/^[A-Za-z0-9 _-]+$/.test(src)) {
      const esc = src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\b${esc}\\b`, 'gi'), dst);
    } else if (out.includes(src)) {
      out = out.split(src).join(dst);
    }
  }
  return out;
}

const RE_VI_STIFF_PRONOUNS = /\b(tôi|bạn|chúng tôi|các bạn|anh ấy|cô ấy|ông ấy|bà ấy|họ|của bạn|cho bạn|của tôi)\b/i;

function needsSelectivePolishLocal(text, langCode = 'vi', hasContext = false) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (isSingleLineWrongScript(s, langCode)) return true;
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length <= 2 && s.length <= 14) return false;
  if (langCode === 'vi') {
    if (RE_VI_STIFF_PRONOUNS.test(s)) return true;
    if (hasContext && words.length >= 9) return true;
    return s.length >= 46;
  }
  return words.length >= 10 || s.length >= 50;
}

function parseCompactIndexedLinesLocal(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```(?:json|text)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  const map = new Map();
  if (!cleaned) return map;
  if (cleaned.startsWith('[')) {
    const s = cleaned.indexOf('[');
    const e = cleaned.lastIndexOf(']');
    if (s >= 0 && e > s) {
      try {
        const arr = JSON.parse(cleaned.slice(s, e + 1));
        arr.forEach((o, idx) => {
          const k = typeof o?.i === 'number' ? o.i : idx;
          if (typeof o?.t === 'string' && o.t.trim()) map.set(k, o.t.trim());
        });
        if (map.size > 0) return map;
      } catch {
        // fallback to pipe parser
      }
    }
  }
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const m = rawLine.trim().match(/^\[?(\d+)\]?\s*\|\s*(.+)$/);
    if (m) map.set(Number(m[1]), m[2].trim());
  }
  return map;
}

export async function translateCueBatch({
  cues,
  targetLang,
  geminiApiKey,
  geminiModel,
  costMode = 'economy',
  liveModels = [],
  cloudTranslator = null,
  movieContext = null,
  onEngine = null,
}) {
  if (!cues.length) return cues;
  const langSpec = resolveLanguage(targetLang);
  const modeNorm = String(costMode || 'economy').toLowerCase();

  // 0. Pure 0-Token Free Mode (Google Neural + Movie Glossary locking)
  if (modeNorm === 'free') {
    onEngine?.('neural-free');
    const prepped = cues.map((c) => ({ ...c, text: applyGlossaryToTextLocal(c.text, movieContext) }));
    const rough = await translateWithGoogleFree(prepped, langSpec.code);
    return rough.map((c) => ({ ...c, text: applyGlossaryToTextLocal(c.text, movieContext) }));
  }

  // 1. Centralized Secure NKI Cloud AI Gateway (Hybrid Economy by default — saves ~80% tokens!)
  if (typeof cloudTranslator === 'function') {
    try {
      const pickedModel = pickClientGeminiModel({
        preferredModel: geminiModel,
        liveModels,
        economyMode: modeNorm !== 'full',
      });
      const cloudTranslated = await cloudTranslator({
        cues,
        targetLang: langSpec.code,
        model: pickedModel,
        costMode: modeNorm,
        mode: modeNorm === 'economy' ? 'hybrid' : 'translate',
        movieContext,
      });
      if (cloudTranslated && cloudTranslated.length === cues.length && !hasWrongScriptForLang(cloudTranslated, langSpec.code)) {
        onEngine?.(modeNorm === 'economy' ? 'cloud-hybrid' : 'cloud-gemini');
        return cloudTranslated;
      }
    } catch (e) {
      console.warn('Cloud AI proxy fallback:', e);
    }
  }

  // 2. Optional Personal Local Gemini API Key override
  if (geminiApiKey && geminiApiKey.trim().length > 10) {
    try {
      const pickedModel = pickClientGeminiModel({
        preferredModel: geminiModel,
        liveModels,
        economyMode: modeNorm !== 'full',
      });
      if (modeNorm === 'economy') {
        // Gói 1 Local Hybrid: 100% Google Free + Glossary -> Selective Flash-Lite polish on ~25% complex lines!
        const prepped = cues.map((c) => ({ ...c, text: applyGlossaryToTextLocal(c.text, movieContext) }));
        const rough = await translateWithGoogleFree(prepped, langSpec.code);
        const postGl = rough.map((c) => ({ ...c, text: applyGlossaryToTextLocal(c.text, movieContext) }));
        const hasCtx = Boolean(movieContext?.title || movieContext?.glossary?.terms?.length);
        const selIdx = [];
        for (let i = 0; i < postGl.length; i++) {
          if (needsSelectivePolishLocal(postGl[i].text, langSpec.code, hasCtx)) selIdx.push(i);
        }
        if (!selIdx.length) {
          onEngine?.('local-hybrid');
          return postGl;
        }
        const subset = selIdx.map((idx) => postGl[idx]);
        const polishedSubset = await polishCueBatch({
          cues: subset,
          targetLang: langSpec.code,
          geminiApiKey: geminiApiKey.trim(),
          geminiModel: pickedModel,
          liveModels,
          movieContext,
        });
        const merged = postGl.slice();
        for (let k = 0; k < selIdx.length; k++) {
          if (polishedSubset[k]?.text && !isSingleLineWrongScript(polishedSubset[k].text, langSpec.code)) {
            merged[selIdx[k]] = { ...merged[selIdx[k]], text: polishedSubset[k].text };
          }
        }
        onEngine?.('local-hybrid');
        return merged;
      }

      const translated = await translateWithGemini(cues, langSpec, geminiApiKey.trim(), pickedModel, movieContext);
      if (translated && translated.length === cues.length && !hasWrongScriptForLang(translated, langSpec.code)) {
        onEngine?.('local-gemini');
        return translated;
      }
    } catch (e) {
      console.warn('Gemini batch fallback to free neural:', e);
    }
  }

  // 3. Fast Free Neural Translation + Glossary fallback
  onEngine?.('neural-free');
  const prepped = cues.map((c) => ({ ...c, text: applyGlossaryToTextLocal(c.text, movieContext) }));
  const rough = await translateWithGoogleFree(prepped, langSpec.code);
  return rough.map((c) => ({ ...c, text: applyGlossaryToTextLocal(c.text, movieContext) }));
}

const RE_AUDIO_HALLUCINATION = /(?:cảm ơn (?:các )?bạn đã (?:xem|theo dõi|lắng nghe)|hãy (?:like|đăng ký|subscribe) kênh|đăng ký kênh để không bỏ lỡ|nhấn chuông thông báo|subtitles?\s+by|translated\s+by|amara\.org|thank(?:s| you)\s+for\s+watching|please\s+subscribe|subscribe\s+to\s+(?:our|my|the)\s+channel|mbc\s*뉴스|ご視聴ありがとう|チャンネル登録|请不吝点赞|请订阅|字幕由|感謝觀看|谢谢观看|감사합니다\s*구독)/i;
const RE_ONLY_BRACKET_NOISE = /^[\s♪♫♬♩🎵🎶*~_\-=.,?!:;()[\]{}<>]+$|^(?:\[|\()(?:music|nhạc|âm nhạc|nhạc nền|tiếng nhạc|silence|im lặng|applause|vỗ tay|laughter|tiếng cười|sfx|sound|inaudible|không nghe rõ)(?:\]|\))$/i;

export function isAudioHallucinationLine(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (RE_ONLY_BRACKET_NOISE.test(s)) return true;
  if (RE_AUDIO_HALLUCINATION.test(s)) return true;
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

function splitLongCueTextLocal(text) {
  const s = String(text || '').trim();
  if (s.length <= 80) return [s];
  const minPos = Math.floor(s.length * 0.34);
  const maxPos = Math.floor(s.length * 0.68);
  const mid = Math.floor(s.length / 2);
  let best = -1;
  let bestDist = Infinity;
  for (let i = minPos; i <= maxPos; i++) {
    const ch = s[i];
    if (ch === '.' || ch === '?' || ch === '!' || ch === '…' || ch === ';' || ch === ',') {
      if (i + 1 < s.length && s[i + 1] === ' ') {
        const dist = Math.abs(i - mid) + ((ch === ',' || ch === ';') ? 6 : 0);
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
  const normCounts = new Map();
  const filtered = [];
  for (const c of rawCues) {
    if (!c || !c.text) continue;
    const text = String(c.text).replace(/\s+/g, ' ').trim();
    if (isAudioHallucinationLine(text)) continue;
    const key = text.toLowerCase();
    normCounts.set(key, (normCounts.get(key) || 0) + 1);
    filtered.push({ ...c, text, _normKey: key });
  }
  const noLoops = [];
  const keptLoop = new Set();
  for (const c of filtered) {
    if ((normCounts.get(c._normKey) || 0) >= 3) {
      if (keptLoop.has(c._normKey)) continue;
      keptLoop.add(c._normKey);
    }
    noLoops.push({ id: c.id || 0, startMs: c.startMs || 0, endMs: Math.max((c.endMs || 0), (c.startMs || 0) + 500), text: c.text });
  }
  noLoops.sort((a, b) => a.startMs - b.startMs);

  const splitOut = [];
  for (const c of noLoops) {
    const dur = Math.max(500, c.endMs - c.startMs);
    if (c.text.length > 80 && dur >= 2600) {
      const parts = splitLongCueTextLocal(c.text);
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
 * Pure-JS ADTS AAC Frame Bitrate & Envelope Modulation VAD (ZERO WebAudio / ZERO AudioContext!).
 * Never opens a hardware AudioContext or runs decodeAudioData during playback — completely prevents
 * Windows/Chrome WASAPI audio buffer underruns & crackling ("bể tiếng") while rejecting silent tracks!
 */
export async function estimateAdtsAudioHasSpeech(adtsUint8) {
  try {
    if (!adtsUint8 || adtsUint8.byteLength < 1024) return false;
    let pos = 0;
    const len = adtsUint8.byteLength;
    let frameCount = 0;
    let totalPayloadBytes = 0;
    let totalSamples = 0;
    let sampleRate = 44100;
    let srLocked = false;

    const bucketBytes = [];
    let curBucketBytes = 0;
    let curBucketSamples = 0;

    while (pos + 7 <= len) {
      if (pos + 10 <= len && adtsUint8[pos] === 0x49 && adtsUint8[pos + 1] === 0x44 && adtsUint8[pos + 2] === 0x33) {
        const id3Sz = ((adtsUint8[pos + 6] & 0x7f) << 21) | ((adtsUint8[pos + 7] & 0x7f) << 14) | ((adtsUint8[pos + 8] & 0x7f) << 7) | (adtsUint8[pos + 9] & 0x7f);
        pos += 10 + id3Sz;
        continue;
      }
      if (adtsUint8[pos] !== 0xff || (adtsUint8[pos + 1] & 0xf6) !== 0xf0) {
        pos += 1;
        continue;
      }
      const hdrLen = (adtsUint8[pos + 1] & 0x01) ? 7 : 9;
      const sfIdx = (adtsUint8[pos + 2] >> 2) & 0x0f;
      const fLen = ((adtsUint8[pos + 3] & 0x03) << 11) | (adtsUint8[pos + 4] << 3) | ((adtsUint8[pos + 5] >> 5) & 0x07);
      if (sfIdx >= ADTS_SR_TABLE.length || fLen <= hdrLen || fLen > 8192 || pos + fLen > len) {
        pos += 1;
        continue;
      }
      if (!srLocked) {
        sampleRate = ADTS_SR_TABLE[sfIdx] || 44100;
        srLocked = true;
      }
      const payload = Math.max(0, fLen - hdrLen);
      const spf = ((adtsUint8[pos + 6] & 0x03) + 1) * 1024;
      frameCount += 1;
      totalPayloadBytes += payload;
      totalSamples += spf;
      curBucketBytes += payload;
      curBucketSamples += spf;
      if (curBucketSamples >= sampleRate * 0.2) {
        bucketBytes.push(curBucketBytes);
        curBucketBytes = 0;
        curBucketSamples = 0;
      }
      pos += fLen;
    }

    if (frameCount < 8 || totalSamples <= 0) return false;
    const durSec = totalSamples / sampleRate;
    const avgKbps = (totalPayloadBytes * 8) / Math.max(0.1, durSec) / 1000;
    const avgFramePayload = totalPayloadBytes / frameCount;

    // Digital silence in AAC-LC / HE-AAC encodes to tiny 4-13 byte DSE/SCE silent frames (< 4.5 kbps) with zero modulation
    if (avgFramePayload < 13 && avgKbps < 4.8) {
      if (bucketBytes.length >= 4) {
        const sorted = bucketBytes.slice().sort((a, b) => a - b);
        const p92 = sorted[Math.floor(sorted.length * 0.92)] || 0;
        const p15 = Math.max(1, sorted[Math.floor(sorted.length * 0.15)] || 1);
        if (p92 < 110 && p92 / p15 < 1.25) return false;
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}

export async function polishCueBatch({
  cues,
  targetLang,
  geminiApiKey,
  geminiModel,
  liveModels = [],
  cloudPolisher = null,
  movieContext = null,
}) {
  if (!cues?.length) return cues || [];
  const langSpec = resolveLanguage(targetLang);
  const pickedModel = pickClientGeminiModel({
    preferredModel: geminiModel,
    liveModels,
    economyMode: true,
  });

  if (typeof cloudPolisher === 'function') {
    try {
      const polished = await cloudPolisher({
        cues,
        targetLang: langSpec.code,
        model: pickedModel,
        movieContext,
      });
      if (polished && polished.length === cues.length && !hasWrongScriptForLang(polished, langSpec.code)) {
        return polished;
      }
    } catch (e) {
      console.warn('Cloud AI polish fallback:', e);
    }
  }

  if (geminiApiKey && geminiApiKey.trim().length > 10) {
    const compactInput = cues
      .map((c, idx) => `${idx}|${String(c.text || '').replace(/\r?\n/g, ' ').replace(/\|/g, ' ').trim()}`)
      .join('\n');
    const ctxLine = movieContext?.title
      ? `Movie: "${movieContext.title}"${movieContext.genres?.length ? ` [${movieContext.genres.join(', ')}]` : ''}.`
      : '';
    const glTerms = Array.isArray(movieContext?.glossary?.terms)
      ? movieContext.glossary.terms.filter((t) => t?.src && t?.dst).slice(0, 20).map((t) => `${t.src}=${t.dst}`).join('; ')
      : '';
    const prompt = [
      `Polish these ${cues.length} movie subtitle lines into natural cinema ${langSpec.prompt}.`,
      ctxLine,
      glTerms ? `Glossary (strict): ${glTerms}` : '',
      'Fix names per glossary, unify genre pronouns/honorifics, keep exact meaning & 1-to-1 indices.',
      'Output ONLY plain lines: index|polished subtitle (no JSON, no markdown).',
      compactInput,
    ].filter(Boolean).join('\n');

    for (const useThinking of [true, false]) {
      const genConfig = buildClientGeminiGenConfig(pickedModel, { jsonOutput: false, maxOutputTokens: 4096 });
      if (!useThinking) delete genConfig.thinkingConfig;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(pickedModel)}:generateContent?key=${encodeURIComponent(geminiApiKey.trim())}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: genConfig,
        }),
      });
      if (!res.ok) {
        if (useThinking && res.status === 400) continue;
        break;
      }
      const json = await res.json();
      const raw = (json?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('').trim();
      const map = parseCompactIndexedLinesLocal(raw);
      if (map.size > 0) {
        return cues.map((c, idx) => {
          const v = map.get(idx);
          return v && !isSingleLineWrongScript(v, langSpec.code) ? { ...c, text: v } : c;
        });
      }
      break;
    }
  }
  return cues;
}

/* ==================== LOSSLESS ADTS -> M4A MUXER & GROQ WHISPER DIRECT (GÓI 2 CLIENT) ==================== */
const ADTS_SR_TABLE = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function u32beLocal(n) {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}
function u16beLocal(n) {
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}
function asciiLocal(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}
function concatLocal(arrs) {
  let len = 0;
  for (const a of arrs) len += a.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}
function boxLocal(type, ...payloads) {
  let plen = 0;
  for (const p of payloads) plen += p.length;
  const out = new Uint8Array(8 + plen);
  const tot = 8 + plen;
  out[0] = (tot >>> 24) & 0xff;
  out[1] = (tot >>> 16) & 0xff;
  out[2] = (tot >>> 8) & 0xff;
  out[3] = tot & 0xff;
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  let off = 8;
  for (const p of payloads) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function fullBoxLocal(type, ver, flags, ...payloads) {
  return boxLocal(type, new Uint8Array([ver & 0xff, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff]), ...payloads);
}

export function wrapAdtsToM4aClient(adtsBytes) {
  if (!(adtsBytes instanceof Uint8Array) || adtsBytes.length < 16) return null;
  const rawFrames = [];
  const frameSamples = [];
  let totalRaw = 0;
  let totalSamples = 0;
  let aot = 2;
  let sfIdx = 4;
  let chCfg = 2;
  let locked = false;
  let pos = 0;
  const len = adtsBytes.length;

  while (pos + 7 <= len) {
    if (pos + 10 <= len && adtsBytes[pos] === 0x49 && adtsBytes[pos + 1] === 0x44 && adtsBytes[pos + 2] === 0x33) {
      const sz = ((adtsBytes[pos + 6] & 0x7f) << 21) | ((adtsBytes[pos + 7] & 0x7f) << 14) | ((adtsBytes[pos + 8] & 0x7f) << 7) | (adtsBytes[pos + 9] & 0x7f);
      pos += 10 + sz;
      continue;
    }
    if (adtsBytes[pos] !== 0xff || (adtsBytes[pos + 1] & 0xf6) !== 0xf0) {
      pos += 1;
      continue;
    }
    const hdrLen = (adtsBytes[pos + 1] & 0x01) ? 7 : 9;
    const fAot = ((adtsBytes[pos + 2] >> 6) & 0x03) + 1;
    const fSf = (adtsBytes[pos + 2] >> 2) & 0x0f;
    const fCh = ((adtsBytes[pos + 2] & 0x01) << 2) | ((adtsBytes[pos + 3] >> 6) & 0x03);
    const fLen = ((adtsBytes[pos + 3] & 0x03) << 11) | (adtsBytes[pos + 4] << 3) | ((adtsBytes[pos + 5] >> 5) & 0x07);
    if (fSf >= ADTS_SR_TABLE.length || fLen <= hdrLen || fLen > 8192 || pos + fLen > len) {
      pos += 1;
      continue;
    }
    if (!locked) {
      aot = fAot || 2;
      sfIdx = fSf;
      chCfg = fCh > 0 ? fCh : 2;
      locked = true;
    }
    const unit = adtsBytes.subarray(pos + hdrLen, pos + fLen);
    if (unit.length) {
      const spf = ((adtsBytes[pos + 6] & 0x03) + 1) * 1024;
      rawFrames.push(unit);
      frameSamples.push(spf);
      totalRaw += unit.length;
      totalSamples += spf;
    }
    pos += fLen;
  }
  if (!rawFrames.length) return null;

  const sr = ADTS_SR_TABLE[sfIdx] || 44100;
  const count = rawFrames.length;
  const asc0 = ((aot & 0x1f) << 3) | ((sfIdx >> 1) & 0x07);
  const asc1 = ((sfIdx & 0x01) << 7) | ((chCfg & 0x0f) << 3);
  const ftyp = boxLocal('ftyp', asciiLocal('M4A '), u32beLocal(0), asciiLocal('M4A '), asciiLocal('mp42'), asciiLocal('isom'));
  const matrix = concatLocal([
    u32beLocal(0x00010000), u32beLocal(0), u32beLocal(0),
    u32beLocal(0), u32beLocal(0x00010000), u32beLocal(0),
    u32beLocal(0), u32beLocal(0), u32beLocal(0x40000000),
  ]);
  const mvhd = fullBoxLocal('mvhd', 0, 0, u32beLocal(0), u32beLocal(0), u32beLocal(sr), u32beLocal(totalSamples), u32beLocal(0x00010000), u16beLocal(0x0100), new Uint8Array(10), matrix, new Uint8Array(24), u32beLocal(2));
  const tkhd = fullBoxLocal('tkhd', 0, 7, u32beLocal(0), u32beLocal(0), u32beLocal(1), u32beLocal(0), u32beLocal(totalSamples), new Uint8Array(8), u16beLocal(0), u16beLocal(0), u16beLocal(0x0100), u16beLocal(0), matrix, u32beLocal(0), u32beLocal(0));
  const mdhd = fullBoxLocal('mdhd', 0, 0, u32beLocal(0), u32beLocal(0), u32beLocal(sr), u32beLocal(totalSamples), u16beLocal(0x55c4), u16beLocal(0));
  const hdlr = fullBoxLocal('hdlr', 0, 0, u32beLocal(0), asciiLocal('soun'), new Uint8Array(12), asciiLocal('SoundHandler\0'));
  const smhd = fullBoxLocal('smhd', 0, 0, u16beLocal(0), u16beLocal(0));
  const dinf = boxLocal('dinf', fullBoxLocal('dref', 0, 0, u32beLocal(1), fullBoxLocal('url ', 0, 1)));
  const esds = fullBoxLocal('esds', 0, 0, concatLocal([
    new Uint8Array([0x03, 0x19, 0x00, 0x01, 0x00, 0x04, 0x11, 0x40, 0x15, 0x00, 0x20, 0x00]),
    u32beLocal(192000), u32beLocal(128000),
    new Uint8Array([0x05, 0x02, asc0, asc1, 0x06, 0x01, 0x02]),
  ]));
  const mp4a = boxLocal('mp4a', new Uint8Array(6), u16beLocal(1), new Uint8Array(8), u16beLocal(chCfg), u16beLocal(16), u16beLocal(0), u16beLocal(0), u32beLocal((Math.min(65535, sr) << 16) >>> 0), esds);
  const stsd = fullBoxLocal('stsd', 0, 0, u32beLocal(1), mp4a);
  const sttsRuns = [];
  for (let i = 0; i < frameSamples.length; i++) {
    const spf = frameSamples[i];
    if (sttsRuns.length && sttsRuns[sttsRuns.length - 1].delta === spf) sttsRuns[sttsRuns.length - 1].count += 1;
    else sttsRuns.push({ count: 1, delta: spf });
  }
  const sttsBuf = new Uint8Array(sttsRuns.length * 8);
  const sttsView = new DataView(sttsBuf.buffer);
  for (let i = 0; i < sttsRuns.length; i++) {
    sttsView.setUint32(i * 8, sttsRuns[i].count, false);
    sttsView.setUint32(i * 8 + 4, sttsRuns[i].delta, false);
  }
  const stts = fullBoxLocal('stts', 0, 0, u32beLocal(sttsRuns.length), sttsBuf);
  const stsc = fullBoxLocal('stsc', 0, 0, u32beLocal(1), u32beLocal(1), u32beLocal(count), u32beLocal(1));
  const szBuf = new Uint8Array(count * 4);
  const szView = new DataView(szBuf.buffer);
  for (let i = 0; i < count; i++) szView.setUint32(i * 4, rawFrames[i].length, false);
  const stsz = fullBoxLocal('stsz', 0, 0, u32beLocal(0), u32beLocal(count), szBuf);

  const buildMoov = (off) => {
    const stco = fullBoxLocal('stco', 0, 0, u32beLocal(1), u32beLocal(off));
    return boxLocal('moov', mvhd, boxLocal('trak', tkhd, boxLocal('mdia', mdhd, hdlr, boxLocal('minf', smhd, dinf, boxLocal('stbl', stsd, stts, stsc, stsz, stco)))));
  };
  const dry = buildMoov(0);
  const moov = buildMoov(ftyp.length + dry.length + 8);
  const mdat = boxLocal('mdat', ...rawFrames);
  return concatLocal([ftyp, moov, mdat]);
}

export function measureAdtsDurationMs(adtsBytes) {
  if (!(adtsBytes instanceof Uint8Array) || adtsBytes.length < 16) return 0;
  let totalSamples = 0;
  let sr = 44100;
  let locked = false;
  let pos = 0;
  const len = adtsBytes.length;
  while (pos + 7 <= len) {
    if (pos + 10 <= len && adtsBytes[pos] === 0x49 && adtsBytes[pos + 1] === 0x44 && adtsBytes[pos + 2] === 0x33) {
      const sz = ((adtsBytes[pos + 6] & 0x7f) << 21) | ((adtsBytes[pos + 7] & 0x7f) << 14) | ((adtsBytes[pos + 8] & 0x7f) << 7) | (adtsBytes[pos + 9] & 0x7f);
      pos += 10 + sz;
      continue;
    }
    if (adtsBytes[pos] !== 0xff || (adtsBytes[pos + 1] & 0xf6) !== 0xf0) {
      pos += 1;
      continue;
    }
    const hdrLen = (adtsBytes[pos + 1] & 0x01) ? 7 : 9;
    const fSf = (adtsBytes[pos + 2] >> 2) & 0x0f;
    const fLen = ((adtsBytes[pos + 3] & 0x03) << 11) | (adtsBytes[pos + 4] << 3) | ((adtsBytes[pos + 5] >> 5) & 0x07);
    if (fSf >= ADTS_SR_TABLE.length || fLen <= hdrLen || fLen > 8192 || pos + fLen > len) {
      pos += 1;
      continue;
    }
    if (!locked) {
      sr = ADTS_SR_TABLE[fSf] || 44100;
      locked = true;
    }
    totalSamples += ((adtsBytes[pos + 6] & 0x03) + 1) * 1024;
    pos += fLen;
  }
  return totalSamples > 0 ? Math.round((totalSamples * 1000) / sr) : 0;
}

export function mapConcatAudioMsToVideoMsClient(relAudioMs, segmentTimeline, fallbackBaseOffsetMs = 0) {
  const rel = Math.max(0, Number(relAudioMs) || 0);
  if (!Array.isArray(segmentTimeline) || !segmentTimeline.length) {
    return Math.round(Number(fallbackBaseOffsetMs || 0) + rel);
  }
  for (let i = 0; i < segmentTimeline.length; i++) {
    const seg = segmentTimeline[i];
    const cs = Number(seg.cs ?? 0);
    const ce = Number(seg.ce ?? cs);
    const vs = Number(seg.vs ?? fallbackBaseOffsetMs);
    const ve = Number(seg.ve ?? vs);
    if (ce > cs && (rel <= ce || i === segmentTimeline.length - 1)) {
      const clampedRel = Math.max(cs, Math.min(ce, rel));
      const frac = (clampedRel - cs) / Math.max(1, ce - cs);
      const mapped = vs + frac * Math.max(0, ve - vs);
      const extraTail = rel > ce ? Math.min(1800, rel - ce) : 0;
      return Math.round(mapped + extraTail);
    }
  }
  return Math.round(Number(fallbackBaseOffsetMs || 0) + rel);
}

function alignWhisperSegmentsWithWordsClient(segments, words, { baseOffset = 0, maxRelMs = 45000, segmentTimeline = null } = {}) {
  const toVideoMs = (relMs) => mapConcatAudioMsToVideoMsClient(relMs, segmentTimeline, baseOffset);
  const cleanWords = Array.isArray(words)
    ? words
        .map((w) => ({ word: String(w?.word || '').trim(), start: Number(w?.start), end: Number(w?.end) }))
        .filter((w) => w.word && Number.isFinite(w.start) && Number.isFinite(w.end) && w.start >= 0 && w.start * 1000 <= maxRelMs)
    : [];

  const validSegs = [];
  for (const seg of Array.isArray(segments) ? segments : []) {
    const text = String(seg?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const nsp = Number(seg.no_speech_prob ?? 0);
    const alp = Number(seg.avg_logprob ?? -0.25);
    const cr = Number(seg.compression_ratio ?? 1);
    if (nsp > 0.82 || (nsp > 0.62 && alp < -0.75) || cr > 2.65 || isAudioHallucinationLine(text)) continue;
    const sSec = Number(seg.start ?? 0);
    const eSec = Number(seg.end ?? sSec + 2.2);
    if (!Number.isFinite(sSec) || sSec * 1000 > maxRelMs) continue;
    validSegs.push({ start: Math.max(0, sSec), end: Math.max(sSec + 0.35, eSec), text });
  }
  if (!validSegs.length) return [];

  if (!cleanWords.length) {
    return validSegs.map((seg, idx) => {
      const maxNat = Math.max(1.6, Math.min(6.2, seg.text.length * 0.14 + 1.1));
      const tightenedS = (seg.end - seg.start) > maxNat + 1.1 ? Math.max(seg.start, seg.end - maxNat) : seg.start;
      const relS = Math.max(0, Math.min(maxRelMs, Math.round(tightenedS * 1000)));
      const relE = Math.max(relS + 550, Math.min(maxRelMs + 2000, Math.round(seg.end * 1000)));
      const startMs = toVideoMs(relS);
      return { id: idx + 1, startMs, endMs: Math.max(startMs + 550, toVideoMs(relE)), text: seg.text };
    });
  }

  const out = [];
  let wc = 0;
  for (const seg of validSegs) {
    const sw = [];
    while (wc < cleanWords.length && cleanWords[wc].end <= seg.start + 0.06) wc += 1;
    let sc = wc;
    while (sc < cleanWords.length && cleanWords[sc].start < seg.end - 0.04) {
      sw.push(cleanWords[sc]);
      sc += 1;
    }
    if (sw.length) wc = sc;
    if (!sw.length) {
      const relS = Math.max(0, Math.min(maxRelMs, Math.round(seg.start * 1000)));
      const relE = Math.max(relS + 550, Math.min(maxRelMs + 2000, Math.round(seg.end * 1000)));
      const startMs = toVideoMs(relS);
      out.push({ id: out.length + 1, startMs, endMs: Math.max(startMs + 550, toVideoMs(relE)), text: seg.text });
      continue;
    }
    const groups = [];
    let cur = [sw[0]];
    for (let i = 1; i < sw.length; i++) {
      const gap = sw[i].start - sw[i - 1].end;
      const gDur = sw[i - 1].end - cur[0].start;
      const punct = /[.?!…,:;，。？！；]$/.test(sw[i - 1].word);
      if (
        (gap >= 0.58 && cur.length >= 2 && sw.length - i >= 2) ||
        (gap >= 0.34 && punct && gDur >= 1.6 && sw.length - i >= 2) ||
        (cur.length >= 14 && (punct || gap >= 0.22) && sw.length - i >= 3)
      ) {
        groups.push(cur);
        cur = [sw[i]];
      } else {
        cur.push(sw[i]);
      }
    }
    if (cur.length) groups.push(cur);
    if (groups.length === 1) {
      const fs = Math.max(0, sw[0].start - 0.05);
      const le = Math.max(fs + 0.55, sw[sw.length - 1].end + 0.16);
      const relS = Math.max(0, Math.min(maxRelMs, Math.round(fs * 1000)));
      const relE = Math.max(relS + 550, Math.min(maxRelMs + 2000, Math.round(le * 1000)));
      const startMs = toVideoMs(relS);
      out.push({ id: out.length + 1, startMs, endMs: Math.max(startMs + 550, toVideoMs(relE)), text: seg.text });
    } else {
      const hasSpaces = seg.text.includes(' ');
      for (const g of groups) {
        const gt = (hasSpaces ? g.map((w) => w.word).join(' ') : g.map((w) => w.word).join(''))
          .replace(/\s+([,.?!:;…])/g, '$1')
          .replace(/\s+/g, ' ')
          .trim();
        if (!gt || isAudioHallucinationLine(gt)) continue;
        const fs = Math.max(0, g[0].start - 0.05);
        const le = Math.max(fs + 0.55, g[g.length - 1].end + 0.16);
        const relS = Math.max(0, Math.min(maxRelMs, Math.round(fs * 1000)));
        const relE = Math.max(relS + 550, Math.min(maxRelMs + 2000, Math.round(le * 1000)));
        const startMs = toVideoMs(relS);
        out.push({ id: out.length + 1, startMs, endMs: Math.max(startMs + 550, toVideoMs(relE)), text: gt });
      }
    }
  }
  return out;
}

function base64ToUint8Local(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function transcribeAudioChunkDirect({
  audioBase64,
  adtsBytes = null,
  mimeType = 'audio/webm',
  chunkStartOffsetMs = 0,
  chunkDurationMs = 36000,
  segmentTimeline = null,
  targetLang = 'vi',
  apiKey = '',
  groqApiKey = '',
  costMode = 'economy',
  modelId = '',
  liveModels = [],
  movieContext = null,
  previousLines = [],
  retrySensitive = false,
}) {
  const langSpec = resolveLanguage(targetLang);
  const cleanGroq = String(groqApiKey || '').trim();
  const cleanGemini = String(apiKey || '').trim();
  const modeNorm = String(costMode || 'economy').toLowerCase();

  // ==================== GÓI 2 DIRECT: PERSONAL GROQ WHISPER + WORD-LEVEL TIMESTAMPS ====================
  if (cleanGroq.length >= 15 && modeNorm !== 'full') {
    try {
      let rawBytes = adtsBytes instanceof Uint8Array && adtsBytes.length > 64 ? adtsBytes : base64ToUint8Local(audioBase64);
      let finalMime = mimeType;
      let finalExt = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('mpeg') ? 'mp3' : 'webm';
      if (mimeType.includes('aac') || (rawBytes[0] === 0xff && (rawBytes[1] & 0xf6) === 0xf0)) {
        const m4a = wrapAdtsToM4aClient(rawBytes);
        if (!m4a) return [];
        rawBytes = m4a;
        finalMime = 'audio/mp4';
        finalExt = 'm4a';
      }
      const form = new FormData();
      form.append('file', new Blob([rawBytes], { type: finalMime }), `chunk.${finalExt}`);
      form.append('model', 'whisper-large-v3-turbo');
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'segment');
      form.append('timestamp_granularities[]', 'word');
      form.append('temperature', '0');

      const wRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cleanGroq}` },
        body: form,
      });
      if (wRes.ok) {
        const wJson = await wRes.json();
        const segs = Array.isArray(wJson?.segments) ? wJson.segments : [];
        const words = Array.isArray(wJson?.words) ? wJson.words : [];
        const maxRelMs = Math.max(4000, Number(chunkDurationMs || 36000)) + 12000;
        const rawCues = alignWhisperSegmentsWithWordsClient(segs, words, {
          baseOffset: chunkStartOffsetMs,
          maxRelMs,
          segmentTimeline,
        });
        if (!rawCues.length) return [];
        const translated = await translateCueBatch({
          cues: rawCues,
          targetLang: langSpec.code,
          geminiApiKey: cleanGemini,
          geminiModel: modelId,
          costMode: modeNorm,
          liveModels,
          movieContext,
        });
        return sanitizeAndPolishAudioCues(translated);
      }
    } catch (groqErr) {
      console.warn('[Groq Whisper Direct] fallback to Gemini Audio:', groqErr?.message || groqErr);
      if (cleanGemini.length < 15) throw groqErr;
    }
  }

  // ==================== GÓI 1 DIRECT: DYNAMIC ECONOMY FLASH-LITE AUDIO ====================
  if (cleanGemini.length < 15 || !audioBase64) return [];
  const cleanModel = pickClientGeminiModel({
    preferredModel: modelId,
    liveModels,
    economyMode: modeNorm !== 'full',
  });
  const durMs = Math.max(4000, Number(chunkDurationMs || 68000));
  const durSecNum = durMs / 1000;
  const durationSec = durSecNum.toFixed(1);
  const ctxHint = movieContext?.title
    ? `Movie context: "${movieContext.title}"${movieContext.genres?.length ? ` [${movieContext.genres.join(', ')}]` : ''} — adapt tone and pronouns naturally.\n`
    : '';
  const cleanPrev = Array.isArray(previousLines)
    ? previousLines.map((l) => String(l || '').trim().slice(0, 110)).filter(Boolean).slice(-4)
    : [];
  const prevHint = cleanPrev.length
    ? `Preceding lines before 0.0s (CONTEXT ONLY — DO NOT repeat):\n${cleanPrev.map((l) => `- ${l}`).join('\n')}\n`
    : '';
  const systemText = `You are a cinema subtitle translator. Output complete time-aligned subtitles WRITTEN STRICTLY IN ${langSpec.name} (${langSpec.native}). NEVER transcribe in the original spoken language. NEVER invent outro/subscribe phrases during music or silence.`;
  const sensitivityLine = retrySensitive
    ? `Capture ALL audible speech including soft/fast dialogue across 0.0s-${durationSec}s.\n`
    : `Translate EVERY spoken sentence across 0.0s-${durationSec}s.\n`;
  const prompt = `Clip: 0.0s to ${durationSec}s. Translate ALL spoken dialogue into ${langSpec.prompt}.\n${sensitivityLine}${ctxHint}${prevHint}Output ONLY plain lines in exact pipe format: startSec|endSec|subtitle in ${langSpec.name}\nIf 100% silence/music/SFX with zero speech, output: NONE`;

  let raw = '';
  for (const useThinking of [true, false]) {
    const genConfig = buildClientGeminiGenConfig(cleanModel, { jsonOutput: false, maxOutputTokens: 3072 });
    if (!useThinking) delete genConfig.thinkingConfig;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(cleanGemini)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
        contents: [
          {
            parts: [
              { inline_data: { mime_type: mimeType, data: audioBase64 } },
              { text: prompt },
            ],
          },
        ],
        generationConfig: genConfig,
      }),
    });
    if (!res.ok) {
      if (useThinking && res.status === 400) continue;
      throw new Error(`Gemini Audio HTTP ${res.status}`);
    }
    const json = await res.json();
    const parts = json?.candidates?.[0]?.content?.parts || [];
    for (const p of parts) {
      if (!p.thought && p.text) raw = p.text.trim();
    }
    break;
  }

  const cleaned = raw.replace(/^```(?:json|text)?\s*/i, '').replace(/```\s*$/, '').trim();
  if (!cleaned || /^none$/i.test(cleaned) || cleaned === '[]') return [];

  let arr = [];
  const s = cleaned.indexOf('[');
  const e = cleaned.lastIndexOf(']');
  if (s >= 0 && e > s && cleaned.slice(s, s + 20).includes('{')) {
    try { arr = JSON.parse(cleaned.slice(s, e + 1)); } catch { arr = []; }
  }
  if (!arr.length) {
    for (const rawLine of cleaned.split(/\r?\n/)) {
      const line = rawLine.trim();
      const p1 = line.indexOf('|');
      const p2 = p1 > 0 ? line.indexOf('|', p1 + 1) : -1;
      if (p1 > 0 && p2 > p1) {
        const sVal = parseFloat(line.slice(0, p1).trim());
        const eVal = parseFloat(line.slice(p1 + 1, p2).trim());
        const tVal = line.slice(p2 + 1).trim();
        if (Number.isFinite(sVal) && tVal) {
          arr.push({ s: sVal, e: Number.isFinite(eVal) ? eVal : sVal + 2.4, t: tVal });
        }
      }
    }
  }

  const out = [];
  const baseOffsetSec = Number(chunkStartOffsetMs || 0) / 1000;
  for (let i = 0; i < arr.length; i++) {
    const o = arr[i];
    const txt = String(o?.t || o?.text || '').trim();
    let sSec = Number(o?.s ?? o?.start);
    if (!txt || !Number.isFinite(sSec)) continue;
    let eSec = Number.isFinite(Number(o?.e ?? o?.end)) ? Number(o?.e ?? o?.end) : sSec + 2.5;
    if (sSec > durSecNum * 2.2 && sSec <= durMs + 5000) {
      sSec /= 1000;
      if (eSec > durSecNum * 2.2 && eSec <= durMs + 8000) eSec /= 1000;
    } else if (baseOffsetSec > 10 && sSec >= baseOffsetSec - 2 && sSec <= baseOffsetSec + durSecNum + 4) {
      sSec -= baseOffsetSec;
      eSec -= baseOffsetSec;
    }
    if (sSec > durSecNum + 4) continue;
    const relStart = Math.max(0, Math.min(durMs + 4000, Math.round(sSec * 1000)));
    const relEnd = Math.max(relStart + 500, Math.min(durMs + 5000, Math.round(eSec * 1000)));
    const startMs = mapConcatAudioMsToVideoMsClient(relStart, segmentTimeline, chunkStartOffsetMs);
    const endMs = Math.max(startMs + 500, mapConcatAudioMsToVideoMsClient(relEnd, segmentTimeline, chunkStartOffsetMs));
    out.push({ id: i + 1, startMs, endMs, text: txt });
  }
  out.sort((a, b) => a.startMs - b.startMs);

  // Zero-token wrong-script safety net via Google Neural Free (never double-bills Gemini!)
  if (out.length && (hasWrongScriptForLang(out, langSpec.code) || out.some((c) => isSingleLineWrongScript(c.text, langSpec.code)))) {
    try {
      return sanitizeAndPolishAudioCues(await translateWithGoogleFree(out, langSpec.code));
    } catch {
      return sanitizeAndPolishAudioCues(out);
    }
  }
  return sanitizeAndPolishAudioCues(out);
}

/* ==================== PERSISTENT TRANSLATED SUBTITLE CACHE (INDEXEDDB — ATOMIC MONOTONIC MERGE) ==================== */
const SUB_DB_NAME = 'chillfilm_nki_sub_cache_v1';
const SUB_STORE_NAME = 'episode_subs';
const MAX_CACHED_EPISODES = 160;
let subDbPromise = null;

function canonicalSubSlug(raw) {
  const s = String(raw || 'unknown')
    .trim()
    .toLowerCase()
    .replace(/^(modern|ophim|kkphim|phimapi|curated|custom)_+/i, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (s || 'unknown').slice(0, 120);
}

function canonicalSubEpKey(episode) {
  const raw = String(episode?.name || episode?.slug || '').trim();
  const ascii = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .trim()
    .toLowerCase();
  if (!ascii || ascii === 'full' || ascii === 'full hd' || ascii === 'hd') return 'full';
  const tapMatch = ascii.match(/(?:tap|ep|episode)\s*[-_:]?\s*0*(\d+)([a-z]?)/);
  if (tapMatch) return `tap-${tapMatch[1]}${tapMatch[2] || ''}`;
  const numOnly = ascii.match(/^0*(\d+)([a-z]?)$/);
  if (numOnly) return `tap-${numOnly[1]}${numOnly[2] || ''}`;
  const slug = ascii.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (slug || 'full').slice(0, 64);
}

export function mergeTimeRanges(ranges) {
  if (!Array.isArray(ranges) || !ranges.length) return [];
  const pairs = [];
  for (const r of ranges) {
    if (Array.isArray(r) && r.length >= 2) {
      const s = Math.max(0, Math.round(Number(r[0]) || 0));
      const e = Math.max(0, Math.round(Number(r[1]) || 0));
      if (e > s) pairs.push([s, e]);
    } else if (r && typeof r === 'object') {
      const s = Math.max(0, Math.round(Number(r.startMs ?? r.s ?? 0) || 0));
      const e = Math.max(0, Math.round(Number(r.endMs ?? r.e ?? 0) || 0));
      if (e > s) pairs.push([s, e]);
    }
  }
  if (!pairs.length) return [];
  pairs.sort((a, b) => a[0] - b[0]);
  const out = [pairs[0]];
  for (let i = 1; i < pairs.length; i++) {
    const prev = out[out.length - 1];
    if (pairs[i][0] <= prev[1] + 2500) {
      prev[1] = Math.max(prev[1], pairs[i][1]);
    } else {
      out.push(pairs[i]);
    }
  }
  return out.slice(0, 400);
}

function normalizeCueDedupKey(text) {
  return String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function tokenizeCueForSimilarity(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return [];
  // Only fall back to character bigrams for unspaced scripts (CJK / Thai), never short spaced English/Vietnamese!
  if (!clean.includes(' ') && clean.length >= 4) {
    const grams = [];
    for (let i = 0; i < clean.length - 1; i++) grams.push(clean.slice(i, i + 2));
    return grams;
  }
  return clean.split(' ').filter(Boolean);
}

/**
 * Scores a subtitle line so when two AI passes translate the same spoken moment differently,
 * we ALWAYS keep the fuller, cleaner, better-punctuated natural translation!
 */
export function scoreSubtitleCueQuality(text, durMs = 2500) {
  const s = String(text || '').trim();
  if (!s) return -100;
  let score = 0;
  const len = s.length;
  // Sweet spot: complete natural subtitle sentence (12..105 chars), gently penalize tiny fragments or huge walls
  score += Math.min(len, 95) * 0.6;
  if (len > 140) score -= (len - 140) * 0.5;
  if (/[.?!…]$/.test(s)) score += 6;
  if (/[,:;?!]/.test(s)) score += 3;
  // Reward natural Vietnamese diacritics / rich phrasing over stripped ASCII
  if (/[àáảãạăắằẳẵặâấầẩẫậđèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵ]/i.test(s)) score += 5;
  // Natural duration bonus (1.0s..5.5s)
  if (durMs >= 900 && durMs <= 5500) score += 4;
  return score;
}

export function cueTextSimilarity(a, b) {
  const na = normalizeCueDedupKey(a);
  const nb = normalizeCueDedupKey(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const pa = na.replace(/[^\p{L}\p{N}]+/gu, '');
  const pb = nb.replace(/[^\p{L}\p{N}]+/gu, '');
  if (!pa || !pb) return 0;
  if (pa === pb) return 1;
  if (pa.length >= 6 && pb.length >= 6 && (pa.includes(pb) || pb.includes(pa))) {
    return Math.max(0.75, Math.min(pa.length, pb.length) / Math.max(pa.length, pb.length));
  }
  const ta = tokenizeCueForSimilarity(na);
  const tb = tokenizeCueForSimilarity(nb);
  if (!ta.length || !tb.length) return 0;
  const setA = new Set(ta);
  const setB = new Set(tb);
  let inter = 0;
  for (const w of setA) if (setB.has(w)) inter += 1;
  const union = setA.size + setB.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  // Overlap coefficient catches partial-vs-complete re-translations (e.g. "Này, đằng kia có thứ gì vậy?" inside "Này, đằng kia có thứ gì thế? Mau đi xem thử!")
  const minSize = Math.min(setA.size, setB.size);
  const overlapCoeff = minSize >= 3 ? inter / minSize : 0;
  return Math.max(jaccard, overlapCoeff * 0.92);
}

function timeOverlapRatio(s1, e1, s2, e2) {
  const ov = Math.min(e1, e2) - Math.max(s1, s2);
  if (ov <= 0) return 0;
  const minDur = Math.max(400, Math.min(e1 - s1, e2 - s2));
  return ov / minDur;
}

export function dedupeAndMergeCues(a, b = [], { isAudioMode = false } = {}) {
  // Pass 1: O(N) exact (startMs + text) dedup BEFORE sorting — collapses millions of bloated duplicates in <40ms!
  const seenExact = new Set();
  const unique = [];
  for (const list of [a, b]) {
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!c || !c.text || !Number.isFinite(c.startMs)) continue;
      const text = String(c.text).trim();
      if (!text) continue;
      if (isAudioMode && isAudioHallucinationLine(text)) continue;
      const startMs = Math.max(0, Math.round(c.startMs));
      const endMs = Math.max(Math.round(c.endMs || startMs + 2500), startMs + 450);
      const normKey = normalizeCueDedupKey(text);
      const exactKey = `${startMs}|${normKey}`;
      if (seenExact.has(exactKey)) continue;
      seenExact.add(exactKey);
      unique.push({ startMs, endMs, text, normKey });
    }
  }
  unique.sort((x, y) => (x.startMs - y.startMs) || (x.normKey < y.normKey ? -1 : x.normKey > y.normKey ? 1 : 0));

  // Pass 2: Sliding 2600ms fuzzy & AI same-timestamp quality-winner dedup!
  const out = [];
  const outNorm = [];
  for (let i = 0; i < unique.length; i++) {
    const c = unique[i];
    let isDup = false;
    for (let j = out.length - 1; j >= 0 && (c.startMs - out[j].startMs) <= 2600; j--) {
      const prev = out[j];
      const ovRatio = timeOverlapRatio(prev.startMs, prev.endMs, c.startMs, c.endMs);
      const sim = cueTextSimilarity(prev.text, c.text);
      const exactNear = outNorm[j] === c.normKey && (c.startMs - prev.startMs) <= 2200;
      const fuzzyNear = (ovRatio >= 0.20 || (c.startMs - prev.startMs) <= 2000) && sim >= 0.48;
      // In AI Audio mode, two passes translating the same spoken window (>= 55% time overlap) collapse to the BETTER translation!
      const audioSameSlot = isAudioMode && (
        (ovRatio >= 0.55 && Math.abs(c.startMs - prev.startMs) <= 1300) ||
        (ovRatio >= 0.35 && sim >= 0.30)
      );
      if (exactNear || fuzzyNear || audioSameSlot) {
        const prevScore = scoreSubtitleCueQuality(prev.text, prev.endMs - prev.startMs);
        const curScore = scoreSubtitleCueQuality(c.text, c.endMs - c.startMs);
        if (c.endMs > prev.endMs) prev.endMs = c.endMs;
        if (curScore > prevScore) {
          prev.text = c.text;
          outNorm[j] = c.normKey;
        }
        isDup = true;
        break;
      }
    }
    if (isDup) continue;
    out.push({ id: out.length + 1, startMs: c.startMs, endMs: c.endMs, text: c.text });
    outNorm.push(c.normKey);
  }
  return out;
}

function mergeCuesMonotonicLocal(a, b, isAudioMode = false) {
  return dedupeAndMergeCues(a, b, { isAudioMode });
}

export function buildSubCacheKey(movieSlug, episode, primaryLangCode) {
  const m = canonicalSubSlug(movieSlug);
  const epName = canonicalSubEpKey(episode);
  const urlPart = (m === 'direct' || m === 'local')
    ? String(episode?.link_m3u8 || '').split('?')[0].trim().toLowerCase()
    : '';
  const lang = String(primaryLangCode || 'vi').trim().toLowerCase();
  return `${m}|${epName}|${urlPart}|${lang}`;
}

export function buildLegacySubCacheKey(movieSlug, episode, primaryLangCode) {
  const m = String(movieSlug || 'unknown').trim().toLowerCase();
  const epName = String(episode?.slug || episode?.name || '').trim().toLowerCase();
  const urlPart = (m === 'direct' || m === 'local')
    ? String(episode?.link_m3u8 || '').split('?')[0].trim().toLowerCase()
    : '';
  const lang = String(primaryLangCode || 'vi').trim().toLowerCase();
  return `${m}|${epName}|${urlPart}|${lang}`;
}

function openSubCacheDb() {
  if (subDbPromise) return subDbPromise;
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  subDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(SUB_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SUB_STORE_NAME)) {
          const store = db.createObjectStore(SUB_STORE_NAME, { keyPath: 'key' });
          store.createIndex('savedAt', 'savedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return subDbPromise;
}

export async function deleteCachedEpisodeSub(cacheKey) {
  if (!cacheKey) return;
  try {
    const db = await openSubCacheDb();
    if (db) {
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(SUB_STORE_NAME, 'readwrite');
          tx.objectStore(SUB_STORE_NAME).delete(cacheKey);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
    }
  } catch { /* ignore */ }
  try { localStorage.removeItem(`cf_sub_${cacheKey}`); } catch { /* ignore */ }
}

export async function loadCachedEpisodeSub(cacheKey, fallbackKey = '') {
  if (!cacheKey) return null;
  const keysToTry = fallbackKey && fallbackKey !== cacheKey ? [cacheKey, fallbackKey] : [cacheKey];
  for (const k of keysToTry) {
    const keyLang = String(k).split('|').pop() || 'vi';
    const validateEntry = (entry) => {
      if (!entry || !Array.isArray(entry.primaryCues) || entry.primaryCues.length < 3) return null;
      const targetLang = entry.primaryLangCode || keyLang;
      // Auto-heal bloated duplicate cache entries (e.g. exponential 2M duplicates) cleanly without re-translating!
      const rawLen = entry.primaryCues.length;
      const isAudioEntry = Boolean(entry.audioMode || entry.isAiAudio);
      const cleanPrimary = dedupeAndMergeCues(entry.primaryCues, [], { isAudioMode: isAudioEntry });
      if (cleanPrimary.length < 3) return null;
      if (hasWrongScriptForLang(cleanPrimary, targetLang)) {
        deleteCachedEpisodeSub(k).catch(() => {});
        return null;
      }
      const wasBloated = rawLen > cleanPrimary.length;
      const cleanSource = entry.sourceCues?.length ? dedupeAndMergeCues(entry.sourceCues, [], { isAudioMode: isAudioEntry }) : cleanPrimary;
      const cleanSecondary = entry.secondaryCues?.length ? dedupeAndMergeCues(entry.secondaryCues, [], { isAudioMode: isAudioEntry }) : [];
      const healed = {
        ...entry,
        primaryCues: cleanPrimary,
        sourceCues: cleanSource,
        secondaryCues: cleanSecondary,
        translatedCount: Math.min(Number(entry.translatedCount || cleanPrimary.length), cleanPrimary.length),
        audioMode: Boolean(entry.audioMode || entry.isAiAudio),
        translatedWindows: Array.isArray(entry.translatedWindows)
          ? entry.translatedWindows
          : Array.isArray(entry.completedAudioSlots)
            ? entry.completedAudioSlots
            : [],
        translatedRanges: mergeTimeRanges(entry.translatedRanges),
      };
      if (wasBloated) {
        saveCachedEpisodeSub(k, healed, { forceOverwrite: true }).catch(() => {});
        healed._wasHealed = true;
      }
      return healed;
    };
    try {
      const db = await openSubCacheDb();
      if (db) {
        const entry = await new Promise((resolve) => {
          try {
            const tx = db.transaction(SUB_STORE_NAME, 'readonly');
            const req = tx.objectStore(SUB_STORE_NAME).get(k);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
          } catch {
            resolve(null);
          }
        });
        const ok = validateEntry(entry);
        if (ok) return ok;
      }
    } catch {
      // Fall through to localStorage fallback
    }

    try {
      const raw = localStorage.getItem(`cf_sub_${k}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        const ok = validateEntry(parsed);
        if (ok) return ok;
      }
    } catch {
      // Ignore
    }
  }
  return null;
}

export async function saveCachedEpisodeSub(cacheKey, payload, { forceOverwrite = false } = {}) {
  if (!cacheKey || !payload || !Array.isArray(payload.primaryCues) || payload.primaryCues.length < 3) {
    return false;
  }
  const targetLang = payload.primaryLangCode || String(cacheKey).split('|').pop() || 'vi';
  if (hasWrongScriptForLang(payload.primaryCues, targetLang)) {
    return false;
  }

  const buildMergedRecord = (existing) => {
    const canMerge = Boolean(
      !forceOverwrite
      && existing
      && Array.isArray(existing.primaryCues)
      && existing.primaryCues.length >= 3
      && !hasWrongScriptForLang(existing.primaryCues, targetLang)
    );
    const incomingAudio = Boolean(payload.audioMode || payload.isAiAudio);
    const existingAudio = Boolean(existing?.audioMode || existing?.isAiAudio);

    if (canMerge && (incomingAudio || existingAudio)) {
      const mergedPrimary = mergeCuesMonotonicLocal(existing.primaryCues, payload.primaryCues, true);
      const mergedSource = payload.sourceCues?.length
        ? mergeCuesMonotonicLocal(existing.sourceCues || existing.primaryCues, payload.sourceCues, true)
        : mergedPrimary;
      const mergedWins = [...new Set([
        ...(Array.isArray(existing.translatedWindows) ? existing.translatedWindows : []),
        ...(Array.isArray(payload.translatedWindows) ? payload.translatedWindows : []),
      ])];
      const mergedRanges = mergeTimeRanges([
        ...(Array.isArray(existing.translatedRanges) ? existing.translatedRanges : []),
        ...(Array.isArray(payload.translatedRanges) ? payload.translatedRanges : []),
      ]);
      const maxRangeEnd = mergedRanges.length ? mergedRanges[mergedRanges.length - 1][1] : 0;
      const maxCueEnd = mergedPrimary.length ? (mergedPrimary[mergedPrimary.length - 1].endMs || 0) : 0;
      return {
        key: cacheKey,
        primaryLangCode: targetLang,
        secondaryLangCode: payload.secondaryLangCode || existing.secondaryLangCode || '',
        sourceLangCode: payload.sourceLangCode || existing.sourceLangCode || 'auto',
        trackLabel: payload.trackLabel || existing.trackLabel || 'Đã lưu',
        sourceCues: mergedSource,
        primaryCues: mergedPrimary,
        secondaryCues: payload.secondaryCues?.length ? payload.secondaryCues : (existing.secondaryCues || []),
        isFullyTranslated: Boolean(existing.isFullyTranslated || payload.isFullyTranslated),
        translatedCount: Math.max(Number(existing.translatedCount || 0), Number(payload.translatedCount || 0), mergedPrimary.length),
        audioMode: true,
        audioTranslatedUntilMs: Math.max(
          Number(existing.audioTranslatedUntilMs || 0),
          Number(payload.audioTranslatedUntilMs || 0),
          maxRangeEnd,
          maxCueEnd
        ),
        totalDurationMs: Math.max(Number(existing.totalDurationMs || 0), Number(payload.totalDurationMs || 0)),
        translatedWindows: mergedWins,
        translatedRanges: mergedRanges,
        savedAt: Date.now(),
      };
    }

    // For non-audio SRT cache, never overwrite a complete cache with an incomplete/smaller one
    if (canMerge && existing.isFullyTranslated && !payload.isFullyTranslated && payload.primaryCues.length <= existing.primaryCues.length) {
      return { ...existing, savedAt: Date.now() };
    }

    const ranges = mergeTimeRanges(payload.translatedRanges);
    return {
      key: cacheKey,
      primaryLangCode: targetLang,
      secondaryLangCode: payload.secondaryLangCode || '',
      sourceLangCode: payload.sourceLangCode || 'auto',
      trackLabel: payload.trackLabel || 'Đã lưu',
      sourceCues: payload.sourceCues || payload.primaryCues,
      primaryCues: payload.primaryCues,
      secondaryCues: payload.secondaryCues || [],
      isFullyTranslated: Boolean(payload.isFullyTranslated),
      translatedCount: Number(payload.translatedCount || payload.primaryCues.length),
      audioMode: incomingAudio,
      audioTranslatedUntilMs: Number(payload.audioTranslatedUntilMs || 0),
      totalDurationMs: Number(payload.totalDurationMs || 0),
      translatedWindows: Array.isArray(payload.translatedWindows) ? payload.translatedWindows : [],
      translatedRanges: ranges,
      savedAt: Date.now(),
    };
  };

  try {
    const db = await openSubCacheDb();
    if (db) {
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(SUB_STORE_NAME, 'readwrite');
          const store = tx.objectStore(SUB_STORE_NAME);
          const getReq = store.get(cacheKey);
          getReq.onsuccess = () => {
            const record = buildMergedRecord(getReq.result || null);
            store.put(record);
            // Prune oldest records if cache exceeds MAX_CACHED_EPISODES
            const countReq = store.count();
            countReq.onsuccess = () => {
              if (countReq.result > MAX_CACHED_EPISODES) {
                const idx = store.index('savedAt');
                let toDelete = countReq.result - MAX_CACHED_EPISODES;
                idx.openCursor().onsuccess = (ev) => {
                  const cursor = ev.target.result;
                  if (cursor && toDelete > 0) {
                    cursor.delete();
                    toDelete--;
                    cursor.continue();
                  }
                };
              }
            };
          };
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
      return true;
    }
  } catch {
    // Fall back to localStorage below
  }

  try {
    let existing = null;
    try { existing = JSON.parse(localStorage.getItem(`cf_sub_${cacheKey}`) || 'null'); } catch {}
    const record = buildMergedRecord(existing);
    localStorage.setItem(`cf_sub_${cacheKey}`, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

async function translateWithGemini(cues, langSpec, apiKey, modelId, movieContext = null) {
  const cleanModel = (modelId || EVERGREEN_CLIENT_LITE).replace(/^models\//, '') || EVERGREEN_CLIENT_LITE;
  const compactInput = cues
    .map((c, idx) => `${idx}|${String(c.text || '').replace(/\r?\n/g, ' ').replace(/\|/g, ' ').trim()}`)
    .join('\n');
  const ctxHint = movieContext?.title
    ? `Movie context: "${movieContext.title}"${movieContext.genres?.length ? ` [${movieContext.genres.join(', ')}]` : ''} — adapt pronouns & tone naturally.\n`
    : '';
  const systemText = `You are a cinema subtitle translator. EVERY translated line MUST be written strictly in ${langSpec.name} (${langSpec.native}). Never leave source text untranslated or output Chinese characters unless target language is Chinese.`;
  const prompt = `Translate EVERY line into ${langSpec.prompt}.\nSTRICT RULE: Output MUST be 100% in ${langSpec.name} (${langSpec.native}).\n${ctxHint}Output ONLY plain lines: index|translated subtitle (keep exact indices, no JSON, no markdown).\nInput:\n${compactInput}`;

  for (const useThinking of [true, false]) {
    const genConfig = buildClientGeminiGenConfig(cleanModel, { jsonOutput: false, maxOutputTokens: 4096 });
    if (!useThinking) delete genConfig.thinkingConfig;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: genConfig,
      }),
    });
    if (!res.ok) {
      if (useThinking && res.status === 400) continue;
      throw new Error(`HTTP ${res.status}`);
    }
    const json = await res.json();
    const parts = json?.candidates?.[0]?.content?.parts || [];
    let raw = '';
    for (const p of parts) {
      if (!p.thought && p.text) raw = p.text.trim();
    }
    const map = parseCompactIndexedLinesLocal(raw);
    if (map.size === 0) throw new Error('Invalid translation output');
    return cues.map((c, idx) => ({ ...c, text: (map.get(idx) || c.text).trim() }));
  }
  throw new Error('Translation failed');
}

async function translateGoogleFreeSlice(cues, tl) {
  if (!cues.length) return [];
  const delim = '\n[[[C]]]\n';
  const joined = cues.map((c) => c.text.replace(/\r?\n/g, ' ').trim()).join(delim);
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(joined)}`;
    const res = await fetch(url);
    if (!res.ok) return cues;
    const data = await res.json();
    const full = (data[0] || []).map((seg) => seg[0] || '').join('');
    const split = full.split(/\[\s*\[\s*\[\s*C\s*\]\s*\]\s*\]/i);
    if (split.length === cues.length) {
      return cues.map((c, i) => ({ ...c, text: split[i].trim() || c.text }));
    }
    // If delimiter got altered on a larger slice, bisect recursively so lines still translate!
    if (cues.length > 4) {
      const mid = Math.floor(cues.length / 2);
      const [left, right] = await Promise.all([
        translateGoogleFreeSlice(cues.slice(0, mid), tl),
        translateGoogleFreeSlice(cues.slice(mid), tl),
      ]);
      return [...left, ...right];
    }
    // Tiny slice fallback: translate individually in parallel
    return Promise.all(
      cues.map(async (c) => {
        try {
          const u = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(c.text.replace(/\r?\n/g, ' '))}`;
          const r = await fetch(u);
          if (!r.ok) return c;
          const d = await r.json();
          const txt = (d[0] || []).map((seg) => seg[0] || '').join('').trim();
          return { ...c, text: txt || c.text };
        } catch {
          return c;
        }
      })
    );
  } catch {
    return cues;
  }
}

async function translateWithGoogleFree(cues, targetLang) {
  const tl = targetLang === 'zh' ? 'zh-CN' : targetLang;
  // Pack into safe character-budget sub-slices (<= 1400 raw chars) so GET URL never hits length limits
  const slices = [];
  let cur = [];
  let curLen = 0;
  for (const c of cues) {
    const len = String(c.text || '').length + 12;
    if (cur.length >= 18 || (cur.length > 0 && curLen + len > 1400)) {
      slices.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(c);
    curLen += len;
  }
  if (cur.length) slices.push(cur);

  const results = await Promise.all(slices.map((s) => translateGoogleFreeSlice(s, tl)));
  return results.flat();
}

/* ==================== PURE-JS HLS LOOKAHEAD AUDIO EXTRACTOR (MPEG-TS -> ADTS AAC) ==================== */
export function uint8ToBase64(u8) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function parseExtXKeyAttrs(line, baseUrl) {
  const methodMatch = line.match(/METHOD=([^,\s]+)/i);
  const method = methodMatch ? methodMatch[1].toUpperCase() : 'NONE';
  if (method === 'NONE') return null;
  const uriMatch = line.match(/URI="([^"]+)"/i);
  const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/i);
  if (method !== 'AES-128' || !uriMatch) return null;
  return {
    method: 'AES-128',
    uri: new URL(uriMatch[1], baseUrl).href,
    ivHex: ivMatch ? ivMatch[1] : '',
  };
}

/**
 * Fetches an HLS (.m3u8) master or media playlist, selects the lowest-bandwidth variant
 * (fastest segment downloads with identical audio!), and returns time-indexed segments.
 */
export async function parseHlsMediaSegments(m3u8Url, signal = undefined) {
  if (!m3u8Url || !m3u8Url.includes('.m3u8')) {
    throw new Error('Not an HLS (.m3u8) stream');
  }
  const fetchText = async (url) => {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`HLS playlist HTTP ${res.status}`);
    return res.text();
  };

  let mediaUrl = m3u8Url;
  let text = await fetchText(mediaUrl);

  // Follow master playlist -> pick lowest-bandwidth variant for 3x faster audio extraction
  if (text.includes('#EXT-X-STREAM-INF')) {
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
        const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/i);
        const bw = bwMatch ? Number(bwMatch[1]) : 99999999;
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j] && !lines[j].startsWith('#')) {
            variants.push({ bw, url: new URL(lines[j], mediaUrl).href });
            break;
          }
        }
      }
    }
    if (variants.length) {
      variants.sort((a, b) => a.bw - b.bw);
      mediaUrl = variants[0].url;
      text = await fetchText(mediaUrl);
    }
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let mediaSeq = 0;
  let curKey = null;
  let pendingDurSec = 0;
  let pendingDiscontinuity = false;
  let accSec = 0;
  const segments = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSeq = Number(line.split(':')[1]) || 0;
    } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      pendingDiscontinuity = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      curKey = parseExtXKeyAttrs(line, mediaUrl);
    } else if (line.startsWith('#EXTINF:')) {
      const num = parseFloat(line.slice(8).split(',')[0]);
      pendingDurSec = Number.isFinite(num) && num > 0 ? num : 4;
    } else if (!line.startsWith('#')) {
      const dSec = pendingDurSec || 4;
      const startMs = Math.round(accSec * 1000);
      accSec += dSec;
      const endMs = Math.round(accSec * 1000);
      segments.push({
        index: segments.length,
        seq: mediaSeq + segments.length,
        url: new URL(line, mediaUrl).href,
        startMs,
        durationMs: Math.max(100, endMs - startMs),
        endMs,
        key: curKey,
        discontinuity: pendingDiscontinuity,
      });
      pendingDurSec = 0;
      pendingDiscontinuity = false;
    }
  }

  if (!segments.length) {
    throw new Error('HLS playlist contains no media segments');
  }
  return { mediaUrl, segments, totalDurationMs: Math.round(accSec * 1000) };
}

function findMpegTsSyncOffset(u8) {
  if (!u8 || u8.length < 188) return -1;
  if (u8.length < 564) return u8[0] === 0x47 ? 0 : u8.indexOf(0x47);
  const maxScan = Math.min(131072, u8.length - 376);
  for (let i = 0; i <= maxScan; i++) {
    if (u8[i] === 0x47 && u8[i + 188] === 0x47 && u8[i + 376] === 0x47) {
      return i;
    }
  }
  return -1;
}

function readPesPts90k(u8, pesOffset, pktEnd) {
  if (pesOffset + 14 > pktEnd) return null;
  const ptsDtsFlags = (u8[pesOffset + 7] >> 6) & 0x03;
  if ((ptsDtsFlags & 0x02) === 0) return null;
  const b9 = u8[pesOffset + 9];
  const b10 = u8[pesOffset + 10];
  const b11 = u8[pesOffset + 11];
  const b12 = u8[pesOffset + 12];
  const b13 = u8[pesOffset + 13];
  return (
    ((b9 & 0x0e) * 536870912) +
    ((b10 & 0xff) * 4194304) +
    ((b11 & 0xfe) * 16384) +
    ((b12 & 0xff) * 128) +
    ((b13 & 0xfe) >> 1)
  );
}

/**
 * Pure-JS 188-byte MPEG-TS -> raw ADTS AAC audio demuxer + 90kHz PES PTS inspector.
 * Skips fake PNG/JPEG CDN headers (3x 0x47 sync alignment) and measures exact audio-vs-video PTS lead!
 */
export function extractAdtsWithTimingFromTs(u8) {
  const startOffset = findMpegTsSyncOffset(u8);
  if (startOffset < 0) return { adts: new Uint8Array(0), audioLeadMs: 0 };

  let pmtPid = -1;
  let audioPid = -1;
  let videoPid = -1;

  for (let off = startOffset; off + 188 <= u8.length; off += 188) {
    if (u8[off] !== 0x47) {
      const resync = findMpegTsSyncOffset(u8.subarray(off));
      if (resync < 0) break;
      off += resync - 188;
      continue;
    }
    const pusi = (u8[off + 1] & 0x40) !== 0;
    const pid = ((u8[off + 1] & 0x1f) << 8) | u8[off + 2];
    const afc = (u8[off + 3] >> 4) & 0x03;
    if ((afc & 1) === 0) continue;
    let p = off + 4;
    if ((afc & 2) !== 0) p += 1 + u8[p];
    if (p >= off + 188) continue;

    if (pid === 0 && pusi && pmtPid < 0) {
      const ptr = u8[p];
      const sec = p + 1 + ptr;
      if (sec + 8 < off + 188) {
        const secLen = ((u8[sec + 1] & 0x0f) << 8) | u8[sec + 2];
        const end = Math.min(off + 188, sec + 3 + secLen - 4);
        for (let i = sec + 8; i + 4 <= end; i += 4) {
          const progNum = (u8[i] << 8) | u8[i + 1];
          const mapPid = ((u8[i + 2] & 0x1f) << 8) | u8[i + 3];
          if (progNum !== 0) {
            pmtPid = mapPid;
            break;
          }
        }
      }
    } else if (pid === pmtPid && pusi && audioPid < 0) {
      const ptr = u8[p];
      const sec = p + 1 + ptr;
      if (sec + 12 < off + 188) {
        const secLen = ((u8[sec + 1] & 0x0f) << 8) | u8[sec + 2];
        const progInfoLen = ((u8[sec + 10] & 0x0f) << 8) | u8[sec + 11];
        const end = Math.min(off + 188, sec + 3 + secLen - 4);
        let i = sec + 12 + progInfoLen;
        while (i + 5 <= end) {
          const streamType = u8[i];
          const esPid = ((u8[i + 1] & 0x1f) << 8) | u8[i + 2];
          const esInfoLen = ((u8[i + 3] & 0x0f) << 8) | u8[i + 4];
          if (audioPid < 0 && (streamType === 0x0f || streamType === 0x11 || streamType === 0x03 || streamType === 0x04)) {
            audioPid = esPid;
          } else if (videoPid < 0 && (streamType === 0x1b || streamType === 0x24 || streamType === 0x02)) {
            videoPid = esPid;
          }
          i += 5 + esInfoLen;
        }
      }
    }
    if (audioPid >= 0 && videoPid >= 0) break;
  }

  if (audioPid < 0) {
    for (let off = startOffset; off + 188 <= u8.length; off += 188) {
      if (u8[off] !== 0x47) continue;
      const pusi = (u8[off + 1] & 0x40) !== 0;
      if (!pusi) continue;
      const afc = (u8[off + 3] >> 4) & 0x03;
      if ((afc & 1) === 0) continue;
      let p = off + 4;
      if ((afc & 2) !== 0) p += 1 + u8[p];
      if (p + 4 <= off + 188 && u8[p] === 0 && u8[p + 1] === 0 && u8[p + 2] === 1) {
        const sid = u8[p + 3];
        const pid = ((u8[off + 1] & 0x1f) << 8) | u8[off + 2];
        if (audioPid < 0 && sid >= 0xc0 && sid <= 0xdf) audioPid = pid;
        else if (videoPid < 0 && sid >= 0xe0 && sid <= 0xef) videoPid = pid;
        if (audioPid >= 0 && videoPid >= 0) break;
      }
    }
  }
  if (audioPid < 0) return { adts: new Uint8Array(0), audioLeadMs: 0 };

  const chunks = [];
  let total = 0;
  let firstAudioPts = null;
  let firstVideoPts = null;

  for (let off = startOffset; off + 188 <= u8.length; off += 188) {
    if (u8[off] !== 0x47) {
      const resync = findMpegTsSyncOffset(u8.subarray(off));
      if (resync < 0) break;
      off += resync - 188;
      continue;
    }
    const pid = ((u8[off + 1] & 0x1f) << 8) | u8[off + 2];
    const pusi = (u8[off + 1] & 0x40) !== 0;
    const afc = (u8[off + 3] >> 4) & 0x03;
    if ((afc & 1) === 0) continue;
    let p = off + 4;
    if ((afc & 2) !== 0) p += 1 + u8[p];
    if (p >= off + 188) continue;

    if (pid === videoPid && firstVideoPts === null && pusi && p + 14 <= off + 188 && u8[p] === 0 && u8[p + 1] === 0 && u8[p + 2] === 1) {
      firstVideoPts = readPesPts90k(u8, p, off + 188);
      continue;
    }
    if (pid !== audioPid) continue;

    if (pusi && p + 9 <= off + 188 && u8[p] === 0 && u8[p + 1] === 0 && u8[p + 2] === 1) {
      if (firstAudioPts === null) {
        firstAudioPts = readPesPts90k(u8, p, off + 188);
      }
      const pesHdrLen = u8[p + 8];
      p += 9 + pesHdrLen;
    }
    if (p < off + 188) {
      const slice = u8.subarray(p, off + 188);
      chunks.push(slice);
      total += slice.length;
    }
  }

  let audioLeadMs = 0;
  if (firstAudioPts !== null && firstVideoPts !== null) {
    const diffMs = Math.round((firstAudioPts - firstVideoPts) / 90);
    if (Math.abs(diffMs) <= 3500) {
      audioLeadMs = diffMs;
    }
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  if (out.length > 7 && !(out[0] === 0xff && (out[1] & 0xf0) === 0xf0)) {
    const scanMax = Math.min(out.length - 7, 4096);
    for (let k = 1; k < scanMax; k++) {
      if (out[k] === 0xff && (out[k + 1] & 0xf6) === 0xf0) {
        return { adts: out.subarray(k), audioLeadMs };
      }
    }
  }
  return { adts: out, audioLeadMs };
}

export function extractAdtsFromTs(u8) {
  return extractAdtsWithTimingFromTs(u8).adts;
}

async function decryptHlsSegmentIfNeeded(buf, keyInfo, seqNum, keyCache, signal) {
  if (!keyInfo || keyInfo.method !== 'AES-128' || !keyInfo.uri || !globalThis.crypto?.subtle) {
    return new Uint8Array(buf);
  }
  let cryptoKey = keyCache.get(keyInfo.uri);
  if (!cryptoKey) {
    const res = await fetch(keyInfo.uri, { signal });
    if (!res.ok) throw new Error(`HLS key HTTP ${res.status}`);
    const rawKey = await res.arrayBuffer();
    cryptoKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
    keyCache.set(keyInfo.uri, cryptoKey);
  }
  const iv = new Uint8Array(16);
  if (keyInfo.ivHex) {
    const padded = keyInfo.ivHex.padStart(32, '0').slice(-32);
    for (let i = 0; i < 16; i++) iv[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  } else {
    const dv = new DataView(iv.buffer);
    dv.setUint32(12, seqNum >>> 0, false);
  }
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, buf);
  return new Uint8Array(plain);
}

/**
 * Packs HLS media segments into crisp ~36-second audio windows with 1-segment boundary overlap (~3-5s)
 * and discontinuity boundaries so sentences crossing edges are NEVER cut off and timestamps NEVER drift!
 */
export function buildHlsAudioWindows(segments, targetWindowSec = 36) {
  const targetMs = Math.max(16, Math.min(72, targetWindowSec)) * 1000;
  const rawGroups = [];
  let curSegs = [];
  let curDur = 0;

  for (const seg of segments) {
    const hitDiscontinuity = Boolean(seg.discontinuity && curSegs.length > 0);
    if (curSegs.length > 0 && (hitDiscontinuity || curDur + seg.durationMs > targetMs + 4000)) {
      rawGroups.push({ segs: curSegs, brokeAtDiscontinuity: hitDiscontinuity });
      curSegs = [];
      curDur = 0;
    }
    curSegs.push(seg);
    curDur += seg.durationMs;
  }
  if (curSegs.length > 0) {
    rawGroups.push({ segs: curSegs, brokeAtDiscontinuity: false });
  }

  const windows = [];
  for (let i = 0; i < rawGroups.length; i++) {
    const core = rawGroups[i].segs;
    const prevGroup = i > 0 ? rawGroups[i - 1] : null;
    const canOverlap = Boolean(
      prevGroup &&
      !prevGroup.brokeAtDiscontinuity &&
      !core[0]?.discontinuity &&
      prevGroup.segs.length >= 2 &&
      (prevGroup.segs[prevGroup.segs.length - 1]?.durationMs || 0) <= 8500
    );
    const extractSegs = canOverlap ? [prevGroup.segs[prevGroup.segs.length - 1], ...core] : core;
    windows.push({
      index: i,
      startMs: extractSegs[0].startMs,
      coreStartMs: core[0].startMs,
      endMs: extractSegs[extractSegs.length - 1].endMs,
      durationMs: extractSegs[extractSegs.length - 1].endMs - extractSegs[0].startMs,
      segments: extractSegs,
    });
  }
  return windows;
}

/**
 * Surgical Gap Detector: scans existing cues across all HLS windows WITHOUT touching already-translated
 * windows, returning ONLY windows that have 0 cues OR a >18s blank hole where dialogue was dropped!
 */
export function findMissingAudioGapWindows(windows, cues) {
  if (!Array.isArray(windows) || !windows.length) return [];
  const sorted = (Array.isArray(cues) ? cues : [])
    .filter((c) => c && c.text && Number.isFinite(c.startMs))
    .sort((a, b) => a.startMs - b.startMs);

  const windowHasCues = windows.map((w) => {
    const sBound = (w.coreStartMs ?? w.startMs) + 400;
    const eBound = Math.max(sBound + 500, w.endMs - 400);
    return sorted.filter((c) => {
      const cStart = c.startMs || 0;
      const cEnd = Math.max(c.endMs || cStart + 2000, cStart + 450);
      return cEnd >= sBound && cStart <= eBound;
    });
  });

  const gaps = [];
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const coreStart = w.coreStartMs ?? w.startMs;
    const coreDur = Math.max(1000, w.endMs - coreStart);
    const inside = windowHasCues[i];

    if (!inside.length) {
      gaps.push({ win: w, reason: 'empty', maxHoleMs: coreDur });
      continue;
    }

    if (coreDur >= 20000) {
      let cursor = coreStart;
      let maxHole = 0;
      for (const c of inside) {
        const s = Math.max(coreStart, c.startMs || 0);
        const e = Math.min(w.endMs, Math.max(c.endMs || s + 2000, s + 450));
        if (s - cursor > maxHole) maxHole = s - cursor;
        if (e > cursor) cursor = e;
      }
      if (w.endMs - cursor > maxHole) maxHole = w.endMs - cursor;
      if (maxHole >= 19000) {
        gaps.push({ win: w, reason: 'partial_hole', maxHoleMs: maxHole });
      }
    }
  }
  return gaps;
}

/**
 * Downloads all .ts segments of an HLS window (4 concurrent fetches), decrypts if needed,
 * skips fake PNG/JPEG CDN headers, demuxes raw ADTS AAC frames, AND builds a per-segment
 * `{ cs, ce, vs, ve }` PTS-anchored timeline so concatenated audio maps 1:1 onto video time!
 */
export async function extractHlsWindowAdtsBase64(win, keyCache = new Map(), signal = undefined) {
  const segs = win?.segments || [];
  if (!segs.length) return { audioBase64: '', mimeType: 'audio/aac', byteLength: 0, segmentTimeline: [] };

  const outParts = new Array(segs.length);
  const outLeads = new Array(segs.length).fill(0);
  let cursor = 0;
  const workerCount = Math.min(4, segs.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < segs.length) {
        const idx = cursor++;
        const seg = segs[idx];
        const res = await fetch(seg.url, { signal });
        if (!res.ok) throw new Error(`TS segment HTTP ${res.status}`);
        const ab = await res.arrayBuffer();
        const plain = await decryptHlsSegmentIfNeeded(ab, seg.key, seg.seq, keyCache, signal);
        if (plain.length > 7 && plain[0] === 0xff && (plain[1] & 0xf0) === 0xf0) {
          outParts[idx] = plain;
          outLeads[idx] = 0;
        } else {
          const { adts, audioLeadMs } = extractAdtsWithTimingFromTs(plain);
          outParts[idx] = adts;
          outLeads[idx] = audioLeadMs;
        }
      }
    })
  );

  let totalBytes = 0;
  for (const p of outParts) if (p) totalBytes += p.length;
  if (totalBytes < 512) {
    return { audioBase64: '', mimeType: 'audio/aac', byteLength: 0, segmentTimeline: [] };
  }

  const merged = new Uint8Array(totalBytes);
  const segmentTimeline = [];
  let pos = 0;
  let concatCursorMs = 0;

  for (let idx = 0; idx < segs.length; idx++) {
    const p = outParts[idx];
    const seg = segs[idx];
    if (p && p.length) {
      merged.set(p, pos);
      pos += p.length;
      const adtsDurMs = measureAdtsDurationMs(p);
      if (adtsDurMs >= 60) {
        const lead = outLeads[idx] || 0;
        const vs = Math.max(0, seg.startMs + lead);
        const ve = Math.max(vs + 80, seg.endMs);
        segmentTimeline.push({
          cs: concatCursorMs,
          ce: concatCursorMs + adtsDurMs,
          vs,
          ve,
        });
        concatCursorMs += adtsDurMs;
      }
    }
  }

  return {
    audioBase64: uint8ToBase64(merged),
    mimeType: 'audio/aac',
    byteLength: totalBytes,
    adtsBytes: merged,
    concatDurationMs: concatCursorMs || win.durationMs,
    segmentTimeline,
  };
}

/**
 * Zero-Token Web `.SRT`-to-Audio Auto-Sync Engine:
 * Extracts a 100ms-binned speech activity envelope from an HLS ADTS window (via background
 * OfflineAudioContext — zero hardware audio interference, or pure-JS ADTS frame bitrate envelope)
 * and runs normalized cross-correlation against `.SRT` dialogue cues across `-75s .. +75s`!
 */
export async function detectSrtSyncOffsetFromAdts(adtsBytes, audioStartMs, cues, {
  minOffsetMs = -75000,
  maxOffsetMs = 75000,
} = {}) {
  if (!(adtsBytes instanceof Uint8Array) || adtsBytes.length < 4096 || !Array.isArray(cues) || cues.length < 5) {
    return null;
  }
  const BIN_MS = 100;
  let envelope = null;

  // 1. Try memory-only OfflineAudioContext voice-band (300Hz-3400Hz) speech-transient envelope
  try {
    const OfflineAC = typeof window !== 'undefined' && (window.OfflineAudioContext || window.webkitOfflineAudioContext);
    if (OfflineAC) {
      const m4a = wrapAdtsToM4aClient(adtsBytes) || adtsBytes;
      const dummy = new OfflineAC(1, 8000, 8000);
      const decoded = await dummy.decodeAudioData(m4a.slice().buffer);
      if (decoded && decoded.length > 8000) {
        const ch = decoded.getChannelData(0);
        const sr = Math.max(8000, decoded.sampleRate || 44100);
        const samplesPerBin = Math.max(16, Math.round((sr * BIN_MS) / 1000));
        const numBins = Math.floor(ch.length / samplesPerBin);
        if (numBins >= 120) {
          const env = new Float32Array(numBins);
          const hpAlpha = sr / (sr + 2 * Math.PI * 320);
          const lpAlpha = (2 * Math.PI * 3400) / (sr + 2 * Math.PI * 3400);
          let prevX = 0;
          let hpY = 0;
          let bpY = 0;
          for (let b = 0; b < numBins; b++) {
            let sumSq = 0;
            const base = b * samplesPerBin;
            for (let k = 0; k < samplesPerBin; k += 2) {
              const x = ch[base + k];
              hpY = hpAlpha * (hpY + x - prevX);
              prevX = x;
              bpY = bpY + lpAlpha * (hpY - bpY);
              sumSq += bpY * bpY;
            }
            env[b] = Math.sqrt(sumSq / Math.max(1, samplesPerBin >> 1));
          }
          envelope = env;
        }
      }
    }
  } catch {
    // Fall back to pure-JS ADTS frame bit-reservoir envelope below
  }

  // 2. Pure-JS ADTS frame payload modulation fallback (works on every browser & codec!)
  if (!envelope) {
    const bins = [];
    let pos = 0;
    let sr = 44100;
    let srLocked = false;
    let accMs = 0;
    let binIdx = 0;
    let binSum = 0;
    let binN = 0;
    while (pos + 7 <= adtsBytes.length) {
      if (adtsBytes[pos] !== 0xff || (adtsBytes[pos + 1] & 0xf6) !== 0xf0) {
        pos += 1;
        continue;
      }
      const hdr = (adtsBytes[pos + 1] & 0x01) ? 7 : 9;
      const sf = (adtsBytes[pos + 2] >> 2) & 0x0f;
      const fLen = ((adtsBytes[pos + 3] & 0x03) << 11) | (adtsBytes[pos + 4] << 3) | ((adtsBytes[pos + 5] >> 5) & 0x07);
      if (sf >= ADTS_SR_TABLE.length || fLen <= hdr || fLen > 8192 || pos + fLen > adtsBytes.length) {
        pos += 1;
        continue;
      }
      if (!srLocked) {
        sr = ADTS_SR_TABLE[sf] || 44100;
        srLocked = true;
      }
      const spf = ((adtsBytes[pos + 6] & 0x03) + 1) * 1024;
      accMs += (spf * 1000) / sr;
      binSum += Math.max(0, fLen - hdr);
      binN += 1;
      while (accMs >= (binIdx + 1) * BIN_MS) {
        bins.push(binN > 0 ? binSum / binN : 0);
        binIdx += 1;
        binSum = 0;
        binN = 0;
      }
      pos += fLen;
    }
    if (bins.length >= 120) envelope = Float32Array.from(bins);
  }

  if (!envelope || envelope.length < 120) return null;

  let meanA = 0;
  for (let i = 0; i < envelope.length; i++) meanA += envelope[i];
  meanA /= envelope.length;
  const normA = new Float32Array(envelope.length);
  let energyA = 0;
  for (let i = 0; i < envelope.length; i++) {
    const v = envelope[i] - meanA;
    normA[i] = v;
    energyA += v * v;
  }
  if (energyA < 1e-7) return null;
  const denomA = Math.sqrt(energyA);

  const minCueMs = Math.max(0, audioStartMs - maxOffsetMs - 5000);
  const maxCueMs = audioStartMs + envelope.length * BIN_MS - minOffsetMs + 5000;
  const totalMaskBins = Math.floor((maxCueMs - minCueMs) / BIN_MS) + 2;
  if (totalMaskBins < 30 || totalMaskBins > 60000) return null;

  const mask = new Float32Array(totalMaskBins).fill(-0.3);
  let activeBins = 0;
  for (const c of cues) {
    if (!c || !c.text || c.text.trim().length < 3) continue;
    const s = c.startMs || 0;
    const e = Math.max(c.endMs || s + 2000, s + 450);
    if (e < minCueMs || s > maxCueMs) continue;
    const b0 = Math.max(0, Math.min(totalMaskBins - 1, Math.floor((s - minCueMs) / BIN_MS)));
    const b1 = Math.max(b0, Math.min(totalMaskBins - 1, Math.floor((e - minCueMs) / BIN_MS)));
    for (let b = b0; b <= b1; b++) {
      if (mask[b] < 0) activeBins += 1;
      mask[b] = 1.0;
    }
  }
  if (activeBins < 20) return null;

  const minStep = Math.round(minOffsetMs / BIN_MS);
  const maxStep = Math.round(maxOffsetMs / BIN_MS);
  let bestOffsetMs = 0;
  let bestScore = -1;
  const allScores = [];

  for (let step = minStep; step <= maxStep; step++) {
    const candOff = step * BIN_MS;
    let sumM = 0;
    for (let i = 0; i < normA.length; i++) {
      const mIdx = Math.floor((audioStartMs + i * BIN_MS - candOff - minCueMs) / BIN_MS);
      sumM += mIdx >= 0 && mIdx < totalMaskBins ? mask[mIdx] : -0.3;
    }
    const meanM = sumM / normA.length;
    let dot = 0;
    let energyC = 0;
    for (let i = 0; i < normA.length; i++) {
      const mIdx = Math.floor((audioStartMs + i * BIN_MS - candOff - minCueMs) / BIN_MS);
      const mVal = (mIdx >= 0 && mIdx < totalMaskBins ? mask[mIdx] : -0.3) - meanM;
      dot += normA[i] * mVal;
      energyC += mVal * mVal;
    }
    const score = energyC > 1e-4 ? dot / (denomA * Math.sqrt(energyC)) : 0;
    allScores.push({ candOff, score });
    if (score > bestScore) {
      bestScore = score;
      bestOffsetMs = candOff;
    }
  }

  if (bestScore < 0.28 || !allScores.length) return null;
  let secondPeak = 0;
  for (const item of allScores) {
    if (Math.abs(item.candOff - bestOffsetMs) >= 2200 && item.score > secondPeak) {
      secondPeak = item.score;
    }
  }
  const margin = bestScore - secondPeak;
  if (margin < 0.11) return null;
  return { offsetMs: bestOffsetMs, confidence: Math.min(0.98, Math.max(0.32, bestScore)), score: bestScore };
}

/* ==================== #4 EXPORT TRANSLATED CUES TO STANDARD .SRT ==================== */
function formatSrtTimestamp(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const hrs = Math.floor(safe / 3600000);
  const mins = Math.floor((safe % 3600000) / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const rem = safe % 1000;
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  return `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)},${pad3(rem)}`;
}

export function exportCuesToSrt(cues) {
  if (!Array.isArray(cues) || !cues.length) return '';
  return cues
    .filter((c) => c && c.text)
    .map((c, idx) => {
      const s = formatSrtTimestamp(c.startMs);
      const e = formatSrtTimestamp(Math.max(c.endMs || c.startMs + 2200, c.startMs + 450));
      return `${idx + 1}\r\n${s} --> ${e}\r\n${String(c.text).trim()}`;
    })
    .join('\r\n\r\n') + '\r\n';
}

export function downloadSrtFile(cues, filename = 'chillfilm-sub.srt') {
  const srtText = exportCuesToSrt(cues);
  if (!srtText) return false;
  const blob = new Blob(['\uFEFF' + srtText], { type: 'application/x-subrip;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.srt') ? filename : `${filename}.srt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return true;
}
