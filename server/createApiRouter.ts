import express, { Request, Response, Router } from 'express';
import { appConfig } from '../config/app.config';
import {
  MOVIEBOX_DOCS_SPEC,
  bffRequest,
  getHealthSnapshot,
  getHomeOperatingList,
  getMobileEpisodes,
  getMobileSubjectDetails,
  getMovieBoxAvailability,
  getProvidersSnapshot,
  handleStreamProxy,
  isAllowedExternalMediaUrl,
  probeAllProviders,
  rankMovieBoxCandidates,
  resetAllProviders,
  resolveCaptions,
  resolveStream,
  scoreMovieBoxCandidate,
  searchMobileMovieBox,
  searchMovieBox,
  sortMp4Streams,
  srtToVtt,
} from './moviebox';

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const CACHE_TTL_MS = 5 * 60 * 1000;

interface CacheEntry {
  expiresAt: number;
  data: unknown;
}

const tmdbCache = new Map<string, CacheEntry>();

export function getTmdbApiKey(): string | undefined {
  const key =
    process.env.TMDB_API_KEY?.trim() || appConfig.tmdbApiKey.trim();
  return key && key.length > 0 ? key : undefined;
}

async function fetchTmdb(
  endpointPath: string,
  params: Record<string, string | number> = {}
): Promise<unknown> {
  const apiKey = getTmdbApiKey();
  if (!apiKey) {
    const err = new Error('TMDB_API_KEY is not configured') as Error & {
      status?: number;
    };
    err.status = 503;
    throw err;
  }

  const url = new URL(`${TMDB_BASE_URL}${endpointPath}`);
  url.searchParams.set('api_key', apiKey);
  url.searchParams.set('language', 'en-US');
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, String(v));
  }

  const cacheKey = `${endpointPath}?${new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)])
  ).toString()}`;

  const cached = tmdbCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const response = await fetch(url.toString(), {
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    const err = new Error(`TMDB upstream error: ${response.status}`) as Error & {
      status?: number;
    };
    err.status = response.status >= 500 ? 502 : response.status;
    throw err;
  }

  const data = await response.json();
  tmdbCache.set(cacheKey, {
    expiresAt: Date.now() + CACHE_TTL_MS,
    data,
  });

  return data;
}

function isPositiveInt(val: string): boolean {
  return /^\d+$/.test(val) && Number(val) > 0;
}

function isSafeToken(val: string, maxLen = 180): boolean {
  return (
    typeof val === 'string' &&
    val.length >= 1 &&
    val.length <= maxLen &&
    /^[a-zA-Z0-9._-]+$/.test(val)
  );
}

function parseBoundedInt(
  raw: unknown,
  fallback: number,
  min = 0,
  max = 500
): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) return fallback;
  return num;
}

function normalizeBannerItem(item: Record<string, unknown>) {
  const subject = (item.subject as Record<string, unknown>) || {};
  const title = String(item.title || subject.title || '');
  if (!title || title.includes('Communities')) return null;
  const image = (item.image as { url?: string } | undefined) || {};
  const cover = (subject.cover as { url?: string } | undefined) || {};
  return {
    name: title,
    poster_url: image.url || cover.url || null,
    slug: String(item.detailPath || subject.detailPath || ''),
    subject_id: String(subject.subjectId || ''),
    badge: (subject.corner as string | undefined) || null,
  };
}

function normalizeSubjectItem(sub: Record<string, unknown>) {
  const cover = (sub.cover as { url?: string } | undefined) || {};
  return {
    name: String(sub.title || ''),
    poster_url: cover.url || null,
    slug: String(sub.detailPath || ''),
    subject_id: String(sub.subjectId || ''),
    badge: (sub.corner as string | undefined) || null,
    rating: (sub.imdbRatingValue as string | number | undefined) || null,
  };
}

export function createApiRouter(): Router {
  const router = express.Router();

  // Safe CORS support for decoupled frontend deployments (e.g. Vercel + VITE_API_URL)
  const allowedOrigins = (
    process.env.CORS_ORIGIN?.trim()
      ? process.env.CORS_ORIGIN.trim().split(',').map((o) => o.trim()).filter(Boolean)
      : appConfig.corsOrigins
  );
  router.use((req: Request, res: Response, next) => {
    const reqOrigin = req.headers.origin;
    if (allowedOrigins.includes('*')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    } else if (reqOrigin && allowedOrigins.includes(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Length, Content-Range, Accept-Ranges, Content-Type'
    );
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Health & config status
  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      tmdbConfigured: Boolean(getTmdbApiKey()),
      moviebox: getHealthSnapshot(),
    });
  });

  // ===========================================================================
  // TMDB API Routes
  // ===========================================================================
  router.get('/tmdb/discover', async (_req: Request, res: Response) => {
    try {
      const [
        trendingAll,
        popularMovies,
        topRatedMovies,
        popularSeries,
        movieGenres,
        tvGenres,
      ] = await Promise.all([
        fetchTmdb('/trending/all/week', { page: 1 }),
        fetchTmdb('/movie/now_playing', { page: 1 }),
        fetchTmdb('/movie/top_rated', { page: 1 }),
        fetchTmdb('/tv/top_rated', { page: 1 }),
        fetchTmdb('/genre/movie/list'),
        fetchTmdb('/genre/tv/list'),
      ]);

      res.json({
        trendingAll,
        popularMovies,
        topRatedMovies,
        popularSeries,
        movieGenres,
        tvGenres,
      });
    } catch (err) {
      const status = (err as { status?: number }).status || 500;
      res.status(status).json({
        error:
          status === 503
            ? 'TMDB_API_KEY is not configured on the server.'
            : 'Failed to load discovery feed from TMDB.',
      });
    }
  });

  router.get('/tmdb/browse', async (req: Request, res: Response) => {
    try {
      const mediaType = req.query.type === 'tv' ? 'tv' : 'movie';
      const rawPage = String(req.query.page || '1');
      const page = isPositiveInt(rawPage) ? Math.min(Number(rawPage), 100) : 1;

      const rawGenre =
        typeof req.query.genreId === 'string' ? req.query.genreId : '';
      const genreId = /^\d+$/.test(rawGenre) ? rawGenre : '';

      const sortMap: Record<string, string> = {
        popularity: 'popularity.desc',
        rating: 'vote_average.desc',
        year:
          mediaType === 'tv'
            ? 'first_air_date.desc'
            : 'primary_release_date.desc',
      };
      const sortKey =
        typeof req.query.sort === 'string' && req.query.sort in sortMap
          ? req.query.sort
          : 'popularity';

      const params: Record<string, string | number> = {
        page,
        sort_by: sortMap[sortKey],
        'vote_count.gte': sortKey === 'rating' ? 300 : 100,
        include_adult: 'false',
      };
      if (genreId) params.with_genres = genreId;

      const data = await fetchTmdb(`/discover/${mediaType}`, params);
      res.json(data);
    } catch (err) {
      const status = (err as { status?: number }).status || 500;
      res.status(status).json({ error: 'Failed to browse TMDB catalog.' });
    }
  });

  router.get('/tmdb/search', async (req: Request, res: Response) => {
    try {
      const rawQuery =
        typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!rawQuery || rawQuery.length > 100) {
        res.status(400).json({ error: 'Invalid search query.' });
        return;
      }
      const rawPage = String(req.query.page || '1');
      const page = isPositiveInt(rawPage) ? Math.min(Number(rawPage), 100) : 1;

      const data = await fetchTmdb('/search/multi', {
        query: rawQuery,
        page,
        include_adult: 'false',
      });
      res.json(data);
    } catch (err) {
      const status = (err as { status?: number }).status || 500;
      res.status(status).json({ error: 'Failed to search TMDB.' });
    }
  });

  router.get(
    '/tmdb/details/:mediaType/:id',
    async (req: Request, res: Response) => {
      try {
        const mediaType = req.params.mediaType;
        const id = req.params.id;
        if (
          (mediaType !== 'movie' && mediaType !== 'tv') ||
          !isPositiveInt(id)
        ) {
          res.status(400).json({ error: 'Invalid media type or ID.' });
          return;
        }

        const data = await fetchTmdb(`/${mediaType}/${id}`, {
          append_to_response: 'credits,recommendations,videos',
        });
        res.json(data);
      } catch (err) {
        const status = (err as { status?: number }).status || 500;
        res.status(status).json({ error: 'Failed to fetch TMDB title details.' });
      }
    }
  );

  router.get(
    '/tmdb/tv/:id/season/:seasonNumber',
    async (req: Request, res: Response) => {
      try {
        const { id, seasonNumber } = req.params;
        if (!isPositiveInt(id) || !/^\d+$/.test(seasonNumber)) {
          res.status(400).json({ error: 'Invalid series or season number.' });
          return;
        }

        const data = await fetchTmdb(`/tv/${id}/season/${seasonNumber}`);
        res.json(data);
      } catch (err) {
        const status = (err as { status?: number }).status || 500;
        res.status(status).json({ error: 'Failed to fetch TV season episodes.' });
      }
    }
  );

  // ===========================================================================
  // MovieBox API Pro Routes (Port of faisaljs/Moviebox-API v2.9.1)
  // ===========================================================================
  router.get('/moviebox/docs', (_req: Request, res: Response) => {
    res.json(MOVIEBOX_DOCS_SPEC);
  });

  router.get('/moviebox/health', (_req: Request, res: Response) => {
    res.json({
      ...getHealthSnapshot(),
      ...getMovieBoxAvailability(),
    });
  });

  router.get('/moviebox/status', (_req: Request, res: Response) => {
    const availability = getMovieBoxAvailability();
    res.status(availability.available ? 200 : 503).json(availability);
  });

  router.get('/moviebox/providers', (_req: Request, res: Response) => {
    res.json(getProvidersSnapshot());
  });

  router.post('/moviebox/providers/probe', async (_req: Request, res: Response) => {
    try {
      const results = await probeAllProviders();
      res.json({ probed: results.length, results, snapshot: getProvidersSnapshot() });
    } catch {
      res.status(502).json({ error: 'Failed to probe MovieBox providers.' });
    }
  });

  router.post('/moviebox/providers/reset', (_req: Request, res: Response) => {
    resetAllProviders();
    res.json({ reset: true, snapshot: getProvidersSnapshot() });
  });

  router.get('/moviebox/home', async (req: Request, res: Response) => {
    try {
      const host =
        typeof req.query.host === 'string' && isSafeToken(req.query.host, 80)
          ? req.query.host
          : undefined;
      const ops = (await getHomeOperatingList(host)) as Array<Record<string, unknown>>;
      const sections = [];
      for (const op of ops) {
        const opType = op.type;
        const title = String(op.title || 'Featured');
        if (opType === 'BANNER') {
          const banner = (op.banner as { items?: Array<Record<string, unknown>> }) || {};
          const items = (banner.items || [])
            .map(normalizeBannerItem)
            .filter(Boolean);
          sections.push({ section: 'Banner', count: items.length, items });
        } else if (
          opType === 'SUBJECTS_MOVIE' ||
          opType === 'SUBJECTS_TV' ||
          opType === 'SUBJECTS_ANIMATION'
        ) {
          const subjects = (op.subjects as Array<Record<string, unknown>>) || [];
          const items = subjects.map(normalizeSubjectItem).filter((i) => i.subject_id);
          sections.push({ section: title, count: items.length, items });
        }
      }
      res.json({ status: 'success', host: host || 'moviebox.ph', sections });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to load MovieBox home feed.' });
    }
  });

  router.get('/moviebox/home/all', async (req: Request, res: Response) => {
    try {
      const host =
        typeof req.query.host === 'string' && isSafeToken(req.query.host, 80)
          ? req.query.host
          : undefined;
      const ops = (await getHomeOperatingList(host)) as Array<Record<string, unknown>>;
      const items: Array<ReturnType<typeof normalizeSubjectItem>> = [];
      const seen = new Set<string>();

      for (const op of ops) {
        const opType = op.type;
        if (opType === 'BANNER') {
          const banner = (op.banner as { items?: Array<Record<string, unknown>> }) || {};
          for (const raw of banner.items || []) {
            const norm = normalizeBannerItem(raw);
            if (!norm?.subject_id || seen.has(norm.subject_id)) continue;
            seen.add(norm.subject_id);
            items.push({ ...norm, rating: null });
          }
        } else if (
          opType === 'SUBJECTS_MOVIE' ||
          opType === 'SUBJECTS_TV' ||
          opType === 'SUBJECTS_ANIMATION'
        ) {
          const subjects = (op.subjects as Array<Record<string, unknown>>) || [];
          for (const raw of subjects) {
            const norm = normalizeSubjectItem(raw);
            if (!norm.subject_id || seen.has(norm.subject_id)) continue;
            seen.add(norm.subject_id);
            items.push(norm);
          }
        }
      }
      res.json({ count: items.length, host: host || 'moviebox.ph', items });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to aggregate MovieBox feed.' });
    }
  });

  router.get('/moviebox/sections', async (_req: Request, res: Response) => {
    try {
      const ops = (await getHomeOperatingList()) as Array<Record<string, unknown>>;
      const sections = ops.map((op) => {
        const opType = String(op.type || '');
        const title = String(op.title || 'Featured');
        const count =
          opType === 'BANNER'
            ? ((op.banner as { items?: unknown[] })?.items || []).length
            : opType.startsWith('SUBJECTS_')
              ? ((op.subjects as unknown[]) || []).length
              : 0;
        return { section: title, type: opType, count };
      });
      res.json({ sections });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to list MovieBox sections.' });
    }
  });

  router.get('/moviebox/browse/:section', async (req: Request, res: Response) => {
    try {
      const section = String(req.params.section || '').trim();
      if (!section || section.length > 80) {
        res.status(400).json({ error: 'Invalid section name.' });
        return;
      }
      const page = parseBoundedInt(req.query.page, 1, 1, 50);
      const perPage = parseBoundedInt(req.query.per_page, 24, 1, 50);
      const ops = (await getHomeOperatingList()) as Array<Record<string, unknown>>;

      const matched: Array<ReturnType<typeof normalizeSubjectItem>> = [];
      for (const op of ops) {
        const opType = String(op.type || '');
        const title = String(op.title || '');
        if (!title.toLowerCase().includes(section.toLowerCase())) continue;
        if (!opType.startsWith('SUBJECTS_')) continue;
        const subjects = (op.subjects as Array<Record<string, unknown>>) || [];
        for (const raw of subjects) {
          const item = normalizeSubjectItem(raw);
          if (item.subject_id) matched.push(item);
        }
      }

      if (matched.length === 0) {
        res.status(404).json({ error: `No section matching "${section}".` });
        return;
      }

      const start = (page - 1) * perPage;
      res.json({
        section,
        page,
        per_page: perPage,
        total: matched.length,
        items: matched.slice(start, start + perPage),
      });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to browse MovieBox section.' });
    }
  });

  router.get('/moviebox/search', async (req: Request, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!q || q.length > 100) {
        res.status(400).json({ error: 'Invalid search query.' });
        return;
      }
      const page = parseBoundedInt(req.query.page, 1, 1, 50);
      const [h5Res, mobileRes] = await Promise.allSettled([
        searchMovieBox(q, page, 20),
        searchMobileMovieBox(q, page, 20),
      ]);

      const h5Items = h5Res.status === 'fulfilled' ? h5Res.value.items : [];
      const mobItems = mobileRes.status === 'fulfilled' ? mobileRes.value.items : [];
      if (h5Items.length === 0 && mobItems.length === 0) {
        res.json({ query: q, host: 'dual-layer', page, total: 0, items: [] });
        return;
      }

      const ranked = rankMovieBoxCandidates([...h5Items, ...mobItems], q);
      res.json({
        query: q,
        host: h5Res.status === 'fulfilled' ? h5Res.value.host : 'api6.aoneroom.com',
        page,
        total: Math.max(
          h5Res.status === 'fulfilled' ? h5Res.value.total : 0,
          mobItems.length
        ),
        items: ranked,
      });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to search MovieBox.' });
    }
  });

  router.get('/moviebox/mobile/search', async (req: Request, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!q || q.length > 100) {
        res.status(400).json({ error: 'Invalid search query.' });
        return;
      }
      const page = parseBoundedInt(req.query.page, 1, 1, 50);
      const data = await searchMobileMovieBox(q, page, 20);
      res.json(data);
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to search Mobile BFF.' });
    }
  });

  router.get('/moviebox/search/suggest', async (req: Request, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!q || q.length > 100) {
        res.status(400).json({ error: 'Invalid query.' });
        return;
      }
      const data = await bffRequest('/subject/search-suggest', 'POST', {
        keyword: q,
        perPage: 10,
      });
      const inner = (data.data as Record<string, unknown>) || {};
      const raw = (inner.items || inner.list || []) as Array<Record<string, unknown>>;
      const titles: string[] = [];
      for (const item of raw) {
        const subjectTitle = (item.subject as { title?: string } | undefined)?.title;
        const title = String(subjectTitle || item.word || item.title || item.keyword || '');
        if (title && !titles.includes(title)) titles.push(title);
      }
      res.json({
        query: q,
        count: titles.length,
        suggestions: titles.map((title) => ({ title })),
      });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to fetch suggestions.' });
    }
  });

  router.get('/moviebox/detail/:slug', async (req: Request, res: Response) => {
    try {
      const slug = req.params.slug;
      if (!isSafeToken(slug, 180)) {
        res.status(400).json({ error: 'Invalid slug.' });
        return;
      }
      const data = await bffRequest(
        `/detail?detailPath=${encodeURIComponent(slug)}`
      );
      res.json(data);
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to fetch MovieBox details.' });
    }
  });

  router.get('/moviebox/dubs/:subjectId', async (req: Request, res: Response) => {
    try {
      const subjectId = req.params.subjectId;
      if (!isSafeToken(subjectId, 64)) {
        res.status(400).json({ error: 'Invalid subjectId.' });
        return;
      }
      const details = await getMobileSubjectDetails(subjectId);
      res.json({
        subject_id: subjectId,
        title: details.title,
        dubs: details.dubs,
        resource_detectors: details.resourceDetectors,
      });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to load MovieBox audio dubs.' });
    }
  });

  router.get('/moviebox/episodes/:subjectId', async (req: Request, res: Response) => {
    try {
      const subjectId = req.params.subjectId;
      if (!isSafeToken(subjectId, 64)) {
        res.status(400).json({ error: 'Invalid subjectId.' });
        return;
      }
      const seasons = await getMobileEpisodes(subjectId);
      res.json({ subject_id: subjectId, seasons });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to load MovieBox episodes.' });
    }
  });

  // Smart TMDB -> MovieBox Dual-Layer auto-resolver (H5 + Mobile Signed BFF)
  router.get('/moviebox/resolve', async (req: Request, res: Response) => {
    try {
      const availability = getMovieBoxAvailability();
      if (!availability.available) {
        res.status(503).json({
          provider: 'MovieBox',
          success: false,
          unavailable: true,
          error:
            availability.reason ||
            'MovieBox provider is temporarily unavailable.',
          sources: [],
        });
        return;
      }

      const title =
        typeof req.query.title === 'string' ? req.query.title.trim() : '';
      const year = parseBoundedInt(req.query.year, 0, 1900, 2100);
      const kind = req.query.kind === 'series' ? 'series' : 'film';
      const defaultSe = kind === 'series' ? 1 : 0;
      const defaultEp = kind === 'series' ? 1 : 0;
      const se = parseBoundedInt(req.query.se, defaultSe, 0, 100);
      const ep = parseBoundedInt(req.query.ep, defaultEp, 0, 500);

      const explicitSid =
        typeof req.query.subjectId === 'string' ? req.query.subjectId.trim() : '';
      const explicitSlug =
        typeof req.query.detailPath === 'string' ? req.query.detailPath.trim() : '';

      let candidates: ReturnType<typeof rankMovieBoxCandidates> = [];
      let chosenSubjectId = '';
      let chosenSlug = '';
      let chosenName = title;

      if (explicitSid) {
        if (!isSafeToken(explicitSid, 64)) {
          res.status(400).json({ error: 'Invalid subjectId.' });
          return;
        }
        if (explicitSlug && !isSafeToken(explicitSlug, 180)) {
          res.status(400).json({ error: 'Invalid detailPath.' });
          return;
        }
        chosenSubjectId = explicitSid;
        chosenSlug = explicitSlug || explicitSid;
      } else {
        if (!title || title.length > 120) {
          res.status(400).json({ error: 'Title is required to resolve stream.' });
          return;
        }
        const [h5Res, mobileRes] = await Promise.allSettled([
          searchMovieBox(title, 1, 12),
          searchMobileMovieBox(title, 1, 12),
        ]);
        const combined = [
          ...(h5Res.status === 'fulfilled' ? h5Res.value.items : []),
          ...(mobileRes.status === 'fulfilled' ? mobileRes.value.items : []),
        ];
        candidates = rankMovieBoxCandidates(
          combined,
          title,
          year || undefined,
          kind
        );
        const bestScore =
          candidates.length > 0
            ? scoreMovieBoxCandidate(
                candidates[0],
                title,
                year || undefined,
                kind
              )
            : -100;
        if (candidates.length === 0 || bestScore < 55) {
          res.status(404).json({
            provider: 'MovieBox',
            success: false,
            error: `No MovieBox match found for "${title}".`,
            candidates: candidates.slice(0, 5),
            sources: [],
          });
          return;
        }
        chosenSubjectId = candidates[0].subject_id;
        chosenSlug = candidates[0].slug || candidates[0].subject_id;
        chosenName = candidates[0].name;
      }

      const [stream, subjectDetails] = await Promise.all([
        resolveStream(chosenSubjectId, chosenSlug, se, ep),
        getMobileSubjectDetails(chosenSubjectId).catch(() => ({
          title: chosenName,
          detailPath: chosenSlug,
          dubs: [],
          resourceDetectors: [],
        })),
      ]);

      const finalSlug =
        chosenSlug && chosenSlug !== chosenSubjectId
          ? chosenSlug
          : subjectDetails.detailPath || chosenSlug;

      const resolvedSe = stream.resolved_se;
      const resolvedEp = stream.resolved_ep;
      const captions = stream.data.hasResource
        ? await resolveCaptions(
            chosenSubjectId,
            finalSlug,
            resolvedSe,
            resolvedEp
          ).catch(() => [])
        : [];

      const normalizedSubtitles = captions.map((c) => {
        const qs = new URLSearchParams({
          se: String(resolvedSe),
          ep: String(resolvedEp),
        });
        if (finalSlug) qs.set('detail_path', finalSlug);
        return {
          language: c.lanName || c.lan.toUpperCase(),
          code: c.lan,
          format: 'vtt' as const,
          url: `/api/moviebox/stream/${encodeURIComponent(
            chosenSubjectId
          )}/subtitles/${encodeURIComponent(c.lan)}?${qs.toString()}`,
        };
      });

      const rawSources = (stream.data.streams || []).map((s) => {
        const resLabel = s.resolutions
          ? `${String(s.resolutions).replace(/p$/i, '')}p`
          : 'best';
        const codec = String(s.codecName || 'h264');
        const proxyQs = new URLSearchParams({
          se: String(resolvedSe),
          ep: String(resolvedEp),
          res: resLabel,
          codec,
        });
        if (finalSlug) proxyQs.set('detail_path', finalSlug);
        const proxyUrl = `/api/moviebox/stream/${encodeURIComponent(
          chosenSubjectId
        )}/proxy?${proxyQs.toString()}`;

        return {
          id: s.id,
          quality: resLabel,
          resolution: resLabel,
          resolutions: s.resolutions,
          format: 'mp4',
          url: proxyUrl,
          size: s.size,
          duration: s.duration,
          codec,
          sourceKind: s.sourceKind,
          subtitles: normalizedSubtitles,
        };
      });
      const sources = sortMp4Streams(rawSources);
      const hasPlayableSources = Boolean(stream.data.hasResource && sources.length > 0);

      res.json({
        provider: 'MovieBox',
        success: hasPlayableSources,
        matched: {
          subject_id: chosenSubjectId,
          detail_path: finalSlug,
          name: chosenName || subjectDetails.title || title,
          backend: stream.backend,
        },
        candidates: candidates.slice(0, 8),
        dubs: subjectDetails.dubs,
        se: resolvedSe,
        ep: resolvedEp,
        has_resource: hasPlayableSources,
        sources,
        hls: stream.data.hls || [],
        dash: stream.data.dash || [],
        captions,
      });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      const message =
        err instanceof Error ? err.message : 'Failed to resolve MovieBox stream.';
      res.status(status).json({
        provider: 'MovieBox',
        success: false,
        unavailable: status === 503,
        error: message,
        sources: [],
      });
    }
  });

  router.get('/moviebox/stream/:subjectId', async (req: Request, res: Response) => {
    try {
      const subjectId = req.params.subjectId;
      const rawDetail =
        typeof req.query.detail_path === 'string'
          ? req.query.detail_path.trim()
          : '';
      const detailPath = rawDetail || subjectId;
      if (!isSafeToken(subjectId, 64) || !isSafeToken(detailPath, 180)) {
        res.status(400).json({ error: 'Invalid subjectId or detail_path.' });
        return;
      }

      const se = parseBoundedInt(req.query.se, 1, 0, 100);
      const ep = parseBoundedInt(req.query.ep, 1, 0, 500);
      const stream = await resolveStream(subjectId, detailPath, se, ep);
      const data = stream.data;

      res.json({
        subject_id: subjectId,
        backend: stream.backend,
        se: stream.resolved_se,
        ep: stream.resolved_ep,
        requested_se: se,
        requested_ep: ep,
        fell_back_to_movie: stream.resolved_se !== se || stream.resolved_ep !== ep,
        has_resource: Boolean(data.hasResource),
        sources: sortMp4Streams(
          (data.streams || []).map((s) => ({
            resolution: s.resolutions ? `${String(s.resolutions).replace(/p$/i, '')}p` : null,
            resolutions: s.resolutions,
            format: s.format,
            url: s.url,
            size: s.size,
            duration: s.duration,
            codec: s.codecName,
          }))
        ),
        hls: data.hls || [],
        dash: data.dash || [],
        free_episodes: data.freeNum,
        limited: Boolean(data.limited),
      });
    } catch (err) {
      const status = (err as { status?: number }).status || 502;
      res.status(status).json({ error: 'Failed to resolve MovieBox streams.' });
    }
  });

  router.get(
    '/moviebox/stream/:subjectId/proxy',
    async (req: Request, res: Response) => {
      try {
        const subjectId = req.params.subjectId;
        const rawDetail =
          typeof req.query.detail_path === 'string'
            ? req.query.detail_path.trim()
            : '';
        const detailPath = rawDetail || subjectId;
        if (!isSafeToken(subjectId, 64) || !isSafeToken(detailPath, 180)) {
          res.status(400).json({ error: 'Invalid subjectId or detail_path.' });
          return;
        }
        const se = parseBoundedInt(req.query.se, 1, 0, 100);
        const ep = parseBoundedInt(req.query.ep, 1, 0, 500);
        const resPref =
          typeof req.query.res === 'string' && /^[a-zA-Z0-9]{1,12}$/.test(req.query.res)
            ? req.query.res
            : 'best';
        const codecPref =
          typeof req.query.codec === 'string' &&
          /^[a-zA-Z0-9._-]{1,16}$/.test(req.query.codec)
            ? req.query.codec
            : undefined;

        await handleStreamProxy(
          req,
          res,
          subjectId,
          detailPath,
          se,
          ep,
          resPref,
          codecPref
        );
      } catch (err) {
        if (!res.headersSent) {
          const status = (err as { status?: number }).status || 502;
          res.status(status).json({ error: 'Stream proxy error.' });
        }
      }
    }
  );

  router.get(
    '/moviebox/stream/:subjectId/captions',
    async (req: Request, res: Response) => {
      try {
        const subjectId = req.params.subjectId;
        const rawDetail =
          typeof req.query.detail_path === 'string'
            ? req.query.detail_path.trim()
            : '';
        const detailPath = rawDetail || subjectId;
        if (!isSafeToken(subjectId, 64) || !isSafeToken(detailPath, 180)) {
          res.status(400).json({ error: 'Invalid subjectId or detail_path.' });
          return;
        }
        const se = parseBoundedInt(req.query.se, 1, 0, 100);
        const ep = parseBoundedInt(req.query.ep, 1, 0, 500);

        const stream = await resolveStream(subjectId, detailPath, se, ep);
        const captions = await resolveCaptions(
          subjectId,
          detailPath,
          stream.resolved_se,
          stream.resolved_ep
        );
        res.json({
          subject_id: subjectId,
          se: stream.resolved_se,
          ep: stream.resolved_ep,
          count: captions.length,
          captions,
        });
      } catch (err) {
        const status = (err as { status?: number }).status || 502;
        res.status(status).json({ error: 'Failed to load captions.' });
      }
    }
  );

  router.get(
    '/moviebox/stream/:subjectId/subtitles/:lang',
    async (req: Request, res: Response) => {
      try {
        const subjectId = req.params.subjectId;
        const lang = req.params.lang;
        const rawDetail =
          typeof req.query.detail_path === 'string'
            ? req.query.detail_path.trim()
            : '';
        const detailPath = rawDetail || subjectId;

        if (
          !isSafeToken(subjectId, 64) ||
          !isSafeToken(lang, 24) ||
          !isSafeToken(detailPath, 180)
        ) {
          res.status(400).json({ error: 'Invalid subtitle parameters.' });
          return;
        }

        const se = parseBoundedInt(req.query.se, 1, 0, 100);
        const ep = parseBoundedInt(req.query.ep, 1, 0, 500);
        const captions = await resolveCaptions(subjectId, detailPath, se, ep);

        const match = captions.find(
          (c) => (c.lan || '').toLowerCase() === lang.toLowerCase()
        );
        if (!match?.url || !isAllowedExternalMediaUrl(match.url)) {
          res.status(404).json({ error: `No caption for language: ${lang}` });
          return;
        }

        const srtResp = await fetch(match.url, {
          signal: AbortSignal.timeout(15000),
        });
        if (!srtResp.ok) {
          res.status(502).json({ error: 'Failed to fetch caption file.' });
          return;
        }

        const srtText = await srtResp.text();
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `inline; filename="${lang}.vtt"`
        );
        res.send(srtToVtt(srtText));
      } catch (err) {
        const status = (err as { status?: number }).status || 502;
        res.status(status).json({ error: 'Subtitle conversion failed.' });
      }
    }
  );

  return router;
}
