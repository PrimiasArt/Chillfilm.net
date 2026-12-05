/**
 * Multi-Source Global Cinema Connectors (All 100% filtered by Hard SFW Guard):
 * 1. KKPhim / PhimAPI v3 (36 countries, direct 1080p HLS .m3u8)
 * 2. Internet Archive Global Cinema (29,600+ legal international films, direct .mp4 + .SRT/.VTT)
 * 3. Public Clean Movie Live Channels (iptv-org SFW Movies)
 * 4. Dynamic Admin Sources stored in Neon Postgres:
 *    - PHIMAPI_JSON (PhimAPI / OPhim / KKPhim compatible REST APIs)
 *    - MACCMS_JSON (MacCMS v10 `api.php/provide/vod/?ac=detail` — huge multi-country Asian/Global ecosystem)
 *    - M3U_PLAYLIST (Global M3U/M3U8 cinema playlists)
 *    - CUSTOM_JSON (Simple `{ items: [...] }` catalog feeds)
 */

import { ensureSchema, getSql, getVaultConfigValue, setVaultConfigValue } from './db.js';
import { filterSafeMovies, isBlockedCategoryTag, isBlockedContent, isSafeSourceUrl } from './safety.js';

export const PHIM_API = 'https://phimapi.com';
export const PHIM_CDN = 'https://phimimg.com';

export const GLOBAL_COUNTRIES = [
  { slug: 'au-my', name: 'US / UK & Hollywood', flag: '🇺🇸' },
  { slug: 'han-quoc', name: 'South Korea', flag: '🇰🇷' },
  { slug: 'trung-quoc', name: 'China', flag: '🇨🇳' },
  { slug: 'nhat-ban', name: 'Japan', flag: '🇯🇵' },
  { slug: 'thai-lan', name: 'Thailand', flag: '🇹🇭' },
  { slug: 'anh', name: 'United Kingdom', flag: '🇬🇧' },
  { slug: 'an-do', name: 'India (Bollywood)', flag: '🇮🇳' },
  { slug: 'phap', name: 'France', flag: '🇫🇷' },
  { slug: 'duc', name: 'Germany', flag: '🇩🇪' },
  { slug: 'tay-ban-nha', name: 'Spain', flag: '🇪🇸' },
  { slug: 'y', name: 'Italy', flag: '🇮🇹' },
  { slug: 'nga', name: 'Russia', flag: '🇷🇺' },
  { slug: 'tho-nhi-ky', name: 'Turkey', flag: '🇹🇷' },
  { slug: 'dai-loan', name: 'Taiwan', flag: '🇹🇼' },
  { slug: 'hong-kong', name: 'Hong Kong', flag: '🇭🇰' },
  { slug: 'canada', name: 'Canada', flag: '🇨🇦' },
  { slug: 'uc', name: 'Australia', flag: '🇦🇺' },
  { slug: 'brazil', name: 'Brazil', flag: '🇧🇷' },
  { slug: 'mexico', name: 'Mexico', flag: '🇲🇽' },
  { slug: 'indonesia', name: 'Indonesia', flag: '🇮🇩' },
  { slug: 'philippines', name: 'Philippines', flag: '🇵🇭' },
  { slug: 'malaysia', name: 'Malaysia', flag: '🇲🇾' },
  { slug: 'singapore', name: 'Singapore', flag: '🇸🇬' },
  { slug: 'viet-nam', name: 'Vietnam', flag: '🇻🇳' },
  { slug: 'ba-lan', name: 'Poland', flag: '🇵🇱' },
  { slug: 'ha-lan', name: 'Netherlands', flag: '🇳🇱' },
  { slug: 'na-uy', name: 'Norway', flag: '🇳🇴' },
  { slug: 'thuy-dien', name: 'Sweden', flag: '🇸🇪' },
  { slug: 'dan-mach', name: 'Denmark', flag: '🇩🇰' },
  { slug: 'bo-dao-nha', name: 'Portugal', flag: '🇵🇹' },
  { slug: 'argentina', name: 'Argentina', flag: '🇦🇷' },
  { slug: 'colombia', name: 'Colombia', flag: '🇨🇴' },
  { slug: 'nam-phi', name: 'South Africa', flag: '🇿🇦' },
  { slug: 'chau-phi', name: 'Africa', flag: '🌍' },
  { slug: 'uae', name: 'Middle East / UAE', flag: '🇦🇪' },
  { slug: 'quoc-gia-khac', name: 'Other Countries', flag: '🌐' },
];

export function normalizeImage(url, cdn = PHIM_CDN) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (s.startsWith('http://') || s.startsWith('https://')) return s;
  if (s.startsWith('//')) return `https:${s}`;
  return `${cdn.replace(/\/+$/, '')}/${s.replace(/^\/+/, '')}`;
}

export function stripHtml(raw) {
  return String(raw || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export async function fetchTextSafe(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'ChillFilm-NKI/3.3 (+https://chillfilm.vercel.app)' },
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJsonSafe(url, timeoutMs = 8000) {
  const txt = await fetchTextSafe(url, timeoutMs);
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

export async function getCustomBlockedTerms() {
  try {
    const raw = await getVaultConfigValue('blocked_terms');
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((s) => String(s || '').trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export async function setCustomBlockedTerms(terms) {
  const clean = [...new Set((Array.isArray(terms) ? terms : []).map((s) => String(s || '').trim()).filter((s) => s.length >= 2))].slice(0, 200);
  await setVaultConfigValue('blocked_terms', clean.length ? JSON.stringify(clean) : '');
  return clean;
}

let _dynamicSourcesCache = null; // { all, expiresAt }
const SOURCES_CACHE_TTL_MS = 60_000;

export function invalidateDynamicSourcesCache() {
  _dynamicSourcesCache = null;
}

export async function listDynamicSources({ onlyEnabled = true, skipOffline = false, bypassCache = false } = {}) {
  try {
    let allMapped = null;
    if (!bypassCache && _dynamicSourcesCache && _dynamicSourcesCache.expiresAt > Date.now()) {
      allMapped = _dynamicSourcesCache.all;
    } else {
      await ensureSchema();
      const sql = getSql();
      const rows = await sql`
        SELECT id, name, source_type, base_url, country_hint, enabled, priority, created_at,
               is_builtin, last_checked_at, last_status, last_latency_ms, last_error,
               consecutive_failures, items_crawled, total_remote
        FROM nki_sources
        ORDER BY priority ASC, created_at DESC
        LIMIT 60
      `;
      allMapped = rows.map((r) => ({
        id: r.id,
        name: r.name,
        sourceType: r.source_type,
        baseUrl: r.base_url,
        countryHint: r.country_hint,
        enabled: Boolean(r.enabled),
        priority: Number(r.priority || 50),
        createdAt: Number(r.created_at || 0),
        isBuiltin: Boolean(r.is_builtin),
        lastCheckedAt: Number(r.last_checked_at || 0),
        lastStatus: String(r.last_status || 'PENDING'),
        lastLatencyMs: Number(r.last_latency_ms || 0),
        lastError: String(r.last_error || ''),
        consecutiveFailures: Number(r.consecutive_failures || 0),
        itemsCrawled: Number(r.items_crawled || 0),
        totalRemote: Number(r.total_remote || 0),
      }));
      _dynamicSourcesCache = { all: allMapped, expiresAt: Date.now() + SOURCES_CACHE_TTL_MS };
    }
    let out = onlyEnabled ? allMapped.filter((s) => s.enabled) : allMapped;
    if (skipOffline) {
      out = out.filter((s) => s.consecutiveFailures < 3 && s.lastStatus !== 'OFFLINE');
    }
    return out;
  } catch {
    return [];
  }
}

/* ==================== TITLE CLEANUP HELPERS ==================== */
const RE_VI_DIACRITICS = /[àáảãạăắằẳẵặâấầẩẫậđèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵ]/i;
const RE_HANZI = /[\u4e00-\u9fff]/;
const RE_HANGUL = /[\uac00-\ud7af]/;
const RE_KANA = /[\u3040-\u30ff]/;
const RE_THAI = /[\u0e00-\u0e7f]/;

export function isLikelyMacCmsPinyinSlug(str) {
  const s = String(str || '').trim();
  if (!s) return true;
  // MacCMS vod_en is typically lowercase concatenated pinyin+digits without spaces, e.g. "qingzhihuaqizhisen" or "xiangcundujia2"
  if (!/\s/.test(s) && /^[a-z0-9_-]+$/.test(s) && s.length >= 6) return true;
  if (/^[\s,./_-]+$/.test(s)) return true;
  return false;
}

export function cleanLocalizedViTitle(rawVi, rawOrigin) {
  let vi = String(rawVi || '').trim();
  const orig = String(rawOrigin || '').trim();
  if (!vi) return '';
  if (orig && vi.length > orig.length + 2) {
    const escaped = orig.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    vi = vi.replace(new RegExp(`\\s*\\(\\s*${escaped}\\s*\\)\\s*$`, 'i'), '').trim();
  }
  return vi || String(rawVi || '').trim();
}

export function extractMacCmsOriginalTitle(v, normalizedCountries = []) {
  const vodName = String(v?.vod_name || '').trim();
  const rawSub = String(v?.vod_sub || '').trim();
  const rawEn = String(v?.vod_en || '').trim();
  const areaStr = normalizedCountries.join(' ').toLowerCase();

  // Chinese / HK / TW productions: the Chinese vod_name IS the authentic original title
  if (/(china|hong kong|taiwan)/i.test(areaStr) && RE_HANZI.test(vodName)) {
    return vodName;
  }

  const subAliases = rawSub
    .split(/\s*[/|,;、]\s*/)
    .map((s) => s.trim())
    .filter((s) => s && s.length >= 2 && s.length <= 120);

  if (areaStr.includes('korea')) {
    const kr = subAliases.find((a) => RE_HANGUL.test(a));
    if (kr) return kr;
  }
  if (areaStr.includes('japan')) {
    const jp = subAliases.find((a) => RE_KANA.test(a));
    if (jp) return jp;
  }
  if (areaStr.includes('thailand')) {
    const th = subAliases.find((a) => RE_THAI.test(a));
    if (th) return th;
  }
  // International / English alias without Chinese characters
  const latinAlias = subAliases.find((a) => /[A-Za-z]{2,}/.test(a) && !RE_HANZI.test(a) && !isLikelyMacCmsPinyinSlug(a));
  if (latinAlias) return latinAlias;

  // Accept vod_en ONLY if it is a genuine spaced or properly capitalized title (never a lowercase pinyin slug)
  if (rawEn && !RE_HANZI.test(rawEn) && !isLikelyMacCmsPinyinSlug(rawEn) && (/\s/.test(rawEn) || /^[A-Z][a-zA-Z0-9:' -]{1,50}$/.test(rawEn))) {
    return rawEn;
  }

  return vodName;
}

/* ==================== 1. KKPHIM / PHIMAPI COMPATIBLE PARSER ==================== */
export function mapPhimItem(m, { cdnDomain = PHIM_CDN, source = 'phimapi', sourceId = '', sourceName = 'KKPhim' } = {}) {
  if (!m || !m.slug || !m.name) return null;
  const categories = Array.isArray(m.category)
    ? m.category.map((c) => c?.name).filter(Boolean).slice(0, 3)
    : [];
  const countries = Array.isArray(m.country)
    ? m.country.map((c) => c?.name).filter(Boolean).slice(0, 2)
    : [];
  const voteAvg = Number(m.tmdb?.vote_average || m.imdb?.vote_average || 0);
  const yearNum = Number(m.year || 0);
  const rawName = String(m.name).trim();
  const rawOrig = String(m.origin_name || '').trim();
  const cleanVi = cleanLocalizedViTitle(rawName, rawOrig);
  const isVnMovie = countries.some((c) => /việt nam|vietnam/i.test(c));
  const origTitle = isVnMovie ? (cleanVi || rawOrig) : (rawOrig || cleanVi);
  return {
    slug: String(m.slug).trim(),
    source,
    sourceId,
    sourceName,
    name: cleanVi || rawName,
    nameVi: cleanVi || (RE_VI_DIACRITICS.test(rawName) ? rawName : ''),
    nameEn: !isVnMovie && rawOrig && !RE_VI_DIACRITICS.test(rawOrig) && !RE_HANZI.test(rawOrig) ? rawOrig : '',
    origin_name: origTitle,
    type: String(m.type || '').trim(),
    year: yearNum ? String(yearNum) : '',
    quality: String(m.quality || 'FHD').trim(),
    lang: String(m.lang || '').trim(),
    time: String(m.time || '').trim(),
    episode_current: String(m.episode_current || '').trim(),
    poster: normalizeImage(m.poster_url || m.thumb_url, cdnDomain),
    backdrop: normalizeImage(m.thumb_url || m.poster_url, cdnDomain),
    genres: categories,
    countries,
    imdbId: String(m.imdb?.id || '').startsWith('tt') ? String(m.imdb.id) : '',
    tmdbScore: Number.isFinite(voteAvg) && voteAvg > 0 ? Math.round(voteAvg * 10) / 10 : 0,
    modifiedAt: m.modified?.time || m.modified || '',
    content: '',
  };
}

export async function fetchPhimApiList(url, blockedTerms = [], opts = {}) {
  const json = await fetchJsonSafe(url, opts.timeoutMs || 6500);
  if (!json) return [];
  const cdn = json?.data?.APP_DOMAIN_CDN_IMAGE || opts.cdnDomain || PHIM_CDN;
  const raw = json?.items || json?.data?.items || [];
  const mapped = raw.map((item) => mapPhimItem(item, { ...opts, cdnDomain: cdn })).filter(Boolean);
  return filterSafeMovies(mapped, blockedTerms);
}

/* ==================== 2. INTERNET ARCHIVE GLOBAL CINEMA (29,600+ LEGAL FILMS) ==================== */
export async function fetchArchiveCinema({ query = '', country = '', page = 1, rows = 20, blockedTerms = [] } = {}) {
  const countryTerms = {
    'au-my': '(subject:american OR language:eng)',
    anh: '(subject:british OR subject:england OR subject:uk)',
    phap: '(subject:french OR language:fre OR language:fra)',
    y: '(subject:italian OR language:ita)',
    duc: '(subject:german OR language:ger OR language:deu)',
    'tay-ban-nha': '(subject:spanish OR language:spa)',
    'nhat-ban': '(subject:japanese OR subject:japan OR language:jpn)',
    'han-quoc': '(subject:korean OR subject:korea OR language:kor)',
    'trung-quoc': '(subject:chinese OR subject:"hong kong" OR language:chi)',
    'an-do': '(subject:indian OR subject:bollywood OR subject:hindi OR language:hin)',
    'thai-lan': '(subject:thai OR subject:thailand OR language:tha)',
    nga: '(subject:russian OR subject:soviet OR language:rus)',
  };

  let qParts = [
    'collection:(feature_films OR world_cinema OR sci_fi_thriller_films OR comedy_films OR Film_Noir OR classic_tv OR animationandcartoons OR silent_films OR opensource_movies)',
    'mediatype:movies',
  ];
  if (query && query.trim()) {
    const safeQ = query.trim().replace(/["'()]/g, ' ');
    qParts.push(`(title:(${safeQ}) OR description:(${safeQ}))`);
  }
  if (country && countryTerms[country]) {
    qParts.push(countryTerms[country]);
  }
  qParts.push('-subject:(adult OR erotic OR porn OR xxx OR sex)');

  const qStr = encodeURIComponent(qParts.join(' AND '));
  const sort = query ? 'downloads desc' : 'week desc';
  const url = `https://archive.org/advancedsearch.php?q=${qStr}&fl[]=identifier,title,year,description,subject&sort[]=${encodeURIComponent(sort)}&rows=${rows}&page=${Math.max(1, page)}&output=json`;
  const json = await fetchJsonSafe(url, 8000);
  const docs = json?.response?.docs || [];

  const mapped = docs
    .filter((d) => d && d.identifier && d.title)
    .map((d) => {
      const id = String(d.identifier).trim();
      const subjects = Array.isArray(d.subject)
        ? d.subject.map(String)
        : d.subject
          ? [String(d.subject)]
          : [];
      const thumb = `https://archive.org/services/img/${encodeURIComponent(id)}`;
      const rawTitle = String(d.title).trim();
      return {
        slug: id,
        source: 'archive',
        sourceId: 'archive_builtin',
        sourceName: 'Internet Archive',
        name: rawTitle,
        origin_name: rawTitle,
        type: 'single',
        year: d.year ? String(d.year).slice(0, 4) : '',
        quality: 'HD • Free',
        episode_current: 'Full',
        poster: thumb,
        backdrop: thumb,
        genres: subjects.filter((s) => s.length <= 24).slice(0, 3),
        countries: ['Global'],
        imdbId: '',
        tmdbScore: 0,
        content: stripHtml(Array.isArray(d.description) ? d.description[0] : d.description || '').slice(0, 240),
      };
    });

  return filterSafeMovies(mapped, blockedTerms);
}

export async function resolveArchiveDetail(identifier, blockedTerms = []) {
  const cleanId = String(identifier || '').trim();
  if (!cleanId) return null;
  const meta = await fetchJsonSafe(`https://archive.org/metadata/${encodeURIComponent(cleanId)}`, 8500);
  if (!meta || !meta.metadata) return null;

  const md = meta.metadata;
  const subjects = Array.isArray(md.subject) ? md.subject.map(String) : md.subject ? [String(md.subject)] : [];
  const candidate = {
    slug: cleanId,
    name: String(md.title || cleanId).trim(),
    origin_name: String(md.title || cleanId).trim(),
    genres: subjects,
    content: stripHtml(Array.isArray(md.description) ? md.description[0] : md.description || ''),
  };
  if (isBlockedContent(candidate, blockedTerms)) {
    return { blocked: true };
  }

  const files = Array.isArray(meta.files) ? meta.files : [];
  const mp4Files = files
    .filter((f) => f && typeof f.name === 'string' && /\.mp4$/i.test(f.name) && !/\.ia\.mp4$/i.test(f.name) && Number(f.size || 0) > 2_000_000)
    .sort((a, b) => Number(b.size || 0) - Number(a.size || 0));
  const fallbackMp4 = mp4Files.length
    ? mp4Files
    : files.filter((f) => f && typeof f.name === 'string' && /\.mp4$/i.test(f.name));

  const subFiles = files
    .filter((f) => f && typeof f.name === 'string' && /\.(srt|vtt)$/i.test(f.name))
    .slice(0, 6)
    .map((f, idx) => ({
      id: `arch_sub_${idx}`,
      label: f.name,
      langCode: 'en',
      url: `https://archive.org/download/${encodeURIComponent(cleanId)}/${encodeURI(f.name)}`,
    }));

  const episodes = fallbackMp4.slice(0, 8).map((f, idx) => ({
    name: fallbackMp4.length === 1 ? 'Full' : `Part ${idx + 1}`,
    slug: fallbackMp4.length === 1 ? 'full' : `tap-${idx + 1}`,
    link_m3u8: `https://archive.org/download/${encodeURIComponent(cleanId)}/${encodeURI(f.name)}`,
    subtitles: subFiles,
  }));

  const thumb = `https://archive.org/services/img/${encodeURIComponent(cleanId)}`;
  return {
    slug: cleanId,
    source: 'archive',
    name: candidate.name,
    origin_name: candidate.origin_name,
    year: md.year ? String(md.year).slice(0, 4) : '',
    quality: 'HD • Archive',
    time: String(md.runtime || ''),
    content: candidate.content,
    imdbId: '',
    type: episodes.length > 1 ? 'series' : 'single',
    poster: thumb,
    backdrop: thumb,
    servers: episodes.length ? [{ server_name: 'Internet Archive Direct', episodes }] : [],
  };
}

/* ==================== 3. MACCMS v10 JSON CONNECTOR (ASIAN & GLOBAL VOD ECOSYSTEM) ==================== */
const MACCMS_AREA_MAP = {
  '美国': 'US',
  '英国': 'UK',
  '韩国': 'South Korea',
  '日本': 'Japan',
  '泰国': 'Thailand',
  '中国大陆': 'China',
  '大陆': 'China',
  '内地': 'China',
  '中国香港': 'Hong Kong',
  '香港': 'Hong Kong',
  '中国台湾': 'Taiwan',
  '台湾': 'Taiwan',
  '法国': 'France',
  '德国': 'Germany',
  '意大利': 'Italy',
  '西班牙': 'Spain',
  '印度': 'India',
  '加拿大': 'Canada',
  '澳大利亚': 'Australia',
  '俄罗斯': 'Russia',
  '波兰': 'Poland',
  '瑞典': 'Sweden',
  '挪威': 'Norway',
  '丹麦': 'Denmark',
  '巴西': 'Brazil',
  '墨西哥': 'Mexico',
  '土耳其': 'Turkey',
  '新加坡': 'Singapore',
  '马来西亚': 'Malaysia',
  '越南': 'Vietnam',
  '欧美': 'US / Europe',
  '其他': 'Global',
};

const MACCMS_GENRE_MAP = {
  '动作片': 'Action',
  '喜剧片': 'Comedy',
  '爱情片': 'Romance',
  '科幻片': 'Sci-Fi',
  '恐怖片': 'Horror',
  '剧情片': 'Drama',
  '战争片': 'War',
  '犯罪片': 'Crime',
  '悬疑片': 'Mystery',
  '惊悚片': 'Thriller',
  '纪录片': 'Documentary',
  '记录片': 'Documentary',
  '动画电影': 'Animated Film',
  '动漫电影': 'Animated Film',
  '日韩动漫': 'Anime',
  '国产动漫': 'Animation',
  '欧美动漫': 'Animation',
  '韩国剧': 'K-Drama',
  '韩剧': 'K-Drama',
  '日本剧': 'J-Drama',
  '日剧': 'J-Drama',
  '欧美剧': 'Western Series',
  '泰国剧': 'Thai Drama',
  '泰剧': 'Thai Drama',
  '国产剧': 'C-Drama',
  '香港剧': 'HK Drama',
  '台湾剧': 'TW Drama',
  '海外剧': 'Global Series',
};

function normalizeMacCmsArea(raw, fallback = 'Global') {
  const parts = String(raw || '')
    .split(/[/,、\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const mapped = parts.map((p) => MACCMS_AREA_MAP[p] || p);
  const unique = [...new Set(mapped)].slice(0, 2);
  return unique.length ? unique : [fallback || 'Global'];
}

function normalizeMacCmsGenres(typeName, vodClass) {
  const rawList = [typeName, ...(String(vodClass || '').split(/[,/]/))]
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const mapped = rawList.map((g) => MACCMS_GENRE_MAP[g] || g);
  return [...new Set(mapped)].slice(0, 3);
}

export async function fetchMacCmsSourceWithStats(source, { query = '', page = 1, blockedTerms = [], timeoutMs = 8500 } = {}) {
  if (!isSafeSourceUrl(source.baseUrl)) {
    return { ok: false, items: [], rawCount: 0, blockedCount: 0, totalRemote: 0, error: 'Blocked URL' };
  }
  const sep = source.baseUrl.includes('?') ? '&' : '?';
  const qParam = query ? `&wd=${encodeURIComponent(query.trim())}` : '';
  const url = `${source.baseUrl}${sep}ac=detail&pg=${Math.max(1, page)}${qParam}`;
  const json = await fetchJsonSafe(url, timeoutMs);
  if (!json || !Array.isArray(json.list)) {
    return { ok: false, items: [], rawCount: 0, blockedCount: 0, totalRemote: 0, error: 'Invalid JSON / timeout' };
  }
  const list = json.list;
  const totalRemote = Number(json.total || 0) || 0;

  const mapped = list
    .filter((v) => v && v.vod_id && v.vod_name && String(v.vod_play_url || '').includes('.m3u8'))
    .map((v) => {
      const vodName = String(v.vod_name || '').trim();
      const countries = normalizeMacCmsArea(v.vod_area, source.countryHint);
      const originLabel = extractMacCmsOriginalTitle(v, countries);
      const remarks = String(v.vod_remarks || '').trim();
      const isSingle = /hd|tc|ts|bd|1080|4k|正片|full|完结电影/i.test(remarks) || String(v.type_name || '').includes('片');
      return {
        slug: String(v.vod_id),
        source: 'maccms',
        sourceId: source.id,
        sourceName: source.name,
        name: vodName,
        nameZh: RE_HANZI.test(vodName) ? vodName : '',
        origin_name: originLabel || vodName,
        type: isSingle ? 'single' : 'series',
        year: String(v.vod_year || '').trim().slice(0, 4),
        quality: (remarks || 'HD').slice(0, 18),
        episode_current: remarks.slice(0, 20),
        poster: normalizeImage(v.vod_pic || '', source.baseUrl),
        backdrop: normalizeImage(v.vod_pic_slide || v.vod_pic || '', source.baseUrl),
        genres: normalizeMacCmsGenres(v.type_name, v.vod_class),
        // Preserve raw Chinese type_name for Hard VN-Safe anti-porn inspection!
        type_name: String(v.type_name || ''),
        category: [v.type_name, ...(String(v.vod_class || '').split(','))].filter(Boolean),
        countries,
        imdbId: '',
        tmdbScore: Number(v.vod_douban_score || v.vod_score || 0) || 0,
        content: stripHtml(v.vod_content || v.vod_blurb || '').slice(0, 260),
      };
    });

  const safe = filterSafeMovies(mapped, blockedTerms).map(({ type_name, category, ...pub }) => pub);
  return {
    ok: true,
    items: safe,
    rawCount: mapped.length,
    blockedCount: Math.max(0, mapped.length - safe.length),
    totalRemote,
    error: '',
  };
}

export async function fetchMacCmsSource(source, { query = '', page = 1, blockedTerms = [] } = {}) {
  const res = await fetchMacCmsSourceWithStats(source, { query, page, blockedTerms });
  return res.items;
}

export async function resolveMacCmsDetail(source, vodId, blockedTerms = []) {
  if (!source || !isSafeSourceUrl(source.baseUrl)) return null;
  const sep = source.baseUrl.includes('?') ? '&' : '?';
  const url = `${source.baseUrl}${sep}ac=detail&ids=${encodeURIComponent(vodId)}`;
  const json = await fetchJsonSafe(url, 8500);
  const v = Array.isArray(json?.list) ? json.list[0] : null;
  if (!v) return null;

  const normCountries = normalizeMacCmsArea(v.vod_area, source.countryHint);
  const cleanOrig = extractMacCmsOriginalTitle(v, normCountries);
  const checkObj = {
    slug: String(v.vod_id || vodId),
    name: String(v.vod_name || '').trim(),
    origin_name: cleanOrig,
    type_name: String(v.type_name || ''),
    genres: [v.type_name, ...(String(v.vod_class || '').split(','))].filter(Boolean),
    content: stripHtml(v.vod_content || v.vod_blurb || ''),
  };
  if (isBlockedContent(checkObj, blockedTerms)) return { blocked: true };

  const playFroms = String(v.vod_play_from || 'Server 1').split('$$$');
  const playUrlGroups = String(v.vod_play_url || '').split('$$$');
  const servers = [];
  for (let i = 0; i < playUrlGroups.length; i++) {
    const groupStr = playUrlGroups[i] || '';
    const eps = [];
    for (const entry of groupStr.split('#')) {
      const parts = entry.split('$');
      const link = (parts.length >= 2 ? parts[1] : parts[0] || '').trim();
      const epName = (parts.length >= 2 ? parts[0] : `Ep ${eps.length + 1}`).trim();
      if (link.startsWith('http') && (link.includes('.m3u8') || link.includes('.mp4'))) {
        eps.push({ name: epName || `Ep ${eps.length + 1}`, slug: `tap-${eps.length + 1}`, link_m3u8: link });
      }
    }
    if (eps.length) {
      servers.push({ server_name: playFroms[i] || `${source.name} #${i + 1}`, episodes: eps });
    }
  }

  const parsePeople = (raw) =>
    String(raw || '')
      .split(/[,，、/|]+/)
      .map((x) => x.trim())
      .filter((x) => x && x.length <= 60 && !/^unknown|n\/a|đang cập nhật$/i.test(x))
      .slice(0, 12);

  return {
    slug: String(v.vod_id || vodId),
    source: 'maccms',
    sourceId: source.id,
    name: checkObj.name,
    nameZh: RE_HANZI.test(checkObj.name) ? checkObj.name : '',
    origin_name: checkObj.origin_name,
    year: String(v.vod_year || ''),
    quality: String(v.vod_remarks || 'HD'),
    episode_current: String(v.vod_remarks || (servers[0]?.episodes?.length ? `Tập ${servers[0].episodes.length}` : 'HD')),
    time: String(v.vod_duration || ''),
    content: checkObj.content,
    imdbId: '',
    tmdbScore: Number(v.vod_douban_score || v.vod_score || 0) || 0,
    genres: checkObj.genres.slice(0, 5),
    countries: String(v.vod_area || '').split(/[,，/]+/).map((s) => s.trim()).filter(Boolean).slice(0, 3),
    actors: parsePeople(v.vod_actor),
    directors: parsePeople(v.vod_director),
    trailerUrl: '',
    type: servers[0]?.episodes?.length > 1 ? 'series' : 'single',
    poster: normalizeImage(v.vod_pic || '', source.baseUrl),
    backdrop: normalizeImage(v.vod_pic_slide || v.vod_pic || '', source.baseUrl),
    servers,
  };
}

/* ==================== 4. M3U8 CLEAN MOVIE PLAYLIST CONNECTOR ==================== */
export async function fetchM3uCinemaList(m3uUrl, { sourceId = 'iptv_movies', sourceName = 'Live Cinema', limit = 24, query = '', blockedTerms = [] } = {}) {
  if (!isSafeSourceUrl(m3uUrl)) return [];
  const raw = await fetchTextSafe(m3uUrl, 8500);
  if (!raw) return [];
  const lines = raw.split(/\r?\n/);
  const items = [];
  const qLower = query.trim().toLowerCase();
  let meta = null;

  for (const lineRaw of lines) {
    const line = lineRaw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const logoMatch = line.match(/tvg-logo="([^"]*)"/i);
      const groupMatch = line.match(/group-title="([^"]*)"/i);
      const commaIdx = line.lastIndexOf(',');
      const title = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : 'Movie Channel';
      meta = {
        title,
        logo: logoMatch ? logoMatch[1] : '',
        group: groupMatch ? groupMatch[1] : 'Movies',
      };
    } else if (!line.startsWith('#') && /^https?:\/\//i.test(line) && meta) {
      const grp = meta.group || 'Movies';
      if (!isBlockedCategoryTag(grp)) {
        if (!qLower || meta.title.toLowerCase().includes(qLower) || grp.toLowerCase().includes(qLower)) {
          items.push({
            slug: `m3u_${Buffer.from(line).toString('base64url').slice(0, 48)}`,
            source: 'direct',
            sourceId,
            sourceName,
            streamUrl: line,
            name: meta.title,
            origin_name: meta.title,
            type: 'live',
            year: 'LIVE',
            quality: 'LIVE',
            episode_current: 'LIVE',
            poster: meta.logo || '',
            backdrop: meta.logo || '',
            genres: [grp],
            groupTitle: grp,
            countries: ['Global'],
            imdbId: '',
            tmdbScore: 0,
            content: `Live public cinema channel (${grp})`,
          });
        }
      }
      meta = null;
      if (items.length >= limit) break;
    }
  }
  return filterSafeMovies(items, blockedTerms);
}

/* ==================== 5. NGUONC CINEMA CONNECTOR & WIKIMEDIA PUBLIC CINEMA ==================== */
export const NGUONC_BASE = 'https://phim.nguonc.com/api';

export function mapNguonCItem(m, { sourceId = 'builtin_nguonc', sourceName = 'NguonC Cinema' } = {}) {
  if (!m || !m.slug || !(m.name || m.original_name)) return null;
  const rawVi = String(m.name || '').trim();
  const rawOrig = String(m.original_name || m.origin_name || '').trim();
  const cleanVi = cleanLocalizedViTitle(rawVi, rawOrig);
  const orig = rawOrig || cleanVi;
  const epCur = String(m.current_episode || '').trim();
  const totalEps = Number(m.total_episodes || 0);
  const isSingle = totalEps === 1 || /full/i.test(epCur);
  return {
    slug: String(m.slug).trim(),
    source: 'nguonc',
    sourceId,
    sourceName,
    name: cleanVi || rawVi || orig,
    nameVi: cleanVi || rawVi,
    nameEn: rawOrig && !RE_VI_DIACRITICS.test(rawOrig) && !RE_HANZI.test(rawOrig) ? rawOrig : '',
    origin_name: orig,
    type: isSingle ? 'single' : 'series',
    year: m.year ? String(m.year).slice(0, 4) : '',
    quality: String(m.quality || 'HD').trim(),
    time: String(m.time || '').trim(),
    episode_current: epCur,
    poster: normalizeImage(m.poster_url || m.thumb_url || '', 'https://phim.nguonc.com'),
    backdrop: normalizeImage(m.thumb_url || m.poster_url || '', 'https://phim.nguonc.com'),
    genres: [],
    countries: ['Global'],
    imdbId: '',
    tmdbScore: 0,
    content: stripHtml(m.description || '').slice(0, 260),
  };
}

export async function fetchNguonCList({
  baseUrl = NGUONC_BASE,
  sourceId = 'builtin_nguonc',
  sourceName = 'NguonC Cinema',
  query = '',
  country = '',
  category = '',
  page = 1,
  blockedTerms = [],
  timeoutMs = 6500,
} = {}) {
  const base = String(baseUrl || NGUONC_BASE).replace(/\/+$/, '');
  const pg = Math.max(1, page);
  let url = `${base}/films/phim-moi-cap-nhat?page=${pg}`;
  if (query && query.trim()) {
    url = `${base}/films/search?keyword=${encodeURIComponent(query.trim())}&page=${pg}`;
  } else if (country) {
    url = `${base}/films/quoc-gia/${encodeURIComponent(country)}?page=${pg}`;
  } else if (category && ['phim-le', 'phim-bo', 'hoat-hinh', 'tv-shows'].includes(category)) {
    url = `${base}/films/danh-sach/${encodeURIComponent(category)}?page=${pg}`;
  }
  const json = await fetchJsonSafe(url, timeoutMs);
  const raw = Array.isArray(json?.items) ? json.items : [];
  const mapped = raw.map((it) => mapNguonCItem(it, { sourceId, sourceName })).filter(Boolean);
  return filterSafeMovies(mapped, blockedTerms);
}

export async function resolveNguonCDetail(slug, { baseUrl = NGUONC_BASE, sourceId = 'builtin_nguonc', blockedTerms = [] } = {}) {
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug) return null;
  const base = String(baseUrl || NGUONC_BASE).replace(/\/+$/, '');
  const json = await fetchJsonSafe(`${base}/film/${encodeURIComponent(cleanSlug)}`, 6500);
  const m = json?.movie;
  if (!m || (!m.name && !m.slug)) return null;

  const catGroups = m.category && typeof m.category === 'object' ? Object.values(m.category) : [];
  const genres = [];
  const countries = [];
  let yearFromCat = '';
  for (const grp of catGroups) {
    const gName = String(grp?.group?.name || '').toLowerCase();
    const list = Array.isArray(grp?.list) ? grp.list.map((x) => String(x?.name || '').trim()).filter(Boolean) : [];
    if (gName.includes('quốc gia')) countries.push(...list);
    else if (gName.includes('năm')) yearFromCat = list[0] || yearFromCat;
    else if (gName.includes('thể loại')) genres.push(...list);
  }

  const rawVi = String(m.name || cleanSlug).trim();
  const rawOrig = String(m.original_name || '').trim();
  const cleanVi = cleanLocalizedViTitle(rawVi, rawOrig);

  const checkObj = {
    slug: m.slug || cleanSlug,
    name: cleanVi || rawVi,
    origin_name: rawOrig || cleanVi,
    genres,
    content: stripHtml(m.description || ''),
  };
  if (isBlockedContent(checkObj, blockedTerms)) return { blocked: true };

  // Extract any direct .m3u8 streams from NguonC episodes + cross-resolve direct HLS from KKPhim by slug or original title
  const directNguonServers = (Array.isArray(m.episodes) ? m.episodes : [])
    .map((s) => ({
      server_name: s.server_name || 'NguonC',
      episodes: (Array.isArray(s.items) ? s.items : [])
        .map((ep, idx) => ({
          name: String(ep?.name || `Tập ${idx + 1}`),
          slug: String(ep?.slug || `tap-${idx + 1}`),
          link_m3u8: String(ep?.m3u8 || '').trim(),
          link_embed: String(ep?.embed || '').trim(),
        }))
        .filter((ep) => ep.link_m3u8.startsWith('http')),
    }))
    .filter((s) => s.episodes.length > 0);

  const embedNguonServers = (Array.isArray(m.episodes) ? m.episodes : [])
    .map((s) => ({
      server_name: `${s.server_name || 'NguonC'} (Embed)`,
      episodes: (Array.isArray(s.items) ? s.items : [])
        .map((ep, idx) => ({
          name: String(ep?.name || `Tập ${idx + 1}`),
          slug: String(ep?.slug || `tap-${idx + 1}`),
          link_m3u8: '',
          link_embed: String(ep?.embed || '').trim(),
          isEmbed: true,
        }))
        .filter((ep) => ep.link_embed.startsWith('http')),
    }))
    .filter((s) => s.episodes.length > 0);

  let servers = [...directNguonServers];
  if (!servers.length) {
    // Cross-resolve direct .m3u8 HLS from KKPhim by exact slug, then by stripped original / Vietnamese title search
    let kkJson = await fetchJsonSafe(`${PHIM_API}/phim/${encodeURIComponent(cleanSlug)}`, 4500);
    if (!kkJson?.episodes?.length && (rawOrig || cleanVi)) {
      const stripSeason = (s) => String(s || '').replace(/\s*\((?:season|phần|phan|part|tập)\s*\d+[^)]*\)/gi, '').trim();
      const searchKw = stripSeason(rawOrig) || stripSeason(cleanVi) || rawOrig || cleanVi;
      const searchRes = await fetchJsonSafe(`${PHIM_API}/v1/api/tim-kiem?keyword=${encodeURIComponent(searchKw)}&limit=6`, 4000);
      const candidates = searchRes?.data?.items || searchRes?.items || [];
      const matched = candidates.find((c) => {
        const cOrig = stripSeason(c?.origin_name).toLowerCase();
        const cVi = stripSeason(c?.name).toLowerCase();
        return (rawOrig && cOrig === stripSeason(rawOrig).toLowerCase()) || (cleanVi && cVi === stripSeason(cleanVi).toLowerCase());
      }) || candidates[0];
      if (matched?.slug) {
        kkJson = await fetchJsonSafe(`${PHIM_API}/phim/${encodeURIComponent(matched.slug)}`, 4500);
      }
    }
    if (Array.isArray(kkJson?.episodes)) {
      servers = kkJson.episodes
        .map((s) => ({
          server_name: s.server_name || 'HLS Server',
          episodes: (s.server_data || []).filter((e) => e.link_m3u8),
        }))
        .filter((s) => s.episodes.length);
    }
  }

  const parseNames = (raw) =>
    String(raw || '')
      .split(/[,，/|]+/)
      .map((x) => x.trim())
      .filter((x) => x && x.length <= 60 && !/^đang cập nhật|unknown|n\/a$/i.test(x))
      .slice(0, 12);

  return {
    slug: m.slug || cleanSlug,
    source: 'nguonc',
    sourceId,
    name: cleanVi || rawVi,
    nameVi: cleanVi || rawVi,
    nameEn: rawOrig && !RE_VI_DIACRITICS.test(rawOrig) ? rawOrig : '',
    origin_name: rawOrig || cleanVi || rawVi,
    year: String(m.year || yearFromCat || '').slice(0, 4),
    quality: String(m.quality || 'HD'),
    episode_current: String(m.current_episode || (servers[0]?.episodes?.length ? `Tập ${servers[0].episodes.length}` : 'Full')),
    time: String(m.time || ''),
    content: checkObj.content,
    imdbId: String(m.imdb?.id || '').startsWith('tt') ? String(m.imdb.id) : '',
    tmdbScore: Number(m.tmdb?.vote_average || 0) || 0,
    genres: genres.slice(0, 5),
    countries: countries.length ? countries.slice(0, 3) : ['Global'],
    actors: parseNames(m.casts),
    directors: parseNames(m.director),
    trailerUrl: '',
    type: (servers[0]?.episodes?.length || Number(m.total_episodes || 1)) > 1 ? 'series' : 'single',
    poster: normalizeImage(m.poster_url || m.thumb_url || '', 'https://phim.nguonc.com'),
    backdrop: normalizeImage(m.thumb_url || m.poster_url || '', 'https://phim.nguonc.com'),
    servers: [...servers, ...embedNguonServers],
  };
}

export async function fetchWikimediaCinema({ query = '', limit = 18, blockedTerms = [] } = {}) {
  const searchStr = query && query.trim()
    ? `filetype:video ${query.trim()} film`
    : 'filetype:video "feature film" OR "full movie"';
  const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(searchStr)}&gsrlimit=${Math.min(30, limit + 6)}&prop=imageinfo&iiprop=url|size|mime|iiurlwidth&iiurlwidth=480&format=json`;
  const json = await fetchJsonSafe(url, 7500);
  const pages = Object.values(json?.query?.pages || {});
  const mapped = pages
    .map((p) => {
      const info = p?.imageinfo?.[0];
      const videoUrl = String(info?.url || '').trim();
      const mime = String(info?.mime || '').toLowerCase();
      if (!videoUrl || (!mime.includes('webm') && !mime.includes('mp4') && !/\.(webm|mp4)(\?|$)/i.test(videoUrl))) {
        return null;
      }
      if (Number(info?.size || 0) > 0 && Number(info.size) < 5_000_000) return null;
      const cleanTitle = String(p.title || '')
        .replace(/^File:/i, '')
        .replace(/\.(webm|mp4|ogv)$/i, '')
        .replace(/_/g, ' ')
        .trim();
      if (!cleanTitle) return null;
      const yearMatch = cleanTitle.match(/\((\d{4})\)/);
      const titleNoYear = cleanTitle.replace(/\s*\(\d{4}\).*$/, '').trim() || cleanTitle;
      const slug = `wiki_${Buffer.from(String(p.pageid || cleanTitle)).toString('base64url').slice(0, 32)}`;
      return {
        slug,
        source: 'direct',
        sourceId: 'builtin_wikimedia',
        sourceName: 'Wikimedia Cinema',
        streamUrl: videoUrl,
        name: titleNoYear,
        nameEn: titleNoYear,
        origin_name: titleNoYear,
        type: 'single',
        year: yearMatch ? yearMatch[1] : 'Classic',
        quality: 'HD • Public',
        episode_current: 'Full',
        poster: String(info?.thumburl || ''),
        backdrop: String(info?.thumburl || ''),
        genres: ['Public Cinema'],
        countries: ['Global'],
        imdbId: '',
        tmdbScore: 0,
        content: `Public domain cinema feature from Wikimedia Commons (${cleanTitle})`,
      };
    })
    .filter(Boolean)
    .slice(0, limit);
  return filterSafeMovies(mapped, blockedTerms);
}

/* ==================== 6. HHPANDA 3D DONGHUA/ANIME, PEERTUBE OPEN SHORTS & SHORT DRAMA AGGREGATOR ==================== */
export const HHPANDA_DOMAINS = [
  'https://hhpanda.st',
  'https://hhpanda.site',
  'https://hhpanda.io',
];

async function fetchHtmlSafe(url, { timeoutMs = 6000, referer = '' } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/json,*/*;q=0.8',
      'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
    };
    if (referer) headers.Referer = referer;
    const res = await fetch(url, { signal: ctrl.signal, headers });
    if (!res.ok) return '';
    return await res.text();
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

function decodeHtmlEntitiesBasic(str) {
  return String(str || '')
    .replace(/&#8211;|&ndash;/g, '–')
    .replace(/&#8217;|&rsquo;/g, "'")
    .replace(/&#8220;|&#8221;|&ldquo;|&rdquo;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#038;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function parseHhPandaCardsFromHtml(html, domainOrigin, { sourceId = 'builtin_hhpanda', sourceName = 'HHPanda 3D 4K' } = {}) {
  if (!html) return [];
  const articles = html.match(/<article[\s\S]*?<\/article>/gi) || [];
  const items = [];
  const seen = new Set();

  for (const block of articles) {
    const hrefMatch = block.match(/<a[^>]+href=["']([^"']+)["'][^>]*>/i);
    if (!hrefMatch) continue;
    const rawHref = hrefMatch[1].trim();
    if (/biphim|surga|wp-login|bang-xep-hang|do-kiep|sap-xep|tintuc/i.test(rawHref)) continue;

    let slug = '';
    try {
      const u = new URL(rawHref, domainOrigin);
      if (u.origin !== new URL(domainOrigin).origin) continue;
      slug = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.html$/i, '');
    } catch {
      continue;
    }
    if (!slug || slug.includes('/') || seen.has(slug)) continue;
    seen.add(slug);

    const titleAttr = block.match(/<a[^>]+title=["']([^"'<>]+)["']/i)?.[1] || '';
    const h2Title = block.match(/<(?:h2|h3)[^>]*class=["'][^"']*(?:entry-title|title)[^"']*["'][^>]*>([\s\S]*?)<\/(?:h2|h3)>/i)?.[1] || '';
    const rawVi = decodeHtmlEntitiesBasic(stripHtml(h2Title || titleAttr)).trim();
    if (!rawVi) continue;

    const origMatch =
      block.match(/class=["'][^"']*(?:original_title|org-title)[^"']*["'][^>]*>([\s\S]*?)<\//i)?.[1] ||
      block.match(/org-title>([^<]+)</i)?.[1] ||
      '';
    const rawOrig = decodeHtmlEntitiesBasic(stripHtml(origMatch)).trim();
    const cleanVi = cleanLocalizedViTitle(rawVi, rawOrig) || rawVi;

    const imgDataSrc = block.match(/<img[^>]+data-src=["']([^"']+)["']/i)?.[1] || '';
    const imgSrc = block.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1] || '';
    const rawPoster = (imgDataSrc && !imgDataSrc.startsWith('data:')) ? imgDataSrc : imgSrc;
    const poster = rawPoster && !rawPoster.startsWith('data:') ? normalizeImage(rawPoster, domainOrigin) : '';

    const quality = decodeHtmlEntitiesBasic(stripHtml(block.match(/<span[^>]*class=["']status["'][^>]*>([\s\S]*?)<\/span>/i)?.[1] || '4K FHD')).trim();
    const epCur = decodeHtmlEntitiesBasic(stripHtml(block.match(/<span[^>]*class=["']episode["'][^>]*>([\s\S]*?)<\/span>/i)?.[1] || '')).trim();
    const yearMatch = `${rawVi} ${rawOrig} ${poster}`.match(/\b(20\d{2})\b/);

    items.push({
      slug,
      source: 'hhpanda',
      sourceId,
      sourceName,
      name: cleanVi,
      nameVi: cleanVi,
      nameOrig: rawOrig || cleanVi,
      nameEn: rawOrig && !RE_VI_DIACRITICS.test(rawOrig) && !RE_HANZI.test(rawOrig) ? rawOrig : '',
      origin_name: rawOrig || cleanVi,
      type: /full/i.test(epCur) && !/tập|tap/i.test(epCur) ? 'single' : 'series',
      year: yearMatch ? yearMatch[1] : '2026',
      quality: quality || '4K FHD',
      episode_current: epCur || 'Vietsub',
      poster,
      backdrop: poster,
      genres: ['Hoạt Hình 3D', 'Tiên Hiệp', 'Anime'],
      countries: ['Trung Quốc'],
      imdbId: '',
      tmdbScore: 0,
      content: `${cleanVi}${rawOrig ? ` (${rawOrig})` : ''} — Hoạt hình 3D / Anime chất lượng cao từ ${sourceName}.`,
    });
  }
  return items;
}

export async function fetchHhPandaList({
  baseUrl = 'https://hhpanda.st',
  sourceId = 'builtin_hhpanda',
  sourceName = 'HHPanda 3D 4K',
  query = '',
  page = 1,
  blockedTerms = [],
  timeoutMs = 6000,
} = {}) {
  const primaryOrigin = (() => {
    try { return new URL(baseUrl).origin; } catch { return 'https://hhpanda.st'; }
  })();
  const candidates = [primaryOrigin, ...HHPANDA_DOMAINS.filter((d) => d !== primaryOrigin)];
  const pg = Math.max(1, Number(page) || 1);

  for (const origin of candidates) {
    let url = origin + '/';
    if (query && query.trim()) {
      url = `${origin}/?s=${encodeURIComponent(query.trim())}`;
    } else if (pg > 1) {
      url = `${origin}/page/${pg}/`;
    }
    const html = await fetchHtmlSafe(url, { timeoutMs, referer: origin + '/' });
    const parsed = parseHhPandaCardsFromHtml(html, origin, { sourceId, sourceName });
    if (parsed.length > 0) {
      return filterSafeMovies(parsed, blockedTerms);
    }
  }
  return [];
}

export async function resolveHhPandaDetail(slug, {
  baseUrl = 'https://hhpanda.st',
  sourceId = 'builtin_hhpanda',
  blockedTerms = [],
} = {}) {
  const cleanSlug = String(slug || '').trim().replace(/^\/+|\/+$/g, '').replace(/\.html$/i, '');
  if (!cleanSlug) return null;

  const primaryOrigin = (() => {
    try { return new URL(baseUrl).origin; } catch { return 'https://hhpanda.st'; }
  })();
  const origins = [primaryOrigin, ...HHPANDA_DOMAINS.filter((d) => d !== primaryOrigin)];

  let html = '';
  let activeOrigin = primaryOrigin;
  for (const origin of origins) {
    const candidateHtml = await fetchHtmlSafe(`${origin}/${encodeURIComponent(cleanSlug)}`, {
      timeoutMs: 5500,
      referer: origin + '/',
    });
    if (candidateHtml && (candidateHtml.includes('entry-title') || candidateHtml.includes('halim'))) {
      html = candidateHtml;
      activeOrigin = origin;
      break;
    }
  }
  if (!html) return null;

  const rawTitle = decodeHtmlEntitiesBasic(
    stripHtml(
      html.match(/<h1[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i)?.[1] ||
      html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ||
      cleanSlug
    )
  ).replace(/^Watch\s+/i, '').replace(/\s+Vietsub.*$/i, '').trim();

  const rawOrig = decodeHtmlEntitiesBasic(
    stripHtml(
      html.match(/<(?:p|h2|span)[^>]*class=["'][^"']*(?:org_title|original_title|org-title)[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|h2|span)>/i)?.[1] || ''
    )
  ).trim();
  const cleanVi = cleanLocalizedViTitle(rawTitle, rawOrig) || rawTitle;

  const ogImage =
    html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    html.match(/<img[^>]+class=["'][^"']*(?:film-poster|movie-thumb|wp-post-image)[^"']*["'][^>]+(?:data-src|src)=["']([^"']+)["']/i)?.[1] ||
    '';
  const poster = ogImage && !ogImage.startsWith('data:') ? normalizeImage(ogImage, activeOrigin) : '';

  const descRaw =
    html.match(/<article[^>]*class=["'][^"']*item-content[^"']*["'][^>]*>([\s\S]*?)<\/article>/i)?.[1] ||
    html.match(/<div[^>]*class=["'][^"']*entry-content[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ||
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    '';
  const content = decodeHtmlEntitiesBasic(stripHtml(descRaw)).slice(0, 500);

  const checkObj = { slug: cleanSlug, name: cleanVi, origin_name: rawOrig || cleanVi, content };
  if (isBlockedContent(checkObj, blockedTerms)) return { blocked: true };

  // Find watch page link to harvest full episode list & HHPanda AJAX embed fallback
  const watchHref = html.match(/href=["']([^"']*\/watch-[^"']+\.html)["']/i)?.[1] || '';
  let watchHtml = html;
  if (watchHref) {
    const fullWatchUrl = watchHref.startsWith('http') ? watchHref : `${activeOrigin}${watchHref.startsWith('/') ? '' : '/'}${watchHref}`;
    const fetchedWatch = await fetchHtmlSafe(fullWatchUrl, { timeoutMs: 5000, referer: `${activeOrigin}/${cleanSlug}` });
    if (fetchedWatch) watchHtml = fetchedWatch;
  }

  // Parse episode anchors on HHPanda watch page
  const epAnchors = [...watchHtml.matchAll(/<a[^>]+href=["']([^"']*\/watch-[^"']+\.html)["'][^>]*>([\s\S]{0,240}?)<\/a>/gi)];
  const hhEpisodes = [];
  const seenEpSlugs = new Set();
  let postId = watchHtml.match(/data-post-id=["'](\d+)["']/i)?.[1] || watchHtml.match(/"post_id"\s*:\s*(\d+)/i)?.[1] || '';

  for (const m of epAnchors) {
    const epHref = m[1];
    const inner = m[2];
    const epSlug =
      m[0].match(/data-ep=["']([^"']+)["']/i)?.[1] ||
      inner.match(/data-episode-slug=["']([^"']+)["']/i)?.[1] ||
      epHref.match(/\/([^/]+?)(?:-sv\d+)?\.html$/i)?.[1] ||
      '';
    if (!epSlug || seenEpSlugs.has(epSlug)) continue;
    seenEpSlugs.add(epSlug);
    if (!postId) {
      postId = m[0].match(/data-post-id=["'](\d+)["']/i)?.[1] || inner.match(/data-post-id=["'](\d+)["']/i)?.[1] || '';
    }
    const label = decodeHtmlEntitiesBasic(stripHtml(inner)).trim() || epSlug;
    const fullEpUrl = epHref.startsWith('http') ? epHref : `${activeOrigin}${epHref.startsWith('/') ? '' : '/'}${epHref}`;
    hhEpisodes.push({
      name: label,
      slug: epSlug,
      link_m3u8: '',
      link_embed: fullEpUrl,
      isEmbed: true,
    });
  }
  // Sort episodes naturally ascending (Tập 1, Tập 2, ...)
  hhEpisodes.sort((a, b) => {
    const na = Number(String(a.name).match(/\d+/)?.[0] || 0);
    const nb = Number(String(b.name).match(/\d+/)?.[0] || 0);
    return na - nb;
  });

  // Resolve native .m3u8 HLS servers (KKPhim + NguonC) by slug & title so ExoPlayer, Smart TV, AND Web AI Sub work 100% natively!
  const stripSeason = (s) => String(s || '').replace(/\s*(?:\(|\[|-)?(?:season|phần|phan|part|tập)\s*\d+.*$/i, '').trim();
  const origParts = String(rawOrig || '').split('/').map((s) => stripSeason(s)).filter(Boolean);
  const searchTerms = [...new Set([stripSeason(cleanVi), ...origParts].filter((s) => s && s.length >= 2))];

  const hlsServers = [];
  const existingM3u8 = new Set();

  // 1) Try KKPhim direct slug first, then search
  let kkDetail = await fetchJsonSafe(`${PHIM_API}/phim/${encodeURIComponent(cleanSlug)}`, 3600);
  if (!kkDetail?.episodes?.length && searchTerms.length) {
    const sr = await fetchJsonSafe(`${PHIM_API}/v1/api/tim-kiem?keyword=${encodeURIComponent(searchTerms[0])}&limit=5`, 3200);
    const list = sr?.data?.items || sr?.items || [];
    const norm = (x) => stripSeason(x).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const targetNorms = new Set(searchTerms.map(norm).filter(Boolean));
    const best = list.find((c) => targetNorms.has(norm(c?.name)) || targetNorms.has(norm(c?.origin_name))) || list[0];
    if (best?.slug) {
      kkDetail = await fetchJsonSafe(`${PHIM_API}/phim/${encodeURIComponent(best.slug)}`, 3600);
    }
  }
  if (kkDetail?.movie && !isBlockedContent(kkDetail.movie, blockedTerms) && Array.isArray(kkDetail.episodes)) {
    for (const s of kkDetail.episodes) {
      const eps = (s.server_data || []).filter((e) => e?.link_m3u8 && !existingM3u8.has(e.link_m3u8));
      if (eps.length) {
        eps.forEach((e) => existingM3u8.add(e.link_m3u8));
        hlsServers.push({
          server_name: `🐼 HHPanda HLS • ${s.server_name || 'Vietsub'}`,
          episodes: eps,
        });
      }
    }
  }

  // 2) Try NguonC direct slug if still needing HLS backup
  if (!hlsServers.length) {
    const ncDet = await resolveNguonCDetail(cleanSlug, { blockedTerms }).catch(() => null);
    if (ncDet && !ncDet.blocked && Array.isArray(ncDet.servers)) {
      for (const s of ncDet.servers) {
        const eps = (s.episodes || []).filter((e) => e?.link_m3u8 && !existingM3u8.has(e.link_m3u8));
        if (eps.length) {
          eps.forEach((e) => existingM3u8.add(e.link_m3u8));
          hlsServers.push({
            server_name: `🐼 HHPanda Backup • ${s.server_name || 'HLS'}`,
            episodes: eps,
          });
        }
      }
    }
  }

  // 3) Probe HHPanda player.php (`vip4k` / `tiktik`) for the latest episode embed URL if available
  if (postId && hhEpisodes.length > 0 && activeOrigin.includes('hhpanda.st')) {
    const firstEp = hhEpisodes[0];
    const ajaxHtml = await fetchHtmlSafe(
      `${activeOrigin}/player/player.php?action=dox_ajax_player&post_id=${encodeURIComponent(postId)}&chapter_st=${encodeURIComponent(firstEp.slug)}&sv=1&type=vip4k`,
      { timeoutMs: 2800, referer: firstEp.link_embed }
    );
    const iframeSrc = ajaxHtml.match(/<iframe[^>]+src=["']([^"']+)["']/i)?.[1] || '';
    if (iframeSrc && iframeSrc.startsWith('http') && !iframeSrc.includes('not-found')) {
      firstEp.link_embed = iframeSrc;
    }
  }

  const embedServers = hhEpisodes.length
    ? [{ server_name: '🐼 HHPanda Web Player (Embed)', episodes: hhEpisodes }]
    : [];
  const allServers = [...hlsServers, ...embedServers];

  return {
    slug: cleanSlug,
    source: 'hhpanda',
    sourceId,
    name: cleanVi,
    nameVi: cleanVi,
    nameOrig: origParts[0] || rawOrig || cleanVi,
    nameEn: origParts[0] && !RE_VI_DIACRITICS.test(origParts[0]) ? origParts[0] : '',
    origin_name: rawOrig || cleanVi,
    year: kkDetail?.movie?.year ? String(kkDetail.movie.year).slice(0, 4) : '2026',
    quality: '4K FHD',
    episode_current: hhEpisodes.length ? `Tập ${hhEpisodes.length}` : (hlsServers[0]?.episodes?.length ? `Tập ${hlsServers[0].episodes.length}` : 'Full'),
    time: '20 phút/tập',
    content,
    imdbId: '',
    tmdbScore: Number(kkDetail?.movie?.tmdb?.vote_average || 0) || 0,
    genres: ['Hoạt Hình 3D', 'Tiên Hiệp', 'Anime'],
    countries: ['Trung Quốc'],
    actors: [],
    directors: [],
    trailerUrl: '',
    type: (allServers[0]?.episodes?.length || 1) > 1 ? 'series' : 'single',
    poster: poster || (kkDetail?.movie?.poster_url ? normalizeImage(kkDetail.movie.poster_url) : ''),
    backdrop: (kkDetail?.movie?.thumb_url ? normalizeImage(kkDetail.movie.thumb_url) : '') || poster,
    servers: allServers,
  };
}

export async function fetchPeerTubeCinema({
  baseUrl = 'https://video.blender.org',
  sourceId = 'builtin_blender_open',
  sourceName = 'Blender Open Shorts',
  query = '',
  page = 1,
  onlyShort = false,
  blockedTerms = [],
} = {}) {
  const origin = String(baseUrl || 'https://video.blender.org').replace(/\/+$/, '');
  const count = 24;
  const start = Math.max(0, (Math.max(1, Number(page) || 1) - 1) * count);
  const endpoint = query && query.trim()
    ? `${origin}/api/v1/search/videos?search=${encodeURIComponent(query.trim())}&start=${start}&count=${count}&sort=-match`
    : `${origin}/api/v1/videos?start=${start}&count=${count}&sort=-views`;

  const json = await fetchJsonSafe(endpoint, 6000);
  const data = Array.isArray(json?.data) ? json.data : [];
  const mapped = data
    .filter((v) => v && v.uuid && v.name && !v.nsfw && (!onlyShort || (Number(v.duration || 0) >= 30 && Number(v.duration || 0) <= 2400)))
    .map((v) => {
      const durSec = Number(v.duration || 0);
      const mins = Math.max(1, Math.round(durSec / 60));
      const thumbPath = v.previewPath || v.thumbnailPath || '';
      const poster = thumbPath ? (thumbPath.startsWith('http') ? thumbPath : `${origin}${thumbPath}`) : '';
      const year = v.publishedAt ? String(v.publishedAt).slice(0, 4) : '';
      return {
        slug: String(v.uuid),
        source: 'peertube',
        sourceId,
        sourceName,
        name: String(v.name).trim(),
        nameOrig: String(v.name).trim(),
        nameEn: String(v.name).trim(),
        origin_name: String(v.name).trim(),
        type: 'short',
        year,
        quality: 'FHD • Open',
        time: `${mins}m`,
        episode_current: durSec <= 2400 ? `Short (${mins}m)` : 'Full',
        poster,
        backdrop: poster,
        genres: ['Short', 'Animation', 'Indie'],
        countries: ['Global'],
        imdbId: '',
        tmdbScore: 0,
        content: stripHtml(v.truncatedDescription || v.description || '').slice(0, 260),
      };
    });
  return filterSafeMovies(mapped, blockedTerms);
}

export async function resolvePeerTubeDetail(uuid, {
  baseUrl = 'https://video.blender.org',
  sourceId = 'builtin_blender_open',
  blockedTerms = [],
} = {}) {
  const cleanId = String(uuid || '').trim();
  if (!cleanId) return null;
  const origin = String(baseUrl || 'https://video.blender.org').replace(/\/+$/, '');
  const v = await fetchJsonSafe(`${origin}/api/v1/videos/${encodeURIComponent(cleanId)}`, 6000);
  if (!v || !v.name) return null;
  if (v.nsfw || isBlockedContent({ slug: cleanId, name: v.name, content: v.description || '' }, blockedTerms)) {
    return { blocked: true };
  }

  const hlsPlaylist = (Array.isArray(v.streamingPlaylists) ? v.streamingPlaylists : [])
    .map((p) => String(p?.playlistUrl || '').trim())
    .find((u) => u.includes('.m3u8')) || '';
  const mp4File = (Array.isArray(v.files) ? v.files : [])
    .sort((a, b) => Number(b?.resolution?.id || 0) - Number(a?.resolution?.id || 0))
    .map((f) => String(f?.fileUrl || f?.fileDownloadUrl || '').trim())
    .find((u) => u.startsWith('http')) || '';
  const streamUrl = hlsPlaylist || mp4File;
  if (!streamUrl) return null;

  const thumbPath = v.previewPath || v.thumbnailPath || '';
  const poster = thumbPath ? (thumbPath.startsWith('http') ? thumbPath : `${origin}${thumbPath}`) : '';
  const durMin = Math.max(1, Math.round(Number(v.duration || 60) / 60));

  return {
    slug: String(v.uuid || cleanId),
    source: 'peertube',
    sourceId,
    name: String(v.name).trim(),
    nameOrig: String(v.name).trim(),
    nameEn: String(v.name).trim(),
    origin_name: String(v.name).trim(),
    year: v.publishedAt ? String(v.publishedAt).slice(0, 4) : '',
    quality: hlsPlaylist ? 'FHD HLS' : 'HD MP4',
    episode_current: `Short (${durMin}m)`,
    time: `${durMin} phút`,
    content: stripHtml(v.description || '').slice(0, 600),
    imdbId: '',
    tmdbScore: 0,
    genres: ['Short', 'Animation', 'Indie'],
    countries: ['Global'],
    actors: [],
    directors: v.account?.displayName ? [String(v.account.displayName)] : [],
    trailerUrl: '',
    type: 'single',
    poster,
    backdrop: poster,
    servers: [
      {
        server_name: '🎞 Open Cinema Direct',
        episodes: [{ name: 'Full', slug: 'full', link_m3u8: streamUrl }],
      },
    ],
  };
}

const SHORT_DRAMA_MACCMS_POOLS = [
  { id: 'builtin_lzi', name: 'Liangzi Short Drama', baseUrl: 'https://cj.lziapi.com/api.php/provide/vod', typeId: 46 },
  { id: 'builtin_360zy', name: '360 Short Drama', baseUrl: 'https://360zy.com/api.php/provide/vod', typeId: 46 },
  { id: 'builtin_suoni', name: 'Suoni Short Drama', baseUrl: 'https://suoniapi.com/api.php/provide/vod', typeId: 54 },
  { id: 'builtin_rycj', name: 'Ruyi Short Drama', baseUrl: 'https://cj.rycjapi.com/api.php/provide/vod', typeId: 46 },
  { id: 'builtin_haohua', name: 'Haohua Short Drama', baseUrl: 'https://hhzyapi.com/api.php/provide/vod', typeId: 38 },
  { id: 'builtin_uku88', name: 'Uku88 Short Drama', baseUrl: 'https://api.ukuapi88.com/api.php/provide/vod', typeId: 32 },
];

export async function fetchShortDramaAggregate({ page = 1, blockedTerms = [] } = {}) {
  const pg = Math.max(1, Number(page) || 1);
  const macPick = SHORT_DRAMA_MACCMS_POOLS.slice(0, 3);

  const [phimNgan, peerShorts, ...macLists] = await Promise.all([
    fetchPhimApiList(
      `${PHIM_API}/v1/api/the-loai/phim-ngan?page=${pg}&sort_field=modified.time&sort_type=desc&limit=24`,
      blockedTerms,
      { timeoutMs: 4500 }
    ).catch(() => []),
    pg <= 3
      ? fetchPeerTubeCinema({ page: pg, onlyShort: true, blockedTerms }).catch(() => [])
      : Promise.resolve([]),
    ...macPick.map(async (pool) => {
      const json = await fetchJsonSafe(`${pool.baseUrl}?ac=detail&t=${pool.typeId}&pg=${pg}`, 4200);
      const raw = Array.isArray(json?.list) ? json.list : [];
      const mapped = [];
      for (const v of raw) {
        if (!v || !String(v.vod_play_url || '').includes('.m3u8')) continue;
        const typeName = String(v.type_name || '');
        if (typeName.includes('擦边') || isBlockedContent({ slug: String(v.vod_id), name: v.vod_name, category: typeName }, blockedTerms)) {
          continue;
        }
        const name = String(v.vod_name || '').trim();
        if (!name) continue;
        mapped.push({
          slug: String(v.vod_id),
          source: 'maccms',
          sourceId: pool.id,
          sourceName: pool.name,
          name,
          nameOrig: name,
          nameZh: RE_HANZI.test(name) ? name : '',
          origin_name: String(v.vod_en || name).trim(),
          type: 'short',
          year: String(v.vod_year || '2026').slice(0, 4),
          quality: String(v.vod_remarks || 'Short HD').trim(),
          episode_current: String(v.vod_remarks || 'Full').trim(),
          poster: normalizeImage(v.vod_pic || '', pool.baseUrl),
          backdrop: normalizeImage(v.vod_pic_slide || v.vod_pic || '', pool.baseUrl),
          genres: ['Short', 'Short Drama'],
          countries: [String(v.vod_area || 'Châu Á').trim()],
          imdbId: '',
          tmdbScore: Number(v.vod_score || 0) || 0,
          content: stripHtml(v.vod_content || v.vod_blurb || '').slice(0, 240),
        });
      }
      return filterSafeMovies(mapped, blockedTerms);
    }),
  ]);

  // Interleave Vietnamese Phim Ngắn, Asian Short Dramas, and Indie Animated Shorts cleanly!
  const taggedPhimNgan = phimNgan.map((m) => ({
    ...m,
    type: 'short',
    genres: [...new Set(['Short', ...(m.genres || [])])].slice(0, 4),
  }));
  const macFlat = macLists.flat();
  const combined = [];
  const seen = new Set();
  const maxLen = Math.max(taggedPhimNgan.length, macFlat.length, peerShorts.length);
  for (let i = 0; i < maxLen; i++) {
    for (const candidate of [taggedPhimNgan[i], macFlat[i], peerShorts[i]]) {
      if (!candidate) continue;
      const k = `${candidate.source}::${candidate.sourceId || ''}::${candidate.slug}`;
      if (seen.has(k)) continue;
      seen.add(k);
      combined.push(candidate);
    }
  }
  return combined.slice(0, 42);
}

/* ==================== 7. FETCH ANY DYNAMIC ADMIN SOURCE ==================== */
export async function fetchFromDynamicSource(source, { query = '', page = 1, blockedTerms = [] } = {}) {
  if (!source || !source.enabled || !isSafeSourceUrl(source.baseUrl)) return [];
  const base = source.baseUrl.replace(/\/+$/, '');

  if (source.sourceType === 'MACCMS_JSON' || source.sourceType === 'MACCMS_V10') {
    return fetchMacCmsSource(source, { query, page, blockedTerms });
  }
  if (source.sourceType === 'HHPANDA_HTML') {
    return fetchHhPandaList({
      baseUrl: source.baseUrl,
      sourceId: source.id,
      sourceName: source.name,
      query,
      page,
      blockedTerms,
    });
  }
  if (source.sourceType === 'PEERTUBE_JSON') {
    return fetchPeerTubeCinema({
      baseUrl: source.baseUrl,
      sourceId: source.id,
      sourceName: source.name,
      query,
      page,
      blockedTerms,
    });
  }
  if (source.sourceType === 'NGUONC_JSON') {
    return fetchNguonCList({
      baseUrl: source.baseUrl,
      sourceId: source.id,
      sourceName: source.name,
      query,
      page,
      blockedTerms,
    });
  }
  if (source.sourceType === 'WIKIMEDIA_CINEMA') {
    return fetchWikimediaCinema({ query, limit: 20, blockedTerms });
  }
  if (source.sourceType === 'M3U_PLAYLIST') {
    return fetchM3uCinemaList(source.baseUrl, {
      sourceId: source.id,
      sourceName: source.name,
      limit: 24,
      query,
      blockedTerms,
    });
  }
  if (source.sourceType === 'PHIMAPI_JSON') {
    const url = query
      ? `${base}/v1/api/tim-kiem?keyword=${encodeURIComponent(query)}&limit=20`
      : `${base}/danh-sach/phim-moi-cap-nhat?page=${Math.max(1, page)}`;
    return fetchPhimApiList(url, blockedTerms, {
      source: 'phimapi_custom',
      sourceId: source.id,
      sourceName: source.name,
      cdnDomain: base,
    });
  }
  if (source.sourceType === 'CUSTOM_JSON') {
    const json = await fetchJsonSafe(source.baseUrl, 8000);
    const arr = Array.isArray(json) ? json : (json?.items || json?.movies || json?.data?.items || []);
    const qLower = query.trim().toLowerCase();
    const mapped = arr
      .filter((m) => m && (m.name || m.title))
      .map((m, idx) => ({
        slug: String(m.slug || m.id || `custom_${idx}`),
        source: m.streamUrl || m.link_m3u8 ? 'direct' : 'custom_json',
        sourceId: source.id,
        sourceName: source.name,
        streamUrl: String(m.streamUrl || m.link_m3u8 || ''),
        name: String(m.name || m.title).trim(),
        origin_name: String(m.origin_name || m.originalTitle || '').trim(),
        type: String(m.type || 'single'),
        year: String(m.year || ''),
        quality: String(m.quality || 'HD'),
        episode_current: String(m.episode_current || ''),
        poster: normalizeImage(m.poster || m.poster_url || m.thumb_url || '', base),
        backdrop: normalizeImage(m.backdrop || m.thumb_url || m.poster_url || '', base),
        genres: Array.isArray(m.genres) ? m.genres : [],
        countries: [String(m.country || source.countryHint || 'Global')],
        imdbId: String(m.imdbId || ''),
        tmdbScore: Number(m.tmdbScore || 0) || 0,
        content: stripHtml(m.content || m.description || '').slice(0, 260),
      }))
      .filter((m) => !qLower || `${m.name} ${m.origin_name}`.toLowerCase().includes(qLower));
    return filterSafeMovies(mapped, blockedTerms);
  }
  return [];
}
