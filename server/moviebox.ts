import type { Request, Response } from 'express';
import { Readable } from 'stream';

export const MOVIEBOX_API_VERSION = '2.9.1';
const API_BASE = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const DEFAULT_HOST = process.env.MOVIEBOX_HOST?.trim() || 'moviebox.ph';
const KNOWN_HOSTS = (
  process.env.MOVIEBOX_HOSTS?.trim() ||
  'moviebox.ph,movie-box.co,movieboxonline.net,movieboxhd.net,123moviesfree.club,sflix.film,netnaija.film'
)
  .split(',')
  .map((h) => h.trim())
  .filter(Boolean);

const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 20000;
const PROBE_TIMEOUT_MS = 8000;
const DOMAIN_TTL_MS = 300_000;
const STREAM_CACHE_TTL_MS = 30_000;
const HOME_CACHE_TTL_MS = 300_000;
const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_SECONDS = 60;

const BASE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

const DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent': BASE_USER_AGENT,
  Referer: 'https://moviebox.ph/',
  Origin: 'https://moviebox.ph',
  'X-Client-Info': '{"timezone":"Asia/Dhaka"}',
  'X-Request-Lang': 'en',
  Accept: 'application/json',
  'Content-Type': 'application/json',
  'sec-ch-ua': '"Chromium";v="148", "Google Chrome";v="148", "Not/A)Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'cross-site',
};

const PLAYER_HEADERS: Record<string, string> = {
  'User-Agent': BASE_USER_AGENT,
  Accept: 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  'X-Client-Info': '{"timezone":"Asia/Dhaka"}',
  'X-Source': '',
};

export interface ProviderStatus {
  host: string;
  alive: boolean;
  consecutiveFailures: number;
  totalSuccess: number;
  totalFailure: number;
  lastSuccess: number;
  lastFailure: number;
  lastError: string | null;
  avgLatencyMs: number;
  circuitOpenUntil: number;
}

export interface MovieBoxStreamSource {
  id?: string;
  resolution: string | null;
  resolutions?: number;
  format: string;
  url: string;
  size?: number | string;
  duration?: number;
  codec?: string;
}

export interface MovieBoxCaption {
  id?: string;
  lan: string;
  lanName?: string;
  url: string;
  size?: number;
}

export interface MovieBoxSubjectItem {
  name: string;
  poster_url: string | null;
  slug: string;
  subject_id: string;
  badge?: string | null;
  rating?: string | number | null;
  release_date?: string | null;
  subject_type?: number | null;
}

interface ResolvedStreamInternal {
  domain: string;
  referer: string;
  se: number;
  ep: number;
  resolved_se: number;
  resolved_ep: number;
  data: {
    hasResource?: boolean;
    streams?: Array<{
      id?: string;
      resolutions?: number;
      format?: string;
      url?: string;
      size?: number | string;
      duration?: number;
      codecName?: string;
    }>;
    hls?: unknown[];
    dash?: Array<{ id?: string; format?: string; url?: string }>;
    freeNum?: number;
    limited?: boolean;
  };
}

const providerState = new Map<string, ProviderStatus>(
  KNOWN_HOSTS.map((host) => [
    host,
    {
      host,
      alive: true,
      consecutiveFailures: 0,
      totalSuccess: 0,
      totalFailure: 0,
      lastSuccess: 0,
      lastFailure: 0,
      lastError: null,
      avgLatencyMs: 0,
      circuitOpenUntil: 0,
    },
  ])
);

const bearerTokens = new Map<string, { token: string; fetchedAt: number }>();
const tokenInflight = new Map<string, Promise<string>>();
const homeCache = new Map<string, { ops: unknown[]; expiresAt: number }>();
const streamCache = new Map<
  string,
  { result: ResolvedStreamInternal; expiresAt: number }
>();
let domainCache: { value: string; expiresAt: number } = {
  value: '',
  expiresAt: 0,
};

function markSuccess(host: string, elapsedMs: number) {
  const st = providerState.get(host);
  if (!st) return;
  st.avgLatencyMs =
    st.avgLatencyMs > 0
      ? 0.7 * st.avgLatencyMs + 0.3 * elapsedMs
      : elapsedMs;
  st.alive = true;
  st.consecutiveFailures = 0;
  st.lastSuccess = Date.now();
  st.circuitOpenUntil = 0;
  st.totalSuccess += 1;
  st.lastError = null;
}

function markFailure(host: string, error: string) {
  const st = providerState.get(host);
  if (!st) return;
  st.consecutiveFailures += 1;
  st.lastFailure = Date.now();
  st.lastError = error.slice(0, 200);
  st.totalFailure += 1;
  if (st.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
    st.alive = false;
    st.circuitOpenUntil = Date.now() + CIRCUIT_BREAKER_SECONDS * 1000;
  }
}

function orderedCandidates(preferred?: string, strict = false): string[] {
  const now = Date.now();
  if (strict && preferred && providerState.has(preferred)) {
    return [preferred];
  }

  const ordered: string[] = [];
  const eligible = new Set<string>();
  for (const [host, st] of providerState.entries()) {
    if (st.circuitOpenUntil <= now) {
      eligible.add(host);
    }
  }

  if (preferred && eligible.has(preferred)) {
    ordered.push(preferred);
  }

  const healthy = Array.from(providerState.values())
    .filter((st) => !ordered.includes(st.host) && eligible.has(st.host) && st.alive)
    .sort((a, b) => (a.avgLatencyMs || 9999) - (b.avgLatencyMs || 9999));
  ordered.push(...healthy.map((s) => s.host));

  const rest = Array.from(providerState.values())
    .filter((st) => !ordered.includes(st.host) && eligible.has(st.host))
    .sort((a, b) => (a.avgLatencyMs || 9999) - (b.avgLatencyMs || 9999));
  ordered.push(...rest.map((s) => s.host));

  if (ordered.length === 0 && providerState.size > 0) {
    const fallback = Array.from(providerState.values()).sort(
      (a, b) =>
        a.circuitOpenUntil - b.circuitOpenUntil ||
        (a.avgLatencyMs || 9999) - (b.avgLatencyMs || 9999)
    )[0];
    if (fallback) ordered.push(fallback.host);
  }

  return ordered;
}

function addHostParam(path: string, host: string): string {
  const qIndex = path.indexOf('?');
  if (qIndex === -1) {
    return `${path}?host=${encodeURIComponent(host)}`;
  }
  const base = path.slice(0, qIndex);
  const params = new URLSearchParams(path.slice(qIndex + 1));
  params.set('host', host);
  return `${base}?${params.toString()}`;
}

function captureRotatedToken(host: string, resp: globalThis.Response): string | null {
  const xUser = resp.headers.get('x-user');
  if (!xUser) return null;
  try {
    const parsed = JSON.parse(xUser) as { token?: string };
    if (parsed.token) {
      bearerTokens.set(host, { token: parsed.token, fetchedAt: Date.now() });
      return parsed.token;
    }
  } catch {
    // Ignore malformed x-user header
  }
  return null;
}

async function fetchGuestToken(host: string): Promise<string> {
  try {
    // Intentionally omit sec-fetch-* headers so upstream issues x-user guest JWT
    const resp = await fetch(`${API_BASE}/home?host=${encodeURIComponent(host)}`, {
      method: 'GET',
      headers: {
        'User-Agent': BASE_USER_AGENT,
        Referer: 'https://moviebox.ph/',
      },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });

    if (!resp.ok) return '';
    const rotated = captureRotatedToken(host, resp);
    if (rotated) return rotated;

    const cookie = resp.headers.get('set-cookie') || '';
    const match = cookie.match(/token=([^;]+)/);
    if (match?.[1]) {
      bearerTokens.set(host, { token: match[1], fetchedAt: Date.now() });
      return match[1];
    }
  } catch {
    // Token harvest failed; caller falls back to next provider
  }
  return '';
}

async function getBearerToken(host: string): Promise<string> {
  const cached = bearerTokens.get(host);
  if (cached) return cached.token;

  const existing = tokenInflight.get(host);
  if (existing) return existing;

  const promise = fetchGuestToken(host).finally(() => {
    tokenInflight.delete(host);
  });
  tokenInflight.set(host, promise);
  return promise;
}

async function attemptBff(
  host: string,
  path: string,
  method: 'GET' | 'POST',
  payload?: Record<string, unknown>
): Promise<{ data: Record<string, unknown>; elapsedMs: number }> {
  let token = await getBearerToken(host);
  const headers: Record<string, string> = { ...DEFAULT_HEADERS };
  if (token) headers.Authorization = `Bearer ${token}`;

  const url = `${API_BASE}${addHostParam(path, host)}`;
  const start = Date.now();

  const runFetch = (hdrs: Record<string, string>) =>
    fetch(url, {
      method,
      headers: hdrs,
      body: method === 'POST' && payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

  let resp = await runFetch(headers);
  const rotated = captureRotatedToken(host, resp);
  if (rotated) {
    headers.Authorization = `Bearer ${rotated}`;
  }

  let isAuthFail = resp.status === 401;
  let bodyText: string | null = null;

  if (!isAuthFail && resp.status === 400) {
    bodyText = await resp.text();
    try {
      const parsed = JSON.parse(bodyText) as { message?: string };
      if ((parsed.message || '').toLowerCase().includes('invalid token')) {
        isAuthFail = true;
      }
    } catch {
      // Ignore parse error
    }
  }

  if (isAuthFail) {
    bearerTokens.delete(host);
    token = await getBearerToken(host);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      resp = await runFetch(headers);
      captureRotatedToken(host, resp);
      bodyText = null;
    }
  }

  if (resp.status === 429) {
    const retryAfter = Number(resp.headers.get('retry-after') || '1');
    const delayMs = Math.min(Number.isFinite(retryAfter) ? retryAfter * 1000 : 1000, 4000);
    await new Promise((r) => setTimeout(r, delayMs));
    resp = await runFetch(headers);
    bodyText = null;
  }

  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }

  const rawText = bodyText ?? (await resp.text());
  const data = JSON.parse(rawText) as Record<string, unknown>;
  return { data, elapsedMs: Date.now() - start };
}

export async function bffRequest(
  path: string,
  method: 'GET' | 'POST' = 'GET',
  payload?: Record<string, unknown>,
  preferredHost?: string,
  strictHost = false
): Promise<Record<string, unknown>> {
  const candidates = orderedCandidates(preferredHost, strictHost);
  if (candidates.length === 0) {
    const err = new Error('No MovieBox providers available') as Error & {
      status?: number;
    };
    err.status = 503;
    throw err;
  }

  let lastError = 'unknown';
  for (const host of candidates) {
    try {
      const { data, elapsedMs } = await attemptBff(host, path, method, payload);
      markSuccess(host, elapsedMs);
      return data;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      markFailure(host, message);
      lastError = `${host}: ${message}`;
      if (strictHost && host === preferredHost) break;
    }
  }

  const err = new Error(
    `All ${candidates.length} MovieBox providers failed. Last: ${lastError}`
  ) as Error & { status?: number };
  err.status = 502;
  throw err;
}

export async function getHomeOperatingList(host = DEFAULT_HOST): Promise<unknown[]> {
  const now = Date.now();
  const cached = homeCache.get(host);
  if (cached && now < cached.expiresAt) {
    return cached.ops;
  }

  const data = await bffRequest('/home', 'GET', undefined, host);
  const inner = (data.data as { operatingList?: unknown[] } | undefined) || {};
  const ops = inner.operatingList || [];

  if (homeCache.size > 32) {
    for (const [k, v] of homeCache.entries()) {
      if (v.expiresAt <= now) homeCache.delete(k);
    }
  }

  homeCache.set(host, { ops, expiresAt: now + HOME_CACHE_TTL_MS });
  return ops;
}

export async function getPlayerDomain(forceRefresh = false): Promise<string> {
  const now = Date.now();
  if (!forceRefresh && domainCache.value && now < domainCache.expiresAt) {
    return domainCache.value;
  }

  const data = await bffRequest('/media-player/get-domain');
  const rawDomain = typeof data.data === 'string' && data.data ? data.data : 'https://netfilm.world';
  const domain = rawDomain.replace(/\/+$/, '');
  domainCache = { value: domain, expiresAt: now + DOMAIN_TTL_MS };
  return domain;
}

function buildPlayerReferer(
  domain: string,
  detailPath: string,
  subjectId: string,
  se: number,
  ep: number
): string {
  return `${domain}/spa/videoPlayPage/movies/${detailPath}?id=${encodeURIComponent(
    subjectId
  )}&type=/movie/detail&detailSe=${se}&detailEp=${ep}&lang=en`;
}

async function playAttempt(
  domain: string,
  subjectId: string,
  detailPath: string,
  se: number,
  ep: number
): Promise<ResolvedStreamInternal> {
  const referer = buildPlayerReferer(domain, detailPath, subjectId, se, ep);
  const url = `${API_BASE}/subject/play?subjectId=${encodeURIComponent(
    subjectId
  )}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(
    detailPath
  )}&host=${encodeURIComponent(DEFAULT_HOST)}`;

  const token = await getBearerToken(DEFAULT_HOST);
  const headers: Record<string, string> = {
    'User-Agent': PLAYER_HEADERS['User-Agent'],
    Referer: referer,
    Accept: 'application/json',
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const resp = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const err = new Error(`player HTTP ${resp.status}`) as Error & { status?: number };
    err.status = 502;
    throw err;
  }

  captureRotatedToken(DEFAULT_HOST, resp);
  const json = (await resp.json()) as { data?: ResolvedStreamInternal['data'] };
  return {
    domain,
    referer,
    se,
    ep,
    resolved_se: se,
    resolved_ep: ep,
    data: json.data || {},
  };
}

async function resolveStreamUncached(
  subjectId: string,
  detailPath: string,
  se: number,
  ep: number
): Promise<ResolvedStreamInternal> {
  let lastError = 'unknown';

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const domain = await getPlayerDomain(attempt > 0);
      const result = await playAttempt(domain, subjectId, detailPath, se, ep);
      const has = Boolean(result.data?.hasResource);

      if (!has && se === 0 && ep === 0) {
        try {
          const series = await playAttempt(domain, subjectId, detailPath, 1, 1);
          if (series.data?.hasResource) {
            series.resolved_se = 1;
            series.resolved_ep = 1;
            return series;
          }
        } catch {
          // Ignore fallback miss
        }
      }

      if (!has && (se !== 0 || ep !== 0)) {
        try {
          const movie = await playAttempt(domain, subjectId, detailPath, 0, 0);
          if (movie.data?.hasResource) {
            movie.resolved_se = 0;
            movie.resolved_ep = 0;
            return movie;
          }
        } catch {
          // Ignore fallback miss
        }
      }

      return result;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt === 0) continue;
    }
  }

  const err = new Error(`Stream resolution failed: ${lastError}`) as Error & {
    status?: number;
  };
  err.status = 502;
  throw err;
}

export async function resolveStream(
  subjectId: string,
  detailPath: string,
  se: number,
  ep: number
): Promise<ResolvedStreamInternal> {
  const key = `${subjectId}|${detailPath}|${se}|${ep}`;
  const now = Date.now();
  const hit = streamCache.get(key);
  if (hit && now < hit.expiresAt) {
    return hit.result;
  }

  if (streamCache.size > 64) {
    for (const [k, v] of streamCache.entries()) {
      if (v.expiresAt <= now) streamCache.delete(k);
    }
  }

  const result = await resolveStreamUncached(subjectId, detailPath, se, ep);
  streamCache.set(key, { result, expiresAt: now + STREAM_CACHE_TTL_MS });
  return result;
}

export async function resolveCaptions(
  subjectId: string,
  detailPath: string,
  se: number,
  ep: number
): Promise<MovieBoxCaption[]> {
  const stream = await resolveStream(subjectId, detailPath, se, ep);
  const streams = stream.data.streams || [];
  const dash = stream.data.dash || [];

  let streamId: string | undefined;
  let streamFormat = 'MP4';

  if (streams.length > 0) {
    streamId = streams[0].id;
    streamFormat = streams[0].format || 'MP4';
  } else if (dash.length > 0) {
    streamId = dash[0].id;
    streamFormat = dash[0].format || 'DASH';
  }

  if (!streamId) return [];

  const capPath = `/subject/caption?format=${encodeURIComponent(
    streamFormat
  )}&id=${encodeURIComponent(streamId)}&subjectId=${encodeURIComponent(
    subjectId
  )}&detailPath=${encodeURIComponent(detailPath)}`;

  const data = await bffRequest(capPath);
  const inner = data.data;
  if (Array.isArray(inner)) return inner as MovieBoxCaption[];
  if (inner && typeof inner === 'object') {
    return ((inner as { captions?: MovieBoxCaption[] }).captions || []) as MovieBoxCaption[];
  }
  return [];
}

export function pickMp4Stream(
  streams: NonNullable<ResolvedStreamInternal['data']['streams']>,
  res: string
) {
  if (!streams || streams.length === 0) return null;
  if (!res || res === 'best') {
    return [...streams].sort(
      (a, b) => (Number(b.resolutions) || 0) - (Number(a.resolutions) || 0)
    )[0];
  }
  const target = res.endsWith('p') ? res.slice(0, -1) : res;
  return (
    streams.find((s) => String(s.resolutions) === target) ||
    [...streams].sort(
      (a, b) => (Number(b.resolutions) || 0) - (Number(a.resolutions) || 0)
    )[0]
  );
}

export function srtToVtt(srt: string): string {
  const text = srt.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const out: string[] = ['WEBVTT', ''];
  const tsRe =
    /^(\d{1,2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}),(\d{3})(.*)$/;
  const indexRe = /^\d+$/;

  for (const line of text.split('\n')) {
    const stripped = line.trim();
    if (indexRe.test(stripped)) continue;
    const m = stripped.match(tsRe);
    if (m) {
      out.push(`${m[1]}.${m[2]} --> ${m[3]}.${m[4]}${m[5]}`);
      continue;
    }
    if (!stripped) {
      if (out.length > 0 && out[out.length - 1] !== '') {
        out.push('');
      }
      continue;
    }
    out.push(line);
  }

  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }
  return `${out.join('\n')}\n`;
}

export function isAllowedExternalMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === '127.0.0.1' ||
      host.startsWith('127.') ||
      host.startsWith('0.') ||
      host === '::1' ||
      host === '::' ||
      host.startsWith('::ffff:') ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function searchMovieBox(
  q: string,
  page = 1,
  perPage = 20,
  host = DEFAULT_HOST
): Promise<{
  query: string;
  host: string;
  page: number;
  total: number;
  items: MovieBoxSubjectItem[];
}> {
  const data = await bffRequest(
    '/subject/search',
    'POST',
    { keyword: q, page, perPage },
    host
  );
  const inner = (data.data as Record<string, unknown>) || {};
  const raw = ((inner.items || inner.list || []) as Array<Record<string, unknown>>);

  const items: MovieBoxSubjectItem[] = raw
    .map((sub) => ({
      name: String(sub.title || ''),
      poster_url:
        ((sub.cover as { url?: string } | undefined)?.url as string | undefined) || null,
      slug: String(sub.detailPath || ''),
      subject_id: String(sub.subjectId || ''),
      badge: (sub.corner as string | undefined) || null,
      rating: (sub.imdbRatingValue as string | number | undefined) || null,
      release_date: (sub.releaseDate as string | undefined) || null,
      subject_type: (sub.subjectType as number | undefined) || null,
    }))
    .filter((item) => item.subject_id && item.slug);

  const pager = (inner.pager as { totalCount?: number } | undefined) || {};
  const total = Number(pager.totalCount || inner.total || items.length);
  return { query: q, host, page, total, items };
}

function normalizeTitleForCompare(title: string): string {
  return title
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\b(s\d+(?:\s*-\s*s?\d+)?|season\s*\d+)\b/gi, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function rankMovieBoxCandidates(
  items: MovieBoxSubjectItem[],
  targetTitle: string,
  targetYear?: number,
  targetKind?: 'film' | 'series'
): MovieBoxSubjectItem[] {
  const normTarget = normalizeTitleForCompare(targetTitle);

  // Filter out non-video subjects (e.g., subject_type 6 = audio/soundtrack) when video candidates exist
  const videoItems = items.filter(
    (item) => item.subject_type === 1 || item.subject_type === 2 || item.subject_type == null
  );
  const pool = videoItems.length > 0 ? videoItems : items;

  // Deduplicate by subject_id before ranking, preferring items whose year matches targetYear
  const byId = new Map<string, MovieBoxSubjectItem>();
  for (const item of pool) {
    const existing = byId.get(item.subject_id);
    if (!existing) {
      byId.set(item.subject_id, item);
      continue;
    }
    if (targetYear && item.release_date?.startsWith(String(targetYear))) {
      byId.set(item.subject_id, item);
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const score = (item: MovieBoxSubjectItem): number => {
      let s = 0;
      const normName = normalizeTitleForCompare(item.name);
      if (normName === normTarget) s += 100;
      else if (normName.startsWith(normTarget) || normTarget.startsWith(normName))
        s += 55;
      else if (normName.includes(normTarget)) s += 30;

      // Prefer original/untagged over [CAM], trailers, recaps, or soundtracks
      if (/\[cam\]/i.test(item.name)) s -= 25;
      if (/\b(soundtrack|ost|recap|trailer|teaser)\b/i.test(item.name)) s -= 60;
      if (item.subject_type && item.subject_type !== 1 && item.subject_type !== 2) {
        s -= 120;
      }

      if (targetYear && item.release_date) {
        const y = Number(String(item.release_date).slice(0, 4));
        if (y === targetYear) s += 35;
        else if (Math.abs(y - targetYear) <= 1) s += 15;
      }

      if (targetKind === 'film' && item.subject_type === 1) s += 20;
      if (targetKind === 'series' && item.subject_type === 2) s += 20;

      return s;
    };

    return score(b) - score(a);
  });
}

export async function probeProvider(host: string) {
  const start = Date.now();
  try {
    const resp = await fetch(`${API_BASE}/home?host=${encodeURIComponent(host)}`, {
      method: 'GET',
      headers: {
        'User-Agent': BASE_USER_AGENT,
        Referer: 'https://moviebox.ph/',
      },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const elapsedMs = Date.now() - start;
    if (resp.ok) {
      markSuccess(host, elapsedMs);
      return { host, alive: true, latency_ms: elapsedMs };
    }
    markFailure(host, `HTTP ${resp.status}`);
    return { host, alive: false, error: `HTTP ${resp.status}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    markFailure(host, msg);
    return { host, alive: false, error: msg.slice(0, 120) };
  }
}

export async function probeAllProviders() {
  return Promise.all(KNOWN_HOSTS.map((h) => probeProvider(h)));
}

export function resetAllProviders() {
  for (const st of providerState.values()) {
    st.alive = true;
    st.consecutiveFailures = 0;
    st.circuitOpenUntil = 0;
    st.lastError = null;
  }
  bearerTokens.clear();
  domainCache = { value: '', expiresAt: 0 };
}

export function getProvidersSnapshot() {
  const now = Date.now();
  const list = Array.from(providerState.values()).map((st) => ({
    host: st.host,
    alive: st.alive,
    circuit_open: st.circuitOpenUntil > now,
    consecutive_failures: st.consecutiveFailures,
    total_success: st.totalSuccess,
    total_failure: st.totalFailure,
    avg_latency_ms: Math.round(st.avgLatencyMs),
    last_error: st.lastError,
  }));

  return {
    default_host: DEFAULT_HOST,
    provider_count: list.length,
    healthy: list.filter((p) => p.alive && !p.circuit_open).length,
    degraded: list.filter((p) => !p.alive || p.circuit_open).length,
    providers: list,
    circuit_breaker: {
      threshold: CIRCUIT_BREAKER_THRESHOLD,
      window_seconds: CIRCUIT_BREAKER_SECONDS,
    },
  };
}

export function getHealthSnapshot() {
  const now = Date.now();
  const providersMap: Record<
    string,
    { alive: boolean; latency_ms: number; fails: number; circuit_open: boolean }
  > = {};
  for (const st of providerState.values()) {
    providersMap[st.host] = {
      alive: st.alive,
      latency_ms: Math.round(st.avgLatencyMs),
      fails: st.consecutiveFailures,
      circuit_open: st.circuitOpenUntil > now,
    };
  }

  return {
    status: 'ok',
    version: MOVIEBOX_API_VERSION,
    default_host: DEFAULT_HOST,
    known_hosts: KNOWN_HOSTS,
    providers: providersMap,
    tokens_cached: bearerTokens.size,
    domain_cached: domainCache.value || null,
    domain_expires_in: domainCache.expiresAt > now ? Math.round((domainCache.expiresAt - now) / 1000) : 0,
    stream_cache_size: streamCache.size,
    home_cache_size: homeCache.size,
  };
}

export async function handleStreamProxy(
  req: Request,
  res: Response,
  subjectId: string,
  detailPath: string,
  se: number,
  ep: number,
  resPref: string
) {
  const stream = await resolveStream(subjectId, detailPath, se, ep);
  const picked = pickMp4Stream(stream.data.streams || [], resPref);
  if (!picked?.url) {
    res.status(502).json({ error: `No MP4 source for res=${resPref}.` });
    return;
  }

  if (!isAllowedExternalMediaUrl(picked.url)) {
    res.status(502).json({ error: 'Upstream stream URL rejected by safety policy.' });
    return;
  }

  const reqHeaders: Record<string, string> = {
    'User-Agent': BASE_USER_AGENT,
    Referer: stream.referer,
    Accept: '*/*',
  };

  if (typeof req.headers.range === 'string' && req.headers.range) {
    reqHeaders.Range = req.headers.range;
  }

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  const upstreamResp = await fetch(picked.url, {
    method: 'GET',
    headers: reqHeaders,
    signal: abortController.signal,
  });

  if (upstreamResp.status >= 400 || !upstreamResp.body) {
    res
      .status(502)
      .json({ error: `Upstream stream error: ${upstreamResp.status}` });
    return;
  }

  const forwardHeaders = [
    'content-length',
    'content-type',
    'accept-ranges',
    'content-range',
    'etag',
    'last-modified',
  ];

  res.status(upstreamResp.status);
  for (const h of forwardHeaders) {
    const val = upstreamResp.headers.get(h);
    if (val) res.setHeader(h, val);
  }
  if (!upstreamResp.headers.get('content-type')) {
    res.setHeader('content-type', 'video/mp4');
  }
  res.setHeader('Cache-Control', 'no-store');

  const nodeStream = Readable.fromWeb(
    upstreamResp.body as unknown as import('stream/web').ReadableStream
  );
  nodeStream.on('error', () => {
    if (!res.headersSent) {
      res.status(502).end();
    } else {
      res.end();
    }
  });
  nodeStream.pipe(res);
}

export const MOVIEBOX_DOCS_SPEC = {
  name: 'MovieBox API Pro (Integrated TypeScript Port)',
  version: MOVIEBOX_API_VERSION,
  sourceRepo: 'https://github.com/faisaljs/Moviebox-API',
  author: 'Faisal (@faisaljs)',
  upstreamBase: API_BASE,
  capabilities: [
    'Pure REST BFF integration — zero HTML scraping or headless browsers',
    '7-mirror provider failover with per-host latency tracking & 60s circuit breaker',
    'Automated per-host guest JWT harvesting & rotated token capture',
    'Bidirectional movie (0,0) <-> series (1,1) stream resolution',
    'Range-aware MP4 stream passthrough proxy (206 Partial Content seeking)',
    'Inline SRT -> WebVTT subtitle conversion for HTML5 <track> captions',
  ],
  endpoints: [
    {
      group: 'Home & Browse',
      method: 'GET',
      path: '/api/moviebox/home',
      purpose: 'Featured sections and banners from MovieBox home feed',
    },
    {
      group: 'Home & Browse',
      method: 'GET',
      path: '/api/moviebox/home/all',
      purpose: 'Flattened, deduplicated home catalog feed',
    },
    {
      group: 'Home & Browse',
      method: 'GET',
      path: '/api/moviebox/sections',
      purpose: 'List every available home section and item count',
    },
    {
      group: 'Home & Browse',
      method: 'GET',
      path: '/api/moviebox/browse/{section}',
      purpose: 'Paginated direct access to any home section',
    },
    {
      group: 'Search & Metadata',
      method: 'GET',
      path: '/api/moviebox/search?q={query}&page=1',
      purpose: 'Full-text search across MovieBox subjects',
    },
    {
      group: 'Search & Metadata',
      method: 'GET',
      path: '/api/moviebox/search/suggest?q={query}&enrich=true',
      purpose: 'Typeahead suggestions with optional slug enrichment',
    },
    {
      group: 'Search & Metadata',
      method: 'GET',
      path: '/api/moviebox/detail/{slug}',
      purpose: 'Full metadata tree for a subject slug',
    },
    {
      group: 'Streams & Subtitles',
      method: 'GET',
      path: '/api/moviebox/resolve?title={title}&year={year}&kind=film|series&se=1&ep=1',
      purpose: 'Auto-match TMDB title to MovieBox subject and resolve MP4/HLS/DASH + captions',
    },
    {
      group: 'Streams & Subtitles',
      method: 'GET',
      path: '/api/moviebox/stream/{subjectId}?detail_path={slug}&se=1&ep=1',
      purpose: 'Direct video sources per resolution plus HLS/DASH manifests',
    },
    {
      group: 'Streams & Subtitles',
      method: 'GET',
      path: '/api/moviebox/stream/{subjectId}/proxy?detail_path={slug}&res=best',
      purpose: 'Range-aware MP4 passthrough with upstream Referer headers',
    },
    {
      group: 'Streams & Subtitles',
      method: 'GET',
      path: '/api/moviebox/stream/{subjectId}/captions?detail_path={slug}',
      purpose: 'Subtitle language list for episode or film',
    },
    {
      group: 'Streams & Subtitles',
      method: 'GET',
      path: '/api/moviebox/stream/{subjectId}/subtitles/{lang}?detail_path={slug}',
      purpose: 'Inline SRT to WebVTT (.vtt) conversion for HTML5 captions',
    },
    {
      group: 'Providers & Health',
      method: 'GET',
      path: '/api/moviebox/providers',
      purpose: 'Live provider mirror health and circuit breaker state',
    },
    {
      group: 'Providers & Health',
      method: 'POST',
      path: '/api/moviebox/providers/probe',
      purpose: 'Force-probe all 7 MovieBox mirror hosts immediately',
    },
    {
      group: 'Providers & Health',
      method: 'POST',
      path: '/api/moviebox/providers/reset',
      purpose: 'Reset circuit breakers, token cache, and player domain cache',
    },
    {
      group: 'Providers & Health',
      method: 'GET',
      path: '/api/moviebox/health',
      purpose: 'Liveness, cache metrics, and provider snapshot',
    },
  ],
};
