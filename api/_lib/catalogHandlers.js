import { metric, waitUntil } from '@vercel/functions';
import { ensureSchema, getServerGeminiConfig, getSql, normalizeMovieSlug } from './db.js';
import { CORS_HEADERS, jsonResponse, readJsonBody } from './auth.js';
import { filterSafeMovies, isBlockedCategoryTag, isBlockedContent } from './safety.js';
import { generateMovieGlossaryServerSide, parseAiVibeSearchQuery } from './gemini.js';
import {
  findSimilarMovies,
  getCrawledFeedData,
  runCatalogCrawlAndHealthCheck,
  searchCrawledCatalog,
  seedVerifiedBuiltinSources,
} from './crawler.js';
import {
  cleanLocalizedViTitle,
  fetchArchiveCinema,
  fetchFromDynamicSource,
  fetchHhPandaList,
  fetchJsonSafe,
  fetchM3uCinemaList,
  fetchNguonCList,
  fetchPeerTubeCinema,
  fetchPhimApiList,
  fetchShortDramaAggregate,
  fetchWikimediaCinema,
  getCustomBlockedTerms,
  GLOBAL_COUNTRIES,
  listDynamicSources,
  normalizeImage,
  PHIM_API,
  resolveArchiveDetail,
  resolveHhPandaDetail,
  resolveMacCmsDetail,
  resolveNguonCDetail,
  resolvePeerTubeDetail,
  stripHtml,
} from './sources.js';

const NGUONC_API = 'https://phim.nguonc.com/api/films/phim-moi-cap-nhat?page=1';
const IPTV_MOVIES_URL = 'https://iptv-org.github.io/iptv/categories/movies.m3u';
let _bootCrawlTriggered = false;

function cachedJsonResponse(data, sMaxAge = 300, swr = 1800, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      'Cache-Control': `public, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`,
    },
  });
}

function withSoftTimeout(promise, ms, fallbackValue) {
  return Promise.race([
    promise.catch(() => fallbackValue),
    new Promise((resolve) => setTimeout(() => resolve(fallbackValue), ms)),
  ]);
}

function slimRowMovie(m) {
  if (!m) return m;
  const { content, contentEn, contentVi, category, ...rest } = m;
  return rest;
}

const GENRE_MAP_PHIMAPI = {
  action: { slug: 'hanh-dong', sqlTerm: 'Action' },
  romance: { slug: 'tinh-cam', sqlTerm: 'Romance' },
  'sci-fi': { slug: 'vien-tuong', sqlTerm: 'Sci-Fi' },
  horror: { slug: 'kinh-di', sqlTerm: 'Horror' },
  comedy: { slug: 'hai-huoc', sqlTerm: 'Comedy' },
  drama: { slug: 'chinh-kich', sqlTerm: 'Drama' },
  thriller: { slug: 'tam-ly', sqlTerm: 'Thriller' },
  crime: { slug: 'hinh-su', sqlTerm: 'Crime' },
  historical: { slug: 'co-trang', sqlTerm: 'Historical' },
  documentary: { slug: 'tai-lieu', sqlTerm: 'Documentary' },
  anime: { slug: 'hoat-hinh', sqlTerm: 'Anime' },
  short: { slug: 'phim-ngan', sqlTerm: 'Short' },
};

async function verifyStreamAlive(streamUrl, timeoutMs = 2400) {
  if (!streamUrl || !streamUrl.startsWith('http')) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(streamUrl, {
      method: 'GET',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'ChillFilm-NKI/3.5' },
    });
    const ok = res.ok;
    try { res.body?.cancel?.(); } catch { /* ignore */ }
    return ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function enrichHeroMovie(movie, blockedTerms) {
  if (movie.source && movie.source !== 'phimapi') return movie;
  const detail = await fetchJsonSafe(`${PHIM_API}/phim/${encodeURIComponent(movie.slug)}`, 3800);
  const m = detail?.movie;
  if (!m) return movie;
  if (isBlockedContent(m, blockedTerms)) return null;
  const firstStream = (detail?.episodes || [])
    .flatMap((s) => s?.server_data || [])
    .find((e) => e?.link_m3u8)?.link_m3u8 || '';
  if (!firstStream) return null;
  const streamAlive = await verifyStreamAlive(firstStream, 1400);
  const desc = stripHtml(m.content || '').slice(0, 260);
  const genres = Array.isArray(m.category)
    ? m.category.map((c) => c?.name).filter(Boolean).slice(0, 3)
    : movie.genres;
  const countries = Array.isArray(m.country)
    ? m.country.map((c) => c?.name).filter(Boolean).slice(0, 2)
    : movie.countries;
  const imdbId = String(m.imdb?.id || '').startsWith('tt') ? String(m.imdb.id) : movie.imdbId;
  const voteAvg = Number(m.tmdb?.vote_average || movie.tmdbScore || 0);
  const rawName = String(m.name || movie.name || '').trim();
  const rawOrig = String(m.origin_name || movie.origin_name || '').trim();
  const cleanVi = cleanLocalizedViTitle(rawName, rawOrig);
  return {
    ...movie,
    name: cleanVi || rawName,
    nameVi: movie.nameVi || cleanVi || rawName,
    origin_name: rawOrig || cleanVi,
    backdrop: normalizeImage(m.thumb_url || m.poster_url || movie.backdrop),
    poster: normalizeImage(m.poster_url || m.thumb_url || movie.poster),
    quality: String(m.quality || movie.quality || 'FHD').trim(),
    time: String(m.time || movie.time || '').trim(),
    episode_current: String(m.episode_current || movie.episode_current || '').trim(),
    genres: genres.length ? genres : movie.genres,
    countries: countries.length ? countries : movie.countries,
    imdbId,
    tmdbScore: Number.isFinite(voteAvg) && voteAvg > 0 ? Math.round(voteAvg * 10) / 10 : movie.tmdbScore,
    content: desc,
    streamVerified: streamAlive,
  };
}

export async function handleCatalogFeed(request) {
  const startedAt = performance.now();
  try {
    const url = new URL(request.url);
    const forceRefresh = url.searchParams.get('refresh') === '1';

    await seedVerifiedBuiltinSources();
    const [blockedTerms, allEnabledSources, crawled] = await Promise.all([
      getCustomBlockedTerms(),
      listDynamicSources({ onlyEnabled: true, skipOffline: false }),
      getCrawledFeedData([]),
    ]);
    const healthyDynamicSources = allEnabledSources.filter(
      (s) => s.consecutiveFailures < 3 && s.lastStatus !== 'OFFLINE'
    );

    // On first cold boot (or stale > 4 hours since last auto-crawl), trigger background crawl via waitUntil
    const lastCrawlAgeMs = crawled.lastRun ? Date.now() - crawled.lastRun.finishedAt : Infinity;
    if ((crawled.totalIndexed === 0 || lastCrawlAgeMs > 4 * 60 * 60 * 1000) && !_bootCrawlTriggered) {
      _bootCrawlTriggered = true;
      try {
        waitUntil(
          runCatalogCrawlAndHealthCheck({ triggerType: 'AUTO_BOOT' }).catch((e) => {
            console.warn('[catalog/feed] background auto-crawl error:', e?.message || e);
            _bootCrawlTriggered = false;
          })
        );
      } catch {
        _bootCrawlTriggered = false;
      }
    }

    // Re-filter crawled slices with any latest Admin custom blocklist terms
    const safeFreshCrawled = filterSafeMovies(crawled.freshMixed, blockedTerms);

    const [
      latestP1,
      latestP2,
      phimLe,
      phimBo,
      hoatHinh,
      hanQuoc,
      auMy,
      trungQuoc,
      thaiLan,
      nhatBan,
      anDo,
      chauAu,
      archiveGlobal,
      shortDramas,
      hhPandaFeed,
      nguonCRaw,
      dynamicRows,
    ] = await Promise.all([
      fetchPhimApiList(`${PHIM_API}/danh-sach/phim-moi-cap-nhat-v3?page=1`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/danh-sach/phim-moi-cap-nhat-v3?page=2`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/danh-sach/phim-le?page=1&sort_field=modified.time&sort_type=desc&limit=24`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/danh-sach/phim-bo?page=1&sort_field=modified.time&sort_type=desc&limit=24`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/danh-sach/hoat-hinh?page=1&sort_field=modified.time&sort_type=desc&limit=24`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/quoc-gia/han-quoc?page=1&sort_field=modified.time&sort_type=desc&limit=24`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/quoc-gia/au-my?page=1&sort_field=modified.time&sort_type=desc&limit=24`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/quoc-gia/trung-quoc?page=1&sort_field=modified.time&sort_type=desc&limit=24`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/quoc-gia/thai-lan?page=1&sort_field=modified.time&sort_type=desc&limit=24`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/quoc-gia/nhat-ban?page=1&sort_field=modified.time&sort_type=desc&limit=24`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/quoc-gia/an-do?page=1&sort_field=modified.time&sort_type=desc&limit=18`, blockedTerms),
      fetchPhimApiList(`${PHIM_API}/v1/api/quoc-gia/phap?page=1&sort_field=modified.time&sort_type=desc&limit=18`, blockedTerms),
      fetchArchiveCinema({ rows: 18, page: 1, blockedTerms }),
      withSoftTimeout(fetchShortDramaAggregate({ page: 1, blockedTerms }), 4800, []),
      withSoftTimeout(fetchHhPandaList({ page: 1, blockedTerms, timeoutMs: 4600 }), 4800, []),
      fetchJsonSafe(NGUONC_API, 5000),
      Promise.all(
        healthyDynamicSources.slice(0, 14).map(async (src) => {
          const cachedFromDb = filterSafeMovies(crawled.bySourceId.get(src.id) || [], blockedTerms);
          const movies = cachedFromDb.length >= 6
            ? cachedFromDb
            : await fetchFromDynamicSource(src, { page: 1, blockedTerms });
          const icon = src.sourceType === 'M3U_PLAYLIST'
            ? '📡'
            : src.sourceType === 'HHPANDA_HTML'
              ? '🐼'
              : src.sourceType === 'PEERTUBE_JSON'
                ? '🎞'
                : src.sourceType === 'WIKIMEDIA_CINEMA'
                  ? '🏛'
                  : '🌐';
          return {
            id: `src_${src.id}`,
            sourceId: src.id,
            customTitle: `${icon} ${src.name}`,
            isTopTen: false,
            movies: movies.slice(0, 20),
          };
        })
      ),
    ]);

    const nguonCTrendingSlugs = new Set();
    const nguonCTrendingNames = new Set();
    if (Array.isArray(nguonCRaw?.items)) {
      for (const item of filterSafeMovies(nguonCRaw.items, blockedTerms)) {
        if (item?.slug) nguonCTrendingSlugs.add(normalizeMovieSlug(item.slug));
        if (item?.name) nguonCTrendingNames.add(String(item.name).trim().toLowerCase());
      }
    }

    const seenHot = new Set();
    const hotCombined = [];
    for (const m of [...latestP1, ...latestP2, ...phimLe.slice(0, 8), ...phimBo.slice(0, 8)]) {
      if (!m || seenHot.has(m.slug)) continue;
      seenHot.add(m.slug);
      hotCombined.push(m);
    }

    const currentYear = new Date().getUTCFullYear();
    const scoreHot = (m, idx) => {
      let score = Math.max(0, 40 - idx);
      const y = Number(m.year || 0);
      if (y >= currentYear) score += 26;
      else if (y >= currentYear - 1) score += 16;
      if (m.tmdbScore >= 7.0) score += 20;
      else if (m.tmdbScore >= 5.5) score += 10;
      if (m.imdbId) score += 6;
      if (m.backdrop && m.backdrop !== m.poster) score += 12;
      if (
        nguonCTrendingSlugs.has(normalizeMovieSlug(m.slug)) ||
        nguonCTrendingNames.has(m.name.toLowerCase())
      ) {
        score += 24;
      }
      return score;
    };

    const rankedTrending = hotCombined
      .map((m, idx) => ({ m, s: scoreHot(m, idx) }))
      .sort((a, b) => b.s - a.s)
      .map((x) => x.m);

    const enrichedHeroes = await Promise.all(rankedTrending.slice(0, 9).map((m) => enrichHeroMovie(m, blockedTerms)));
    const validHeroes = enrichedHeroes.filter(Boolean);
    const verifiedHeroes = validHeroes.filter((m) => m.streamVerified);
    const heroMovies = (verifiedHeroes.length >= 3 ? verifiedHeroes : validHeroes).slice(0, 6);

    const rows = [
      { id: 'hot', isTopTen: true, movies: rankedTrending.slice(0, 20) },
      ...(shortDramas.length >= 4
        ? [{ id: 'short', customTitle: '📱 Phim Ngắn & Short Drama', isTopTen: false, movies: shortDramas.slice(0, 22) }]
        : []),
      ...(hhPandaFeed.length >= 4
        ? [{ id: 'hhpanda', customTitle: '🐼 HHPanda Hoạt Hình 3D 4K', isTopTen: false, movies: hhPandaFeed.slice(0, 20) }]
        : []),
      ...(safeFreshCrawled.length >= 6
        ? [{ id: 'crawled', customTitle: '🤖 Auto-Crawled Global Releases', isTopTen: false, movies: safeFreshCrawled.slice(0, 20) }]
        : []),
      { id: 'phim-le', isTopTen: false, movies: phimLe.slice(0, 20) },
      { id: 'phim-bo', isTopTen: false, movies: phimBo.slice(0, 20) },
      { id: 'han-quoc', isTopTen: false, movies: hanQuoc.slice(0, 20) },
      { id: 'au-my', isTopTen: false, movies: auMy.slice(0, 20) },
      { id: 'hoat-hinh', isTopTen: false, movies: hoatHinh.slice(0, 20) },
      { id: 'trung-quoc', isTopTen: false, movies: trungQuoc.slice(0, 20) },
      { id: 'thai-lan', isTopTen: false, movies: thaiLan.slice(0, 20) },
      { id: 'nhat-ban', isTopTen: false, movies: nhatBan.slice(0, 20) },
      { id: 'an-do', customTitle: '🇮🇳 India & Bollywood', isTopTen: false, movies: anDo.slice(0, 18) },
      { id: 'phap', customTitle: '🇫🇷 European Cinema (France & EU)', isTopTen: false, movies: chauAu.slice(0, 18) },
      ...dynamicRows.filter((r) => r.movies.length > 0),
      { id: 'archive', customTitle: '🏛 World Public Cinema (Internet Archive)', isTopTen: false, movies: archiveGlobal.slice(0, 18) },
    ].filter((r) => r.movies.length > 0);

    // Stamp `hasCloudSub: true` (#4) on movies already translated in NKI Cloud Subtitle Pool
    let cloudSubSet = new Set();
    const latestEpisodeMap = {};
    try {
      await ensureSchema();
      const sql = getSql();
      const [subRows, epRows] = await Promise.all([
        sql`SELECT DISTINCT movie_slug FROM nki_subtitle_pool WHERE cue_count >= 3 LIMIT 400`,
        sql`SELECT slug, episode_current FROM nki_catalog_items WHERE episode_current <> '' ORDER BY updated_at DESC LIMIT 300`,
      ]);
      cloudSubSet = new Set((subRows || []).map((r) => normalizeMovieSlug(r.movie_slug)));
      for (const er of epRows || []) {
        if (er.slug && er.episode_current && !latestEpisodeMap[er.slug]) {
          latestEpisodeMap[er.slug] = String(er.episode_current);
        }
      }
    } catch { /* non-fatal */ }

    const stampCloudSub = (list) =>
      (list || []).map((m) => (m && cloudSubSet.has(normalizeMovieSlug(m.slug)) ? { ...m, hasCloudSub: true } : m));

    const stampedHeroes = stampCloudSub(heroMovies);
    const stampedRows = rows.map((r) => ({ ...r, movies: stampCloudSub(r.movies).map(slimRowMovie) }));

    metric('catalog.feed', 1, { outcome: stampedRows.length ? 'success' : 'empty' });
    return new Response(
      JSON.stringify({
        ok: true,
        updatedAt: Date.now(),
        safeFilter: 'VN_SFW_HARD_GUARD',
        sources: [
          'KKPhim v3 (36 Countries)',
          'NguonC Multi-Country Cinema',
          'Internet Archive World Cinema',
          'Wikimedia Public Cinema',
          ...healthyDynamicSources.map((s) => s.name),
        ],
        sourceDirectory: [
          { id: 'core_kkphim', name: 'KKPhim v3 (36 Countries)', sourceType: 'PHIMAPI_JSON' },
          ...healthyDynamicSources.map((s) => ({ id: s.id, name: s.name, sourceType: s.sourceType })),
        ],
        crawlerStatus: {
          schedule: 'Every 3h (VN)',
          totalIndexed: crawled.totalIndexed,
          healthySources: healthyDynamicSources.length,
          totalSources: allEnabledSources.length,
          lastRun: crawled.lastRun,
        },
        cloudSubSlugs: [...cloudSubSet],
        latestEpisodeMap,
        countries: GLOBAL_COUNTRIES,
        heroMovies: stampedHeroes,
        rows: stampedRows,
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...CORS_HEADERS,
          'Cache-Control': forceRefresh
            ? 'no-store, max-age=0'
            : 'public, s-maxage=300, stale-while-revalidate=1800',
        },
      }
    );
  } catch (err) {
    console.error('[catalog/feed] error:', err);
    metric('catalog.feed', 1, { outcome: 'error' });
    return jsonResponse({ ok: false, error: err?.message || 'Catalog feed failed' }, 500);
  } finally {
    metric('catalog.feed.duration_ms', performance.now() - startedAt);
  }
}

export async function handleCatalogBrowse(request) {
  const startedAt = performance.now();
  try {
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') || '').trim();
    const country = (url.searchParams.get('country') || '').trim().toLowerCase();
    const category = (url.searchParams.get('category') || '').trim().toLowerCase();
    const genre = (url.searchParams.get('genre') || '').trim().toLowerCase();
    const year = (url.searchParams.get('year') || '').trim().toLowerCase();
    const minRating = Math.max(0, Math.min(10, Number(url.searchParams.get('minRating') || 0)));
    const sourceId = (url.searchParams.get('sourceId') || '').trim();
    const page = Math.max(1, Math.min(50, Number(url.searchParams.get('page') || 1)));

    if (isBlockedCategoryTag(category) || isBlockedCategoryTag(country) || isBlockedCategoryTag(genre)) {
      return jsonResponse({ ok: true, items: [], blocked: true, reason: 'Blocked by VN-Safe anti-porn policy' });
    }

    await seedVerifiedBuiltinSources();
    const [blockedTerms, dynamicSources] = await Promise.all([
      getCustomBlockedTerms(),
      listDynamicSources({ onlyEnabled: true, skipOffline: true }),
    ]);

    let items = [];

    if (q) {
      const isFastSuggest = url.searchParams.get('fast') === '1';
      const limitNum = Math.max(4, Math.min(36, Number(url.searchParams.get('limit') || 24)));
      if (isFastSuggest) {
        // Ultra-fast Instant Search mode (~200ms): queries ONLY Neon Postgres index + KKPhim in parallel!
        const [dbHits, phimHits] = await Promise.all([
          withSoftTimeout(searchCrawledCatalog({ query: q, page: 1, limit: limitNum, blockedTerms }), 1800, []),
          withSoftTimeout(
            fetchPhimApiList(`${PHIM_API}/v1/api/tim-kiem?keyword=${encodeURIComponent(q)}&page=1&limit=${limitNum}`, blockedTerms, { timeoutMs: 2400 }),
            2500,
            []
          ),
        ]);
        const seen = new Set();
        for (const m of [...phimHits, ...dbHits]) {
          const key = `${m.source || 'phimapi'}::${m.sourceId || ''}::${m.slug}`;
          if (!seen.has(key)) {
            seen.add(key);
            items.push(slimRowMovie(m));
          }
        }
        metric('catalog.browse', 1, { mode: 'suggest', outcome: 'success' });
        return cachedJsonResponse({ ok: true, mode: 'suggest', query: q, count: items.length, items: items.slice(0, limitNum) }, 180, 900);
      }

      const [dbHits, phimHits, nguonHits, archiveHits, dynamicHits] = await Promise.all([
        withSoftTimeout(searchCrawledCatalog({ query: q, page, limit: 24, blockedTerms }), 2400, []),
        withSoftTimeout(
          fetchPhimApiList(`${PHIM_API}/v1/api/tim-kiem?keyword=${encodeURIComponent(q)}&page=${page}&limit=24`, blockedTerms, { timeoutMs: 3800 }),
          4000,
          []
        ),
        withSoftTimeout(fetchNguonCList({ query: q, page, blockedTerms, timeoutMs: 3200 }), 3400, []),
        withSoftTimeout(fetchArchiveCinema({ query: q, page, rows: 12, blockedTerms }), 2600, []),
        Promise.all(
          dynamicSources.slice(0, 8).map((src) =>
            withSoftTimeout(fetchFromDynamicSource(src, { query: q, page, blockedTerms }), 2600, [])
          )
        ),
      ]);
      const seen = new Set();
      for (const m of [...phimHits, ...dbHits, ...nguonHits, ...dynamicHits.flat(), ...archiveHits]) {
        const key = `${m.source || 'phimapi'}::${m.sourceId || ''}::${m.slug}`;
        if (!seen.has(key)) {
          seen.add(key);
          items.push(slimRowMovie(m));
        }
      }
      metric('catalog.browse', 1, { mode: 'search', outcome: 'success' });
      return cachedJsonResponse({ ok: true, mode: 'search', query: q, count: items.length, items }, 180, 900);
    }

    if (sourceId) {
      const dbItems = await searchCrawledCatalog({ sourceId, page, limit: 24, blockedTerms });
      if (dbItems.length) {
        items = dbItems;
      } else {
        const target = dynamicSources.find((s) => s.id === sourceId);
        if (target) {
          items = await fetchFromDynamicSource(target, { page, blockedTerms });
        }
      }
    } else if (category === 'crawled') {
      items = await searchCrawledCatalog({ category: 'crawled', page, limit: 28, blockedTerms });
      if (!items.length) {
        items = await fetchPhimApiList(`${PHIM_API}/danh-sach/phim-moi-cap-nhat-v3?page=${page}`, blockedTerms);
      }
    } else if (category === 'short' || category === 'phim-ngan') {
      items = await fetchShortDramaAggregate({ page, blockedTerms });
    } else if (category === 'hhpanda') {
      const [liveHh, dbHh] = await Promise.all([
        fetchHhPandaList({ page, blockedTerms }),
        searchCrawledCatalog({ sourceId: 'builtin_hhpanda', page, limit: 24, blockedTerms }).catch(() => []),
      ]);
      const seenHh = new Set();
      items = [];
      for (const m of [...liveHh, ...dbHh]) {
        if (!m?.slug || seenHh.has(m.slug)) continue;
        seenHh.add(m.slug);
        items.push(m);
      }
    } else if (category === 'peertube') {
      items = await fetchPeerTubeCinema({ page, blockedTerms });
    } else if (category === 'archive') {
      items = await fetchArchiveCinema({ country, page, rows: 24, blockedTerms });
    } else if (category === 'wikimedia') {
      items = await fetchWikimediaCinema({ limit: 24, blockedTerms });
    } else if (category === 'nguonc') {
      items = await fetchNguonCList({ country, page, blockedTerms });
    } else if (category === 'iptv') {
      items = await fetchM3uCinemaList(IPTV_MOVIES_URL, {
        sourceId: 'iptv_movies',
        sourceName: 'Live Cinema Channels',
        limit: 36,
        blockedTerms,
      });
    } else if (genre || year || minRating > 0) {
      // Advanced Multi-Filter Mode (Genre + Country + Year + Min TMDB Score across KKPhim + Neon Index)
      const gInfo = GENRE_MAP_PHIMAPI[genre];
      const countryInfo = GLOBAL_COUNTRIES.find((c) => c.slug === country);
      const qsParts = [`page=${page}`, 'sort_field=modified.time', 'sort_type=desc', 'limit=36'];
      if (country) qsParts.push(`country=${encodeURIComponent(country)}`);
      if (year && /^\d{4}$/.test(year)) qsParts.push(`year=${encodeURIComponent(year)}`);

      const phimUrl = gInfo
        ? (gInfo.slug === 'hoat-hinh'
          ? `${PHIM_API}/v1/api/danh-sach/hoat-hinh?${qsParts.join('&')}`
          : `${PHIM_API}/v1/api/the-loai/${gInfo.slug}?${qsParts.join('&')}`)
        : country
          ? `${PHIM_API}/v1/api/quoc-gia/${encodeURIComponent(country)}?${qsParts.join('&')}`
          : `${PHIM_API}/v1/api/danh-sach/phim-le?${qsParts.join('&')}`;

      const [phimFiltered, dbFiltered] = await Promise.all([
        fetchPhimApiList(phimUrl, blockedTerms),
        searchCrawledCatalog({
          country: countryInfo ? countryInfo.name.split(' ')[0] : '',
          genre: gInfo ? gInfo.sqlTerm : genre,
          year,
          minRating,
          page,
          limit: 28,
          blockedTerms,
        }),
      ]);

      const merged = [];
      const seen = new Set();
      for (const m of [...phimFiltered, ...dbFiltered]) {
        const yNum = Number(m.year || 0);
        if (year === 'classic' && (!yNum || yNum >= 2015)) continue;
        if (year === '2020s' && (!yNum || yNum < 2020 || yNum > 2023)) continue;
        if (/^\d{4}$/.test(year) && String(m.year || '') !== year) continue;
        if (minRating > 0 && Number(m.tmdbScore || 0) < minRating) continue;
        const key = `${m.source || 'phimapi'}::${m.sourceId || ''}::${m.slug}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(m);
        }
      }
      items = merged;
    } else if (country) {
      const countryInfo = GLOBAL_COUNTRIES.find((c) => c.slug === country);
      const [phimCountry, nguonCountry, dbCountry, archCountry] = await Promise.all([
        fetchPhimApiList(
          `${PHIM_API}/v1/api/quoc-gia/${encodeURIComponent(country)}?page=${page}&sort_field=modified.time&sort_type=desc&limit=24`,
          blockedTerms
        ),
        withSoftTimeout(fetchNguonCList({ country, page, blockedTerms, timeoutMs: 3200 }), 3400, []),
        countryInfo
          ? withSoftTimeout(searchCrawledCatalog({ country: countryInfo.name.split(' ')[0], page, limit: 16, blockedTerms }), 2000, [])
          : Promise.resolve([]),
        page === 1 ? fetchArchiveCinema({ country, page: 1, rows: 8, blockedTerms }) : Promise.resolve([]),
      ]);
      const seenC = new Set();
      items = [];
      for (const m of [...phimCountry, ...dbCountry, ...nguonCountry, ...archCountry]) {
        const k = `${m.source || 'phimapi'}::${m.slug}`;
        if (!seenC.has(k)) {
          seenC.add(k);
          items.push(m);
        }
      }
    } else if (category) {
      const safeCat = ['phim-le', 'phim-bo', 'hoat-hinh', 'tv-shows'].includes(category) ? category : 'phim-le';
      const [phimCat, nguonCat] = await Promise.all([
        fetchPhimApiList(
          `${PHIM_API}/v1/api/danh-sach/${safeCat}?page=${page}&sort_field=modified.time&sort_type=desc&limit=24`,
          blockedTerms
        ),
        withSoftTimeout(fetchNguonCList({ category: safeCat, page, blockedTerms, timeoutMs: 3200 }), 3400, []),
      ]);
      const seenCat = new Set();
      items = [];
      for (const m of [...phimCat, ...nguonCat]) {
        const k = `${m.source || 'phimapi'}::${m.slug}`;
        if (!seenCat.has(k)) {
          seenCat.add(k);
          items.push(m);
        }
      }
    } else {
      items = await fetchPhimApiList(`${PHIM_API}/danh-sach/phim-moi-cap-nhat-v3?page=${page}`, blockedTerms);
    }

    metric('catalog.browse', 1, { mode: country ? 'country' : category || 'latest', outcome: 'success' });
    return new Response(
      JSON.stringify({
        ok: true,
        count: items.length,
        page,
        countries: GLOBAL_COUNTRIES,
        items,
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
        },
      }
    );
  } catch (err) {
    console.error('[catalog/browse] error:', err);
    metric('catalog.browse', 1, { outcome: 'error' });
    return jsonResponse({ ok: false, error: err?.message || 'Browse failed' }, 500);
  } finally {
    metric('catalog.browse.duration_ms', performance.now() - startedAt);
  }
}

async function fetchCrossSourceBackupServers({
  slug = '',
  originTitle = '',
  viTitle = '',
  year = '',
  excludeSource = '',
  excludeSourceId = '',
  existingStreamUrls = new Set(),
  blockedTerms = [],
} = {}) {
  const backupServers = [];
  const stripSeasonTag = (s) => String(s || '').replace(/\s*\((?:season|phần|phan|part|tập)\s*\d+[^)]*\)/gi, '').trim();
  const cleanOrig = stripSeasonTag(originTitle);
  const cleanVi = stripSeasonTag(viTitle);
  const yearStr = String(year || '').slice(0, 4);

  const normMatch = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '');

  const origNorm = normMatch(cleanOrig);
  const viNorm = normMatch(cleanVi);
  if (!origNorm && !viNorm && !slug) return [];

  const tasks = [];

  // 1. If primary is NOT phimapi (e.g. MacCMS or NguonC), probe KKPhim for matching Vietnamese/International HLS servers
  if (excludeSource !== 'phimapi' && (slug || cleanOrig || cleanVi)) {
    tasks.push((async () => {
      let kk = slug && !/^\d+$/.test(slug)
        ? await fetchJsonSafe(`${PHIM_API}/phim/${encodeURIComponent(slug)}`, 1500)
        : null;
      if (!kk?.episodes?.length && (cleanOrig || cleanVi)) {
        const kw = cleanOrig || cleanVi;
        const sr = await fetchJsonSafe(`${PHIM_API}/v1/api/tim-kiem?keyword=${encodeURIComponent(kw)}&limit=4`, 1400);
        const list = sr?.data?.items || sr?.items || [];
        const hit = list.find((c) => {
          const co = normMatch(c?.origin_name);
          const cv = normMatch(c?.name);
          const yrOk = !yearStr || !c?.year || Math.abs(Number(c.year) - Number(yearStr)) <= 1;
          return yrOk && ((origNorm && co === origNorm) || (viNorm && cv === viNorm));
        });
        if (hit?.slug) {
          kk = await fetchJsonSafe(`${PHIM_API}/phim/${encodeURIComponent(hit.slug)}`, 1400);
        }
      }
      if (kk?.movie && !isBlockedContent(kk.movie, blockedTerms) && Array.isArray(kk.episodes)) {
        for (const srv of kk.episodes) {
          const eps = (srv?.server_data || []).filter((e) => e?.link_m3u8 && !existingStreamUrls.has(e.link_m3u8));
          if (eps.length) {
            eps.forEach((e) => existingStreamUrls.add(e.link_m3u8));
            backupServers.push({
              server_name: `KKPhim • ${srv.server_name || 'Backup'}`,
              episodes: eps,
            });
          }
        }
      }
    })());
  }

  // 2. Probe top 3 ultra-fast MacCMS sources by original title / Neon index
  if (cleanOrig && cleanOrig.length >= 2) {
    tasks.push((async () => {
      const dyn = await listDynamicSources({ onlyEnabled: true, skipOffline: true });
      const fastMac = dyn
        .filter((s) => (s.sourceType === 'MACCMS_JSON' || s.sourceType === 'MACCMS_V10') && s.id !== excludeSourceId)
        .slice(0, 3);
      await Promise.allSettled(
        fastMac.map(async (src) => {
          const sep = src.baseUrl.includes('?') ? '&' : '?';
          const url = `${src.baseUrl}${sep}ac=detail&wd=${encodeURIComponent(cleanOrig)}`;
          const json = await fetchJsonSafe(url, 1500);
          const hit = (Array.isArray(json?.list) ? json.list : []).find((v) => {
            if (!v || !String(v.vod_play_url || '').includes('.m3u8')) return false;
            const yrOk = !yearStr || !v.vod_year || Math.abs(Number(String(v.vod_year).slice(0, 4)) - Number(yearStr)) <= 1;
            if (!yrOk) return false;
            const vn = normMatch(v.vod_name);
            const vs = normMatch(v.vod_sub);
            return (origNorm && (vn === origNorm || vs.includes(origNorm))) || (viNorm && vn === viNorm);
          });
          if (!hit) return;
          const det = await resolveMacCmsDetail(src, String(hit.vod_id), blockedTerms);
          if (det && !det.blocked && Array.isArray(det.servers)) {
            for (const srv of det.servers.slice(0, 1)) {
              const eps = (srv.episodes || []).filter((e) => e.link_m3u8 && !existingStreamUrls.has(e.link_m3u8));
              if (eps.length) {
                eps.forEach((e) => existingStreamUrls.add(e.link_m3u8));
                backupServers.push({
                  server_name: `🌐 ${src.name}`,
                  episodes: eps,
                });
              }
            }
          }
        })
      );
    })());
  }

  await Promise.allSettled(tasks);
  return backupServers.slice(0, 4);
}

async function resolveMacCmsDetailEnriched(target, slug, blockedTerms) {
  const key = `maccms::${target.id}::${slug}`;
  const normSlug = normalizeMovieSlug(slug);
  // Parallelize MacCMS upstream fetch with Neon cached metadata + AI Glossary!
  const [detail, dbBundle] = await Promise.all([
    resolveMacCmsDetail(target, slug, blockedTerms),
    (async () => {
      try {
        await ensureSchema();
        const sql = getSql();
        const [rows, gRows] = await Promise.all([
          sql`SELECT name_orig, name_en, name_vi, name_th, name_zh, name_ko, content_en, content_vi, genres_json, countries_json FROM nki_catalog_items WHERE item_key = ${key} LIMIT 1`,
          sql`SELECT glossary_json FROM nki_movie_glossaries WHERE movie_slug = ${normSlug} LIMIT 1`,
        ]);
        return { cachedMeta: rows?.[0] || null, glossary: gRows?.[0]?.glossary_json || null };
      } catch {
        return { cachedMeta: null, glossary: null };
      }
    })(),
  ]);
  if (!detail) return null;
  if (detail.blocked) return { blocked: true };
  const { cachedMeta, glossary } = dbBundle;
  const existingUrls = new Set((detail.servers || []).flatMap((s) => (s.episodes || []).map((e) => e.link_m3u8)));
  const [similar, backupServers] = await Promise.all([
    withSoftTimeout(
      findSimilarMovies({
        slug,
        genres: Array.isArray(cachedMeta?.genres_json) ? cachedMeta.genres_json : [],
        countries: Array.isArray(cachedMeta?.countries_json) ? cachedMeta.countries_json : [],
        limit: 10,
        blockedTerms,
      }),
      1200,
      []
    ),
    withSoftTimeout(
      fetchCrossSourceBackupServers({
        originTitle: cachedMeta?.name_orig || detail.origin_name || detail.name,
        viTitle: cachedMeta?.name_vi || '',
        year: detail.year,
        excludeSource: 'maccms',
        excludeSourceId: target.id,
        existingStreamUrls: existingUrls,
        blockedTerms,
      }),
      1600,
      []
    ),
  ]);
  return {
    ...detail,
    origin_name: cachedMeta?.name_orig || detail.origin_name || detail.name,
    nameOrig: cachedMeta?.name_orig || detail.origin_name || '',
    nameEn: cachedMeta?.name_en || '',
    nameVi: cachedMeta?.name_vi || '',
    nameTh: cachedMeta?.name_th || '',
    nameZh: cachedMeta?.name_zh || detail.nameZh || '',
    nameKo: cachedMeta?.name_ko || '',
    contentEn: cachedMeta?.content_en || '',
    contentVi: cachedMeta?.content_vi || '',
    servers: [...(detail.servers || []), ...(backupServers || [])],
    glossary,
    similar,
  };
}

/**
 * Self-healing multi-source resolver: recovers MacCMS / Archive / Custom movies even when
 * an older Continue Watching or My List bookmark only stored `slug` (e.g. numeric vod_id `174008`)
 * without `source` / `sourceId`.
 */
async function autoResolveBySlugFallback(slug, blockedTerms) {
  await seedVerifiedBuiltinSources();
  const sources = await listDynamicSources({ onlyEnabled: false });

  // 1. Instant lookup in Neon Postgres catalog index (<20ms)
  try {
    await ensureSchema();
    const sql = getSql();
    const rows = await sql`
      SELECT source, source_id
      FROM nki_catalog_items
      WHERE slug = ${slug}
      ORDER BY updated_at DESC
      LIMIT 3
    `;
    for (const r of rows || []) {
      if (r.source === 'maccms' && r.source_id) {
        const target = sources.find((s) => s.id === r.source_id);
        if (target) {
          const det = await resolveMacCmsDetailEnriched(target, slug, blockedTerms);
          if (det) return det;
        }
      } else if (r.source === 'nguonc') {
        const det = await resolveNguonCDetail(slug, { sourceId: r.source_id || 'builtin_nguonc', blockedTerms });
        if (det) return det;
      } else if (r.source === 'hhpanda') {
        const det = await resolveHhPandaDetail(slug, { sourceId: r.source_id || 'builtin_hhpanda', blockedTerms });
        if (det) return det;
      } else if (r.source === 'peertube') {
        const det = await resolvePeerTubeDetail(slug, { sourceId: r.source_id || 'builtin_blender_open', blockedTerms });
        if (det) return det;
      } else if (r.source === 'archive') {
        const det = await resolveArchiveDetail(slug, blockedTerms);
        if (det) return det;
      }
    }
  } catch { /* non-fatal */ }

  // 2. Numeric vod_id (e.g. `174008`) -> probe verified MacCMS sources in parallel!
  if (/^\d{2,10}$/.test(slug)) {
    const macSources = sources.filter((s) => s.sourceType === 'MACCMS_JSON' || s.sourceType === 'MACCMS_V10');
    const results = await Promise.all(
      macSources.map(async (src) => {
        try {
          const det = await resolveMacCmsDetailEnriched(src, slug, blockedTerms);
          return det && !det.blocked && det.servers?.length ? det : null;
        } catch {
          return null;
        }
      })
    );
    const hit = results.find(Boolean);
    if (hit) return hit;
  }
  return null;
}

export async function handleCatalogDetail(request) {
  try {
    const url = new URL(request.url);
    const source = (url.searchParams.get('source') || 'phimapi').trim().toLowerCase();
    const slug = (url.searchParams.get('slug') || '').trim();
    const sourceId = (url.searchParams.get('sourceId') || '').trim();

    if (!slug) return jsonResponse({ error: 'slug is required' }, 400);

    const blockedTerms = await getCustomBlockedTerms();
    if (isBlockedContent({ slug, name: slug }, blockedTerms)) {
      return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
    }

    if (source === 'archive') {
      const detail = await resolveArchiveDetail(slug, blockedTerms);
      if (!detail) return jsonResponse({ error: 'Archive movie not found' }, 404);
      if (detail.blocked) return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
      return new Response(JSON.stringify({ ok: true, detail }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=600, stale-while-revalidate=1200',
        },
      });
    }

    if (source === 'peertube') {
      const detail = await resolvePeerTubeDetail(slug, { sourceId: sourceId || 'builtin_blender_open', blockedTerms });
      if (!detail) return jsonResponse({ error: 'PeerTube film not found' }, 404);
      if (detail.blocked) return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
      return cachedJsonResponse({ ok: true, detail }, 600, 1800);
    }

    if (source === 'hhpanda') {
      await seedVerifiedBuiltinSources();
      const sources = await listDynamicSources({ onlyEnabled: false });
      const target = sources.find((s) => s.id === sourceId);
      const detail = await resolveHhPandaDetail(slug, {
        baseUrl: target?.baseUrl || 'https://hhpanda.st',
        sourceId: target?.id || sourceId || 'builtin_hhpanda',
        blockedTerms,
      });
      if (!detail) return jsonResponse({ error: 'HHPanda movie not found' }, 404);
      if (detail.blocked) return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
      const existingUrls = new Set((detail.servers || []).flatMap((s) => (s.episodes || []).map((e) => e.link_m3u8).filter(Boolean)));
      const [similar, backupServers] = await Promise.all([
        withSoftTimeout(findSimilarMovies({ slug, genres: detail.genres || [], countries: detail.countries || [], limit: 10, blockedTerms }), 1200, []),
        withSoftTimeout(
          fetchCrossSourceBackupServers({
            slug,
            originTitle: detail.nameOrig || detail.origin_name,
            viTitle: detail.nameVi || detail.name,
            year: detail.year,
            excludeSource: 'hhpanda',
            existingStreamUrls: existingUrls,
            blockedTerms,
          }),
          1600,
          []
        ),
      ]);
      return cachedJsonResponse({
        ok: true,
        detail: {
          ...detail,
          servers: [...(detail.servers || []), ...(backupServers || [])],
          similar,
        },
      }, 300, 1800);
    }

    if (source === 'nguonc') {
      await seedVerifiedBuiltinSources();
      const sources = await listDynamicSources({ onlyEnabled: false });
      const target = sources.find((s) => s.id === sourceId);
      const detail = await resolveNguonCDetail(slug, {
        baseUrl: target?.baseUrl || undefined,
        sourceId: target?.id || sourceId || 'builtin_nguonc',
        blockedTerms,
      });
      if (!detail) return jsonResponse({ error: 'NguonC movie not found' }, 404);
      if (detail.blocked) return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
      const existingUrls = new Set((detail.servers || []).flatMap((s) => (s.episodes || []).map((e) => e.link_m3u8)));
      const [similar, backupServers] = await Promise.all([
        withSoftTimeout(findSimilarMovies({ slug, genres: detail.genres || [], countries: detail.countries || [], limit: 10, blockedTerms }), 1200, []),
        withSoftTimeout(
          fetchCrossSourceBackupServers({
            slug,
            originTitle: detail.origin_name,
            viTitle: detail.nameVi || detail.name,
            year: detail.year,
            excludeSource: 'nguonc',
            existingStreamUrls: existingUrls,
            blockedTerms,
          }),
          1600,
          []
        ),
      ]);
      return cachedJsonResponse({
        ok: true,
        detail: {
          ...detail,
          servers: [...(detail.servers || []), ...(backupServers || [])],
          similar,
        },
      }, 300, 1800);
    }

    if (source === 'maccms' || source === 'phimapi_custom') {
      await seedVerifiedBuiltinSources();
      const sources = await listDynamicSources({ onlyEnabled: false });
      const target = sources.find((s) => s.id === sourceId);

      if (source === 'maccms') {
        if (target) {
          const enriched = await resolveMacCmsDetailEnriched(target, slug, blockedTerms);
          if (enriched?.blocked) return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
          if (enriched) return cachedJsonResponse({ ok: true, detail: enriched }, 300, 1800);
        }
        // Fallback: recover if sourceId was empty or stale
        const recovered = await autoResolveBySlugFallback(slug, blockedTerms);
        if (recovered?.blocked) return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
        if (recovered) return cachedJsonResponse({ ok: true, detail: recovered }, 300, 1800);
        return jsonResponse({ error: 'Movie not found in MacCMS source' }, 404);
      }

      if (!target) return jsonResponse({ error: 'Custom source not found' }, 404);
      const base = target.baseUrl.replace(/\/+$/, '');
      const json = await fetchJsonSafe(`${base}/phim/${encodeURIComponent(slug)}`, 6000);
      const m = json?.movie;
      if (!m || (!m.name && !m.slug)) return jsonResponse({ error: 'Movie not found' }, 404);
      if (isBlockedContent(m, blockedTerms)) {
        return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
      }
      const servers = (json.episodes || [])
        .map((s) => ({
          server_name: s.server_name || target.name,
          episodes: (s.server_data || []).filter((e) => e.link_m3u8),
        }))
        .filter((s) => s.episodes.length);
      return cachedJsonResponse({
        ok: true,
        detail: {
          slug: m.slug || slug,
          source: 'phimapi_custom',
          sourceId: target.id,
          name: m.name || slug,
          origin_name: m.origin_name || '',
          year: m.year ? String(m.year) : '',
          quality: m.quality || 'FHD',
          time: m.time || '',
          content: stripHtml(m.content || ''),
          imdbId: String(m.imdb?.id || '').startsWith('tt') ? m.imdb.id : '',
          type: m.type || 'single',
          poster: normalizeImage(m.poster_url || m.thumb_url, base),
          backdrop: normalizeImage(m.thumb_url || m.poster_url, base),
          servers,
        },
      }, 300, 1800);
    }

    // If a numeric MacCMS vod_id (e.g. `174008`) arrives with default `source=phimapi`, recover it first!
    if (/^\d{2,10}$/.test(slug)) {
      const recovered = await autoResolveBySlugFallback(slug, blockedTerms);
      if (recovered?.blocked) return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
      if (recovered) return cachedJsonResponse({ ok: true, detail: recovered }, 300, 1800);
    }

    // Parallelize PhimAPI detail fetch + saved AI Glossary + cached multilingual titles lookup!
    const normSlug = normalizeMovieSlug(slug);
    const [json, dbExtra] = await Promise.all([
      fetchJsonSafe(`${PHIM_API}/phim/${encodeURIComponent(slug)}`, 6000),
      (async () => {
        try {
          await ensureSchema();
          const sql = getSql();
          const [gRows, cRows] = await Promise.all([
            sql`SELECT glossary_json FROM nki_movie_glossaries WHERE movie_slug = ${normSlug} LIMIT 1`,
            sql`SELECT name_orig, name_en, name_vi, name_th, name_zh, name_ko FROM nki_catalog_items WHERE slug = ${slug} LIMIT 1`,
          ]);
          return { glossary: gRows?.[0]?.glossary_json || null, cachedTitles: cRows?.[0] || null };
        } catch {
          return { glossary: null, cachedTitles: null };
        }
      })(),
    ]);
    const glossaryInit = dbExtra.glossary;
    const cachedTitles = dbExtra.cachedTitles;
    const m = json?.movie;
    if (!m || typeof m !== 'object' || (!m.name && !m.slug)) {
      // Fallback: check Neon catalog index (Archive / MacCMS) before returning 404!
      const recovered = await autoResolveBySlugFallback(slug, blockedTerms);
      if (recovered?.blocked) return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
      if (recovered) return cachedJsonResponse({ ok: true, detail: recovered }, 300, 1800);
      return jsonResponse({ error: 'Movie not found' }, 404);
    }
    if (isBlockedContent(m, blockedTerms)) {
      return jsonResponse({ error: 'Content blocked by VN-Safe anti-porn policy' }, 403);
    }
    const servers = (json.episodes || [])
      .map((s) => ({
        server_name: s.server_name || 'Server',
        episodes: (s.server_data || []).filter((e) => e.link_m3u8),
      }))
      .filter((s) => s.episodes.length);

    const genres = Array.isArray(m.category) ? m.category.map((c) => c?.name).filter(Boolean) : [];
    const countries = Array.isArray(m.country) ? m.country.map((c) => c?.name).filter(Boolean) : [];
    const actors = (Array.isArray(m.actor) ? m.actor : String(m.actor || '').split(','))
      .map((a) => String(a || '').trim())
      .filter((a) => a && a.length <= 60 && !/^đang cập nhật|unknown|n\/a$/i.test(a))
      .slice(0, 14);
    const directors = (Array.isArray(m.director) ? m.director : String(m.director || '').split(','))
      .map((d) => String(d || '').trim())
      .filter((d) => d && d.length <= 60 && !/^đang cập nhật|unknown|n\/a$/i.test(d))
      .slice(0, 6);
    const trailerUrl = String(m.trailer_url || '').trim();
    const voteAvg = Number(m.tmdb?.vote_average || 0);
    const glossary = glossaryInit;

    const cleanViName = cleanLocalizedViTitle(m.name || slug, m.origin_name || '');
    const existingUrls = new Set(servers.flatMap((s) => (s.episodes || []).map((e) => e.link_m3u8)));
    const [similar, backupServers] = await Promise.all([
      withSoftTimeout(
        findSimilarMovies({
          slug: m.slug || slug,
          genres,
          countries,
          limit: 10,
          blockedTerms,
        }),
        1200,
        []
      ),
      withSoftTimeout(
        fetchCrossSourceBackupServers({
          slug: m.slug || slug,
          originTitle: m.origin_name || '',
          viTitle: cleanViName,
          year: m.year ? String(m.year) : '',
          excludeSource: 'phimapi',
          existingStreamUrls: existingUrls,
          blockedTerms,
        }),
        1600,
        []
      ),
    ]);

    return cachedJsonResponse({
      ok: true,
      detail: {
        slug: m.slug || slug,
        source: 'phimapi',
        name: cleanViName || m.name || slug,
        nameOrig: cachedTitles?.name_orig || m.origin_name || '',
        nameEn: cachedTitles?.name_en || m.origin_name || '',
        nameVi: cachedTitles?.name_vi || cleanViName || m.name || '',
        nameTh: cachedTitles?.name_th || '',
        nameZh: cachedTitles?.name_zh || '',
        nameKo: cachedTitles?.name_ko || '',
        origin_name: cachedTitles?.name_orig || m.origin_name || cleanViName || m.name || '',
        year: m.year ? String(m.year) : '',
        quality: m.quality || 'FHD',
        episode_current: String(m.episode_current || (servers[0]?.episodes?.length ? `Tập ${servers[0].episodes.length}` : 'Full')),
        time: m.time || '',
        content: stripHtml(m.content || ''),
        imdbId: String(m.imdb?.id || '').startsWith('tt') ? m.imdb.id : '',
        tmdbScore: Number.isFinite(voteAvg) && voteAvg > 0 ? Math.round(voteAvg * 10) / 10 : 0,
        type: m.type || 'single',
        genres,
        countries,
        actors,
        directors,
        trailerUrl,
        glossary,
        poster: normalizeImage(m.poster_url || m.thumb_url),
        backdrop: normalizeImage(m.thumb_url || m.poster_url),
        servers: [...servers, ...(backupServers || [])],
        similar,
      },
    }, 300, 1800);
  } catch (err) {
    console.error('[catalog/detail] error:', err);
    return jsonResponse({ error: err?.message || 'Detail fetch failed' }, 500);
  }
}

/* ==================== SUBTITLE AUTO-DISCOVERY (CINEMETA IMDB + OPENSUBTITLES V3) & CORS PROXY ==================== */
const OS3_LANG_MAP = {
  vie: { code: 'vi', native: 'Tiếng Việt' },
  eng: { code: 'en', native: 'English' },
  tha: { code: 'th', native: 'ภาษาไทย' },
  chi: { code: 'zh', native: '简体中文' },
  zho: { code: 'zh', native: '简体中文' },
  zht: { code: 'zh-TW', native: '繁體中文' },
  kor: { code: 'ko', native: '한국어' },
  jpn: { code: 'ja', native: '日本語' },
  fre: { code: 'fr', native: 'Français' },
  fra: { code: 'fr', native: 'Français' },
  spa: { code: 'es', native: 'Español' },
  ger: { code: 'de', native: 'Deutsch' },
  deu: { code: 'de', native: 'Deutsch' },
  ind: { code: 'id', native: 'Bahasa Indonesia' },
  rus: { code: 'ru', native: 'Русский' },
  por: { code: 'pt', native: 'Português' },
  ita: { code: 'it', native: 'Italiano' },
  ara: { code: 'ar', native: 'العربية' },
  hin: { code: 'hi', native: 'हिन्दी' },
  may: { code: 'ms', native: 'Bahasa Melayu' },
  msa: { code: 'ms', native: 'Bahasa Melayu' },
};

function cleanTitleForImdbLookup(raw) {
  return String(raw || '')
    .split('/')[0]
    .replace(/\((?:season|phần|phan|tập|tap|part|vol)\s*\d+[^)]*\)/gi, '')
    .replace(/\b(?:season|phần|phan|part)\s*\d+\b/gi, '')
    .replace(/\(\d{4}\)/g, '')
    .replace(/[$@#^*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function resolveImdbViaCinemeta({ title, originTitle, year, isSeries }) {
  const queries = [...new Set([
    cleanTitleForImdbLookup(originTitle),
    cleanTitleForImdbLookup(title),
  ].filter((q) => q && q.length >= 2))];
  if (!queries.length) return '';

  const yearNum = Number(String(year || '').match(/\d{4}/)?.[0] || 0);
  const kinds = isSeries ? ['series', 'movie'] : ['movie', 'series'];

  for (const q of queries) {
    for (const kind of kinds) {
      const endpoint = `https://v3-cinemeta.strem.io/catalog/${kind}/top/search=${encodeURIComponent(q)}.json`;
      const data = await fetchJsonSafe(endpoint, 4200);
      const metas = Array.isArray(data?.metas) ? data.metas : [];
      if (!metas.length) continue;

      const qNorm = q.toLowerCase().replace(/[^a-z0-9\u00c0-\u024f\u4e00-\u9fff]+/g, ' ').trim();
      const qWords = new Set(qNorm.split(' ').filter((w) => w.length >= 2));

      let best = null;
      let bestScore = -1;
      for (const m of metas.slice(0, 8)) {
        const id = String(m?.id || '').trim();
        if (!id.startsWith('tt')) continue;
        const mName = String(m?.name || '').toLowerCase().replace(/[^a-z0-9\u00c0-\u024f\u4e00-\u9fff]+/g, ' ').trim();
        let score = 0;
        if (mName === qNorm) score += 100;
        else if (mName.includes(qNorm) || qNorm.includes(mName)) score += 60;
        else if (qWords.size) {
          let overlap = 0;
          for (const w of qWords) if (mName.includes(w)) overlap++;
          score += Math.round((overlap / qWords.size) * 45);
        }
        const mYear = Number(String(m?.releaseInfo || '').match(/\d{4}/)?.[0] || 0);
        if (yearNum && mYear) {
          const diff = Math.abs(mYear - yearNum);
          if (diff === 0) score += 28;
          else if (diff === 1) score += 16;
          else if (diff > 5) score -= 20;
        }
        if (score > bestScore) {
          bestScore = score;
          best = id;
        }
      }
      if (best && bestScore >= 40) return best;
    }
  }
  return '';
}

async function queryOpenSubtitlesTracks(imdbId, isSeries, season, episode) {
  if (!imdbId || !imdbId.startsWith('tt')) return [];
  const endpoints = isSeries
    ? [
        `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${season}:${episode}.json`,
        ...(season !== 1 || episode !== 1 ? [`https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:1:1.json`] : []),
        `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`,
      ]
    : [
        `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`,
        `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${season}:${episode}.json`,
      ];

  for (const ep of endpoints) {
    const data = await fetchJsonSafe(ep, 4800);
    const list = Array.isArray(data?.subtitles) ? data.subtitles : [];
    if (list.length > 0) return list;
  }
  return [];
}

export async function handleCatalogSubtitles(request) {
  const startedAt = performance.now();
  try {
    const url = new URL(request.url);
    let imdbId = String(url.searchParams.get('imdbId') || '').trim();
    const title = String(url.searchParams.get('title') || '').trim();
    const originTitle = String(url.searchParams.get('originTitle') || '').trim();
    const year = String(url.searchParams.get('year') || '').trim();
    const type = String(url.searchParams.get('type') || 'movie').trim().toLowerCase();
    const isSeries = type === 'series' || type === 'tv';
    const season = Math.max(1, Math.min(99, Number(url.searchParams.get('season') || 1) || 1));
    const episode = Math.max(1, Math.min(2000, Number(url.searchParams.get('episode') || 1) || 1));

    let lookupMode = 'direct_imdb';
    if (!imdbId || !/^tt\d{5,}$/.test(imdbId)) {
      lookupMode = 'cinemeta';
      imdbId = await resolveImdbViaCinemeta({ title, originTitle, year, isSeries });
    }

    const rawList = imdbId ? await queryOpenSubtitlesTracks(imdbId, isSeries, season, episode) : [];
    const seenUrls = new Set();
    const tracks = [];
    for (let idx = 0; idx < rawList.length; idx++) {
      const s = rawList[idx];
      if (!s || !s.url || !s.lang || seenUrls.has(s.url)) continue;
      seenUrls.add(s.url);
      const rawLang = String(s.lang).trim().toLowerCase();
      const mapped = OS3_LANG_MAP[rawLang] || { code: rawLang.slice(0, 2) || 'en', native: rawLang.toUpperCase() };
      const isUtf8 = String(s.url).toLowerCase().includes('utf8');
      tracks.push({
        id: String(s.id || `osv3_${idx}`),
        langCode: mapped.code,
        rawLang,
        label: `${mapped.native} (OpenSubtitles #${tracks.length + 1})`,
        url: s.url,
        proxyUrl: `/api/catalog/subproxy?url=${encodeURIComponent(s.url)}`,
        priority: (mapped.code === 'vi' ? 30 : mapped.code === 'en' ? 20 : 5) + (isUtf8 ? 5 : 0),
      });
    }

    tracks.sort((a, b) => b.priority - a.priority);
    const trimmed = tracks.slice(0, 30).map(({ priority, ...rest }) => rest);

    metric('catalog.subtitles', 1, { outcome: trimmed.length ? 'hit' : 'miss', lookup: lookupMode });
    return new Response(
      JSON.stringify({
        ok: true,
        imdbId: imdbId || '',
        resolvedViaCinemeta: lookupMode === 'cinemeta' && Boolean(imdbId),
        tracks: trimmed,
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...CORS_HEADERS,
          'Cache-Control': 'public, s-maxage=900, stale-while-revalidate=3600',
        },
      }
    );
  } catch (err) {
    console.error('[catalog/subtitles] error:', err);
    metric('catalog.subtitles', 1, { outcome: 'error', lookup: 'unknown' });
    return jsonResponse({ ok: false, tracks: [], error: err?.message || 'Subtitle lookup failed' }, 500);
  } finally {
    metric('catalog.subtitles.duration_ms', performance.now() - startedAt);
  }
}

function isAllowedSubProxyHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return false;
  return (
    h === 'opensubtitles-v3.strem.io' ||
    h.endsWith('.strem.io') ||
    h === 'dl.opensubtitles.org' ||
    h.endsWith('.opensubtitles.org') ||
    h === 'archive.org' ||
    h.endsWith('.archive.org')
  );
}

export async function handleCatalogSubProxy(request) {
  try {
    const url = new URL(request.url);
    const targetRaw = String(url.searchParams.get('url') || '').trim();
    if (!targetRaw) return jsonResponse({ error: 'url is required' }, 400);

    let parsed;
    try {
      parsed = new URL(targetRaw);
    } catch {
      return jsonResponse({ error: 'Invalid subtitle URL' }, 400);
    }
    if (parsed.protocol !== 'https:' || !isAllowedSubProxyHost(parsed.hostname)) {
      return jsonResponse({ error: 'Subtitle host not allowed' }, 403);
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8500);
    let upstream;
    try {
      upstream = await fetch(parsed.href, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'ChillFilm-NKI/3.6',
          Accept: 'text/plain, text/vtt, application/x-subrip, */*',
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (!upstream.ok) {
      return jsonResponse({ error: `Upstream subtitle HTTP ${upstream.status}` }, 502);
    }

    const buf = await upstream.arrayBuffer();
    if (buf.byteLength > 2_500_000) {
      return jsonResponse({ error: 'Subtitle file too large' }, 413);
    }

    let text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    // Fallback to Windows-1252/Latin1 if raw UTF-8 decode produced excessive replacement characters
    const replacementCount = (text.match(/\uFFFD/g) || []).length;
    if (replacementCount > 12) {
      try {
        text = new TextDecoder('windows-1252').decode(buf);
      } catch {
        // Keep UTF-8 text
      }
    }
    text = text.replace(/^\uFEFF/, '');

    return new Response(text, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      },
    });
  } catch (err) {
    console.error('[catalog/subproxy] error:', err);
    return jsonResponse({ error: err?.message || 'Subtitle proxy failed' }, 502);
  }
}

/* ==================== #2 AI CHARACTER & TERMINOLOGY GLOSSARY (NEON PERSISTENT) ==================== */
export async function handleCatalogGlossary(request) {
  const startedAt = performance.now();
  try {
    await ensureSchema();
    const sql = getSql();

    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      if (!body || !body.slug) return jsonResponse({ error: 'slug is required' }, 400);
      const slugKey = normalizeMovieSlug(body.slug);
      const terms = Array.isArray(body.terms)
        ? body.terms
            .filter((t) => t && t.src && t.dst)
            .slice(0, 30)
            .map((t) => ({
              src: String(t.src).trim().slice(0, 60),
              dst: String(t.dst).trim().slice(0, 80),
            }))
        : [];
      const tone = String(body.tone || '').trim().slice(0, 220);
      const payload = { terms, tone };
      const now = Date.now();
      await sql`
        INSERT INTO nki_movie_glossaries (movie_slug, glossary_json, updated_at)
        VALUES (${slugKey}, ${JSON.stringify(payload)}::jsonb, ${now})
        ON CONFLICT (movie_slug) DO UPDATE SET
          glossary_json = EXCLUDED.glossary_json,
          updated_at = EXCLUDED.updated_at
      `;
      metric('catalog.glossary', 1, { outcome: 'saved' });
      return jsonResponse({ ok: true, slug: slugKey, glossary: payload });
    }

    const url = new URL(request.url);
    const rawSlug = String(url.searchParams.get('slug') || '').trim();
    if (!rawSlug) return jsonResponse({ error: 'slug is required' }, 400);
    const slugKey = normalizeMovieSlug(rawSlug);
    const shouldGenerate = url.searchParams.get('generate') === '1';
    const forceRegen = url.searchParams.get('force') === '1';

    if (!forceRegen) {
      const rows = await sql`SELECT glossary_json, updated_at FROM nki_movie_glossaries WHERE movie_slug = ${slugKey} LIMIT 1`;
      if (rows?.[0]?.glossary_json && ((rows[0].glossary_json.terms || []).length > 0 || rows[0].glossary_json.tone)) {
        metric('catalog.glossary', 1, { outcome: 'cache_hit' });
        return cachedJsonResponse({ ok: true, slug: slugKey, cached: true, glossary: rows[0].glossary_json }, 300, 1800);
      }
    }

    if (!shouldGenerate) {
      return cachedJsonResponse({ ok: true, slug: slugKey, cached: false, glossary: { terms: [], tone: '' } }, 120, 600);
    }

    const aiCfg = await getServerGeminiConfig();
    if (!aiCfg?.apiKey) {
      metric('catalog.glossary', 1, { outcome: 'no_key' });
      return jsonResponse({ ok: true, slug: slugKey, cached: false, glossary: { terms: [], tone: '' } });
    }

    const title = String(url.searchParams.get('title') || rawSlug).trim();
    const originTitle = String(url.searchParams.get('originTitle') || '').trim();
    const synopsis = String(url.searchParams.get('synopsis') || '').trim();
    const genres = String(url.searchParams.get('genres') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const targetLang = String(url.searchParams.get('lang') || 'vi').trim();

    const glossary = await generateMovieGlossaryServerSide({
      title,
      originTitle,
      synopsis,
      genres,
      targetLang,
      apiKey: aiCfg.apiKey,
      preferredModel: aiCfg.defaultModel || 'gemini-flash-lite-latest',
    });

    if (glossary.terms.length > 0 || glossary.tone) {
      await sql`
        INSERT INTO nki_movie_glossaries (movie_slug, glossary_json, updated_at)
        VALUES (${slugKey}, ${JSON.stringify(glossary)}::jsonb, ${Date.now()})
        ON CONFLICT (movie_slug) DO UPDATE SET
          glossary_json = EXCLUDED.glossary_json,
          updated_at = EXCLUDED.updated_at
      `;
    }

    metric('catalog.glossary', 1, { outcome: glossary.terms.length ? 'generated' : 'empty' });
    return jsonResponse({ ok: true, slug: slugKey, cached: false, glossary });
  } catch (err) {
    console.error('[catalog/glossary] error:', err);
    metric('catalog.glossary', 1, { outcome: 'error' });
    return jsonResponse({ ok: false, error: err?.message || 'Glossary error' }, 500);
  } finally {
    metric('catalog.glossary.duration_ms', performance.now() - startedAt);
  }
}

/* ==================== #9 AI VIBE & MOOD NATURAL-LANGUAGE SEARCH ==================== */
export async function handleCatalogAiSearch(request) {
  const startedAt = performance.now();
  try {
    const url = new URL(request.url);
    const query = String(url.searchParams.get('q') || '').trim();
    if (!query || query.length < 2) {
      return jsonResponse({ ok: true, vibeSummary: '', items: [] });
    }

    const blockedTerms = await getCustomBlockedTerms();
    if (isBlockedContent({ name: query, slug: query }, blockedTerms)) {
      return jsonResponse({ ok: true, blocked: true, vibeSummary: 'Nội dung bị chặn theo chính sách VN-Safe.', items: [] });
    }

    const aiCfg = await getServerGeminiConfig();
    const parsed = aiCfg?.apiKey
      ? await parseAiVibeSearchQuery({ query, apiKey: aiCfg.apiKey, preferredModel: aiCfg.defaultModel || 'gemini-flash-lite-latest' })
      : { keywords: [query], genre: '', country: '', minYear: 0, vibeSummary: `Đang tìm kiếm "${query}"...` };

    const gMap = parsed.genre ? GENRE_MAP_PHIMAPI[parsed.genre] : null;
    const kwList = (parsed.keywords || [query]).slice(0, 3);

    const searches = [
      ...kwList.map((kw) => fetchPhimApiList(`${PHIM_API}/v1/api/tim-kiem?keyword=${encodeURIComponent(kw)}&limit=16`, blockedTerms)),
      ...kwList.slice(0, 2).map((kw) => searchCrawledCatalog({ query: kw, limit: 16, blockedTerms })),
    ];
    if (gMap?.slug) {
      searches.push(fetchPhimApiList(`${PHIM_API}/v1/api/the-loai/${encodeURIComponent(gMap.slug)}?page=1&sort_field=modified.time&sort_type=desc&limit=18`, blockedTerms));
    }
    if (parsed.country) {
      searches.push(fetchPhimApiList(`${PHIM_API}/v1/api/quoc-gia/${encodeURIComponent(parsed.country)}?page=1&sort_field=modified.time&sort_type=desc&limit=18`, blockedTerms));
    }

    const [batches, cloudSubSet] = await Promise.all([
      Promise.all(searches.map((p) => withSoftTimeout(p, 3200, []))),
      (async () => {
        try {
          await ensureSchema();
          const sql = getSql();
          const subRows = await sql`SELECT DISTINCT movie_slug FROM nki_subtitle_pool WHERE cue_count >= 3 LIMIT 400`;
          return new Set((subRows || []).map((r) => normalizeMovieSlug(r.movie_slug)));
        } catch {
          return new Set();
        }
      })(),
    ]);
    const seen = new Set();
    let merged = [];
    for (const batch of batches) {
      for (const item of batch || []) {
        if (!item || !item.slug) continue;
        const k = `${item.source || 'phimapi'}::${item.slug}`;
        if (seen.has(k)) continue;
        seen.add(k);
        merged.push(slimRowMovie(item));
      }
    }

    if (parsed.minYear > 1950) {
      const yearMatched = merged.filter((m) => Number(m.year || 0) >= parsed.minYear);
      if (yearMatched.length >= 4) merged = yearMatched;
    }

    const finalItems = filterSafeMovies(merged, blockedTerms)
      .slice(0, 36)
      .map((m) => (cloudSubSet.has(normalizeMovieSlug(m.slug)) ? { ...m, hasCloudSub: true } : m));

    metric('catalog.ai_search', 1, { outcome: finalItems.length ? 'hit' : 'miss' });
    return cachedJsonResponse({
      ok: true,
      vibeSummary: parsed.vibeSummary || `✨ AI đã lọc ${finalItems.length} phim hợp gu "${query}"`,
      parsed,
      items: finalItems,
    }, 600, 1800);
  } catch (err) {
    console.error('[catalog/ai-search] error:', err);
    metric('catalog.ai_search', 1, { outcome: 'error' });
    return jsonResponse({ ok: false, items: [], error: err?.message || 'AI search failed' }, 500);
  } finally {
    metric('catalog.ai_search.duration_ms', performance.now() - startedAt);
  }
}
