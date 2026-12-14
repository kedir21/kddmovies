import crypto from 'crypto';
import type { Request, Response } from 'express';
import { Readable } from 'stream';
import { appConfig } from '../config/app.config';

export const MOVIEBOX_API_VERSION = '2.9.1 + Internal BFF v4';
const API_BASE = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const DEFAULT_HOST =
  process.env.MOVIEBOX_HOST?.trim() || appConfig.movieboxHost || 'moviebox.ph';
const KNOWN_HOSTS = process.env.MOVIEBOX_HOSTS?.trim()
  ? process.env.MOVIEBOX_HOSTS.trim()
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean)
  : appConfig.movieboxHosts;

// Mobile/TV Internal BFF edge cluster from OFFICIAL_API_DOCUMENTATION.md
const MOBILE_HOST_POOL = process.env.MOVIEBOX_MOBILE_HOSTS?.trim()
  ? process.env.MOVIEBOX_MOBILE_HOSTS.trim()
      .split(',')
      .map((u) => u.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  : appConfig.movieboxMobileHosts;

const WEB_MIRROR_DOMAINS = [
  'https://123moviesfree.club',
  'https://movie-box.co',
  'https://movieboxonline.net',
  'https://sflix.film',
  'https://netnaija.film',
  'https://movieboxhd.net',
  'https://h5-api.aoneroom.com',
];

const GATEWAY_SECRET_ONLINE =
  process.env.MOVIEBOX_GATEWAY_SECRET?.trim() ||
  appConfig.movieboxGatewaySecret.trim() ||
  '76iRl07s0xSN9jqmEWAt79EBJZulIQIsV64FZr2O';
const STOCK_CERT_SHA256 =
  '03d4b741632d136bc23e2de4c6adcdb7712f1980b619c183221801730bbd0410';
const BUILD_TAG_SALT = 'oneroom';
const GATEWAY_APP_ID = '4U01pxRu278GqCZKY9';
const SIGNATURE_BODY_MAX_BYTES = 102_400;

const REQUEST_TIMEOUT_MS =
  Number(process.env.REQUEST_TIMEOUT_MS) || appConfig.requestTimeoutMs || 20000;
const PROBE_TIMEOUT_MS = 8000;
const DOMAIN_TTL_MS = 300_000;
const STREAM_CACHE_TTL_MS = 30_000;
const HOME_CACHE_TTL_MS = 300_000;
const DETAIL_CACHE_TTL_MS = 300_000;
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
  resolutions?: number | string;
  format: string;
  url: string;
  size?: number | string;
  duration?: number;
  codec?: string;
  sourceKind?: 'h5' | 'mobile-resource' | 'mobile-playinfo';
  signCookie?: string;
}

export interface MovieBoxCaption {
  id?: string;
  lan: string;
  lanName?: string;
  url: string;
  size?: number | string;
}

export interface MovieBoxDubVariant {
  subject_id: string;
  lan_name: string;
  lan_code: string;
  original: boolean;
  type: number;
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
  backend?: 'h5' | 'mobile';
}

interface ResolvedStreamInternal {
  domain: string;
  referer: string;
  se: number;
  ep: number;
  resolved_se: number;
  resolved_ep: number;
  backend: 'h5' | 'mobile';
  signCookie?: string;
  primaryStreamId?: string;
  data: {
    hasResource?: boolean;
    streams?: Array<{
      id?: string;
      resolutions?: number | string;
      format?: string;
      url?: string;
      size?: number | string;
      duration?: number;
      codecName?: string;
      sourceKind?: 'h5' | 'mobile-resource' | 'mobile-playinfo';
      signCookie?: string;
    }>;
    hls?: unknown[];
    dash?: Array<{
      id?: string;
      format?: string;
      url?: string;
      resolutions?: string;
      codecName?: string;
      signCookie?: string;
    }>;
    freeNum?: number;
    limited?: boolean;
  };
}

function createProviderMap(hosts: string[]): Map<string, ProviderStatus> {
  return new Map<string, ProviderStatus>(
    hosts.map((host) => [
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
}

const providerState = createProviderMap(KNOWN_HOSTS);
const mobileProviderState = createProviderMap(MOBILE_HOST_POOL);

const bearerTokens = new Map<string, { token: string; fetchedAt: number }>();
const tokenInflight = new Map<string, Promise<string>>();

let mobileTokenCache: { token: string; userId: string; fetchedAt: number } | null = null;
let mobileTokenInflight: Promise<string> | null = null;

const homeCache = new Map<string, { ops: unknown[]; expiresAt: number }>();
const streamCache = new Map<
  string,
  { result: ResolvedStreamInternal; expiresAt: number }
>();
const detailCache = new Map<
  string,
  { dubs: MovieBoxDubVariant[]; title: string; expiresAt: number }
>();
let domainCache: { value: string; expiresAt: number } = {
  value: '',
  expiresAt: 0,
};

function markMapSuccess(
  stateMap: Map<string, ProviderStatus>,
  host: string,
  elapsedMs: number
) {
  const st = stateMap.get(host);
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

function markMapFailure(
  stateMap: Map<string, ProviderStatus>,
  host: string,
  error: string
) {
  const st = stateMap.get(host);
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

function orderedMapCandidates(
  stateMap: Map<string, ProviderStatus>,
  preferred?: string,
  strict = false
): string[] {
  const now = Date.now();
  if (strict && preferred && stateMap.has(preferred)) {
    return [preferred];
  }

  const ordered: string[] = [];
  const eligible = new Set<string>();
  for (const [host, st] of stateMap.entries()) {
    if (st.circuitOpenUntil <= now) {
      eligible.add(host);
    }
  }

  if (preferred && eligible.has(preferred)) {
    ordered.push(preferred);
  }

  const healthy = Array.from(stateMap.values())
    .filter((st) => !ordered.includes(st.host) && eligible.has(st.host) && st.alive)
    .sort((a, b) => (a.avgLatencyMs || 9999) - (b.avgLatencyMs || 9999));
  ordered.push(...healthy.map((s) => s.host));

  const rest = Array.from(stateMap.values())
    .filter((st) => !ordered.includes(st.host) && eligible.has(st.host))
    .sort((a, b) => (a.avgLatencyMs || 9999) - (b.avgLatencyMs || 9999));
  ordered.push(...rest.map((s) => s.host));

  if (ordered.length === 0 && stateMap.size > 0) {
    const fallback = Array.from(stateMap.values()).sort(
      (a, b) =>
        a.circuitOpenUntil - b.circuitOpenUntil ||
        (a.avgLatencyMs || 9999) - (b.avgLatencyMs || 9999)
    )[0];
    if (fallback) ordered.push(fallback.host);
  }

  return ordered;
}

// =============================================================================
// Layer 1: H5 Web BFF (`h5-api.aoneroom.com/wefeed-h5api-bff`)
// =============================================================================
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
  const candidates = orderedMapCandidates(providerState, preferredHost, strictHost);
  if (candidates.length === 0) {
    const err = new Error('No MovieBox H5 providers available') as Error & {
      status?: number;
    };
    err.status = 503;
    throw err;
  }

  let lastError = 'unknown';
  for (const host of candidates) {
    try {
      const { data, elapsedMs } = await attemptBff(host, path, method, payload);
      markMapSuccess(providerState, host, elapsedMs);
      return data;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      markMapFailure(providerState, host, message);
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

// =============================================================================
// Layer 2: Mobile / TV Internal Signed BFF (`wefeed-mobile-bff` / `x-tr-signature`)
// =============================================================================
function md5Hex(input: string | Buffer): string {
  return crypto.createHash('md5').update(input).digest('hex');
}

export function generateTrSignature(
  method: string,
  fullUrl: string,
  bodyStr = '',
  timestampMs = Date.now()
): string {
  const parsed = new URL(fullUrl);
  const queryEntries = Array.from(parsed.searchParams.entries()).sort((a, b) =>
    a[0].localeCompare(b[0])
  );
  const resource =
    queryEntries.length > 0
      ? `${parsed.pathname}?${queryEntries.map(([k, v]) => `${k}=${v}`).join('&')}`
      : parsed.pathname;

  const bodyBuf = Buffer.from(bodyStr || '', 'utf8');
  const bodyMd5 =
    bodyBuf.length > 0
      ? md5Hex(bodyBuf.subarray(0, SIGNATURE_BODY_MAX_BYTES))
      : '';
  const contentLen = bodyBuf.length > 0 ? String(bodyBuf.length) : '';

  const canonical = [
    method.toUpperCase(),
    'application/json',
    'application/json;charset=UTF-8',
    contentLen,
    String(timestampMs),
    bodyMd5,
    resource,
  ].join('\n');

  const key = Buffer.from(GATEWAY_SECRET_ONLINE, 'base64');
  const sigB64 = crypto
    .createHmac('md5', key)
    .update(canonical, 'utf8')
    .digest('base64');
  return `${timestampMs}|2|${sigB64}`;
}

function buildMobileHeaders(
  baseUrl: string,
  method: string,
  fullUrl: string,
  bodyStr = '',
  timestampMs = Date.now(),
  extraHeaders?: Record<string, string>
): Record<string, string> {
  const reversedTs = String(timestampMs).split('').reverse().join('');
  const clientToken = `${timestampMs},${md5Hex(reversedTs)}`;
  const randPart = Math.floor(Math.random() * 1000);
  const stamp = `${Math.floor(timestampMs / 1000)}${String(
    timestampMs % 1000
  ).padStart(3, '0')}000${randPart}`;
  const buildTag = `${stamp}.${md5Hex(
    `${STOCK_CERT_SHA256}${BUILD_TAG_SALT}${stamp}`
  )}`;

  const clientInfo = {
    package_name: 'com.community.oneroom',
    version_name: '4.0.01.0813.03',
    version_code: 50020121,
    os: 'android',
    os_version: '13',
    install_ch: 'ps',
    device_id: crypto.randomBytes(16).toString('hex'),
    install_store: 'ps',
    gaid: crypto.randomUUID(),
    brand: 'Redmi',
    model: '23078RKD5C',
    system_language: 'en',
    net: 'NETWORK_WIFI',
    region: 'US',
    timezone: 'America/New_York',
    sp_code: '90101',
    'X-Play-Mode': '2',
    'X-Client-Build': buildTag,
  };

  const headers: Record<string, string> = {
    'User-Agent':
      'com.community.oneroom/50020121 (Linux; U; Android 13; en_US; 23078RKD5C; Build/TQ2A.230405.003; Cronet/135.0.7012.3)',
    Accept: 'application/json',
    'Content-Type': 'application/json;charset=UTF-8',
    'X-M-Version': '4.0.01.0813.03',
    Referer: `${baseUrl}/`,
    'X-Sign-Version': '2.0',
    'X-Client-Token': clientToken,
    'X-Client-Build': buildTag,
    'X-Client-Info': JSON.stringify(clientInfo),
    'X-Client-Status': '0',
    'X-Play-Mode': '2',
    appid: GATEWAY_APP_ID,
    region: 'IN',
    lang: 'en',
    os: 'android',
    'X-Timestamp': String(timestampMs),
    'x-tr-signature': generateTrSignature(method, fullUrl, bodyStr, timestampMs),
  };

  if (mobileTokenCache?.token) {
    headers.Authorization = `Bearer ${mobileTokenCache.token}`;
  }
  if (extraHeaders) {
    Object.assign(headers, extraHeaders);
  }
  return headers;
}

function captureMobileXUser(resp: globalThis.Response) {
  const xUser = resp.headers.get('x-user');
  if (!xUser) return;
  try {
    const parsed = JSON.parse(xUser) as { token?: string; userId?: string };
    if (parsed.token) {
      mobileTokenCache = {
        token: parsed.token,
        userId: String(parsed.userId || ''),
        fetchedAt: Date.now(),
      };
    }
  } catch {
    // Ignore malformed x-user
  }
}

async function visitorLoginMobile(): Promise<string> {
  if (mobileTokenInflight) return mobileTokenInflight;

  const task = (async () => {
    const candidates = orderedMapCandidates(mobileProviderState);
    for (const base of candidates) {
      try {
        const parsedBase = new URL(base);
        const fullUrl = `${base}/wefeed-mobile-bff/user-api/visitor-login?host=${encodeURIComponent(
          parsedBase.hostname
        )}`;
        const bodyStr = '{}';
        const start = Date.now();
        const resp = await fetch(fullUrl, {
          method: 'POST',
          headers: buildMobileHeaders(base, 'POST', fullUrl, bodyStr),
          body: bodyStr,
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        captureMobileXUser(resp);
        if (!resp.ok) {
          markMapFailure(mobileProviderState, base, `HTTP ${resp.status}`);
          continue;
        }
        const json = (await resp.json()) as {
          code?: number;
          data?: { token?: string; userId?: string };
        };
        if (json.data?.token) {
          mobileTokenCache = {
            token: json.data.token,
            userId: String(json.data.userId || ''),
            fetchedAt: Date.now(),
          };
          markMapSuccess(mobileProviderState, base, Date.now() - start);
          return json.data.token;
        }
      } catch (err) {
        markMapFailure(
          mobileProviderState,
          base,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    return '';
  })().finally(() => {
    mobileTokenInflight = null;
  });

  mobileTokenInflight = task;
  return task;
}

async function ensureMobileToken(): Promise<string> {
  if (
    mobileTokenCache?.token &&
    Date.now() - mobileTokenCache.fetchedAt < 3600_000
  ) {
    return mobileTokenCache.token;
  }
  return visitorLoginMobile();
}

export async function mobileBffRequest(
  endpoint: string,
  method: 'GET' | 'POST' = 'GET',
  params: Record<string, string | number> = {},
  payload?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
  retriedAuth = false
): Promise<Record<string, unknown>> {
  await ensureMobileToken();
  const candidates = orderedMapCandidates(mobileProviderState);
  if (candidates.length === 0) {
    const err = new Error('No Mobile BFF nodes available') as Error & {
      status?: number;
    };
    err.status = 503;
    throw err;
  }

  const bodyStr =
    method === 'POST' && payload ? JSON.stringify(payload) : '';
  let lastError = 'unknown';

  for (const base of candidates) {
    try {
      const parsedBase = new URL(base);
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        q.set(k, String(v));
      }
      if (!q.has('host')) {
        q.set('host', parsedBase.hostname);
      }
      const fullUrl = `${base}${endpoint}?${q.toString()}`;
      const start = Date.now();
      let resp = await fetch(fullUrl, {
        method,
        headers: buildMobileHeaders(
          base,
          method,
          fullUrl,
          bodyStr,
          Date.now(),
          extraHeaders
        ),
        body: method === 'POST' ? bodyStr : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      captureMobileXUser(resp);

      // Smart path healing on 404
      if (resp.status === 404) {
        const healedEndpoint = endpoint.startsWith('/wefeed-mobile-bff')
          ? endpoint.replace('/wefeed-mobile-bff', '')
          : `/wefeed-mobile-bff${endpoint}`;
        const healedUrl = `${base}${healedEndpoint}?${q.toString()}`;
        resp = await fetch(healedUrl, {
          method,
          headers: buildMobileHeaders(
            base,
            method,
            healedUrl,
            bodyStr,
            Date.now(),
            extraHeaders
          ),
          body: method === 'POST' ? bodyStr : undefined,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        captureMobileXUser(resp);
      }

      if ((resp.status === 401 || resp.status === 403) && !retriedAuth) {
        mobileTokenCache = null;
        const fresh = await visitorLoginMobile();
        if (fresh) {
          return mobileBffRequest(
            endpoint,
            method,
            params,
            payload,
            extraHeaders,
            true
          );
        }
      }

      if (!resp.ok) {
        const msg = `HTTP ${resp.status}`;
        markMapFailure(mobileProviderState, base, msg);
        lastError = `${base}: ${msg}`;
        continue;
      }

      const json = (await resp.json()) as Record<string, unknown>;
      markMapSuccess(mobileProviderState, base, Date.now() - start);
      return json;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      markMapFailure(mobileProviderState, base, msg);
      lastError = `${base}: ${msg}`;
    }
  }

  const err = new Error(
    `All ${candidates.length} Mobile BFF nodes failed. Last: ${lastError}`
  ) as Error & { status?: number };
  err.status = 502;
  throw err;
}

// =============================================================================
// Home, Player Domain, Dual-Layer Stream & Caption Resolution
// =============================================================================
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
  const rawDomain =
    typeof data.data === 'string' && data.data ? data.data : 'https://netfilm.world';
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

async function playAttemptH5(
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
  const data = json.data || {};
  if (Array.isArray(data.streams)) {
    data.streams = data.streams.map((s) => ({ ...s, sourceKind: 'h5' as const }));
  }
  return {
    domain,
    referer,
    se,
    ep,
    resolved_se: se,
    resolved_ep: ep,
    backend: 'h5',
    data,
  };
}

async function resolveStreamH5(
  subjectId: string,
  detailPath: string,
  se: number,
  ep: number
): Promise<ResolvedStreamInternal> {
  let lastError = 'unknown';

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const domain = await getPlayerDomain(attempt > 0);
      const result = await playAttemptH5(domain, subjectId, detailPath, se, ep);
      const has = Boolean(result.data?.hasResource);

      if (!has && se === 0 && ep === 0) {
        try {
          const series = await playAttemptH5(domain, subjectId, detailPath, 1, 1);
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
          const movie = await playAttemptH5(domain, subjectId, detailPath, 0, 0);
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

  const err = new Error(`H5 stream resolution failed: ${lastError}`) as Error & {
    status?: number;
  };
  err.status = 502;
  throw err;
}

export async function resolveMobileStream(
  subjectId: string,
  se: number,
  ep: number
): Promise<ResolvedStreamInternal> {
  const attemptForEpisode = async (targetSe: number, targetEp: number) => {
    const resParams: Record<string, string | number> = {
      subjectId,
      page: 1,
      perPage: 20,
      all: 0,
      startPosition: 1,
      endPosition: 1,
      pagerMode: 2,
      resolution: 0,
      isVip: 'true',
    };
    if (targetSe > 0 || targetEp > 0) {
      resParams.se = targetSe;
      resParams.epFrom = targetEp;
      resParams.epTo = targetEp;
    }

    const playParams: Record<string, string | number> = { subjectId };
    if (targetSe > 0) playParams.se = targetSe;
    if (targetEp > 0) playParams.ep = targetEp;

    const [resourceRes, playV2Res] = await Promise.allSettled([
      mobileBffRequest(
        '/wefeed-mobile-bff/subject-api/resource/v2',
        'GET',
        resParams
      ),
      mobileBffRequest(
        '/wefeed-mobile-bff/subject-api/play-info/v2',
        'GET',
        playParams,
        undefined,
        {
          'User-Agent': 'MovieBox/4.0.02 (Android 14; Pixel 6)',
          'X-M-Version': '4.0.02',
        }
      ),
    ]);

    const streams: NonNullable<ResolvedStreamInternal['data']['streams']> = [];
    const dash: NonNullable<ResolvedStreamInternal['data']['dash']> = [];
    const hls: unknown[] = [];
    let primaryStreamId: string | undefined;
    let signCookie: string | undefined;

    const isStubStream = (
      url: string,
      durationSec?: number,
      sizeVal?: string | number
    ): boolean => {
      if (url.includes('b164fbfb4347792950bdfbfb563d39d9')) return true;
      const bytes = Number(sizeVal || 0);
      const dur = Number(durationSec || 0);
      if (url.includes('/other/') && dur > 0 && dur <= 35 && bytes > 0 && bytes < 2_500_000) {
        return true;
      }
      return false;
    };

    if (resourceRes.status === 'fulfilled') {
      const list =
        ((resourceRes.value.data as { list?: Array<Record<string, unknown>> })
          ?.list || []) as Array<Record<string, unknown>>;
      for (const item of list) {
        const url = String(item.resourceLink || '').trim();
        if (!url || isStubStream(url, Number(item.duration), item.size as string | number)) {
          continue;
        }
        const resVal = Number(item.resolution) || 0;
        const codec = String(item.codecName || 'h264');
        streams.push({
          id: String(item.resourceId || ''),
          resolutions: resVal || undefined,
          format: 'MP4',
          url,
          size: (item.size as string | number | undefined) || undefined,
          duration: Number(item.duration) || undefined,
          codecName: codec,
          sourceKind: 'mobile-resource',
        });
      }
    }

    if (playV2Res.status === 'fulfilled') {
      const pData = (playV2Res.value.data as Record<string, unknown>) || {};
      const pStreams =
        (pData.streams as Array<Record<string, unknown>> | undefined) || [];
      for (const ps of pStreams) {
        const fmt = String(ps.format || '').toUpperCase();
        const url = String(ps.url || '').trim();
        const sc = String(ps.signCookie || '').trim();
        if (!primaryStreamId && ps.id) primaryStreamId = String(ps.id);
        if (!signCookie && sc) signCookie = sc;
        if (
          !url ||
          isStubStream(url, Number(ps.duration), ps.size as string | number)
        ) {
          continue;
        }

        if (fmt === 'MP4') {
          streams.push({
            id: String(ps.id || ''),
            resolutions: ps.resolutions as string | number | undefined,
            format: 'MP4',
            url,
            size: (ps.size as string | number | undefined) || undefined,
            duration: Number(ps.duration) || undefined,
            codecName: String(ps.codecName || 'h264'),
            sourceKind: 'mobile-playinfo',
            signCookie: sc || undefined,
          });
        } else if (fmt === 'DASH') {
          dash.push({
            id: String(ps.id || ''),
            format: 'DASH',
            url,
            resolutions: String(ps.resolutions || ''),
            codecName: String(ps.codecName || ''),
            signCookie: sc || undefined,
          });
        } else if (fmt === 'HLS' || fmt === 'M3U8') {
          hls.push({
            id: String(ps.id || ''),
            format: 'HLS',
            url,
            resolutions: String(ps.resolutions || ''),
            signCookie: sc || undefined,
          });
        }
      }
    }

    return {
      domain: MOBILE_HOST_POOL[0],
      referer: '',
      se: targetSe,
      ep: targetEp,
      resolved_se: targetSe,
      resolved_ep: targetEp,
      backend: 'mobile' as const,
      signCookie,
      primaryStreamId,
      data: {
        hasResource: streams.length > 0 || dash.length > 0 || hls.length > 0,
        streams,
        hls,
        dash,
      },
    };
  };

  const first = await attemptForEpisode(se, ep);
  if ((first.data.streams?.length || 0) > 0) return first;

  // Bidirectional fallback if movie vs series indexing differs
  if (se === 0 && ep === 0) {
    const asSeries = await attemptForEpisode(1, 1);
    if ((asSeries.data.streams?.length || 0) > 0) return asSeries;
  } else {
    const asMovie = await attemptForEpisode(0, 0);
    if ((asMovie.data.streams?.length || 0) > 0) return asMovie;
  }

  return first;
}

async function resolveWebMirrorStreams(
  subjectId: string,
  detailPath: string,
  se: number,
  ep: number
): Promise<ResolvedStreamInternal | null> {
  if (!detailPath || detailPath === subjectId) return null;
  const mobileToken = await ensureMobileToken().catch(() => '');

  const attemptOn = async (targetSe: number, targetEp: number) => {
    for (const domain of WEB_MIRROR_DOMAINS) {
      const playUrl = `${domain}/wefeed-h5api-bff/subject/play?subjectId=${encodeURIComponent(
        subjectId
      )}&se=${targetSe}&ep=${targetEp}&detailPath=${encodeURIComponent(
        detailPath
      )}&streamSignType=1&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1`;
      const referer = `${domain}/movies/${detailPath}?id=${encodeURIComponent(
        subjectId
      )}&type=/movie/detail&detailSe=${targetSe || ''}&detailEp=${targetEp || ''}&lang=en`;
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36',
        Referer: referer,
        Accept: 'application/json',
        'x-client-info': '{"timezone":"Asia/Calcutta"}',
        'x-request-lang': 'en',
        'x-vip-restrict': '0',
        'x-no-high-risk-restrict': '0',
        'x-source': 'moviebox',
      };
      if (mobileToken) {
        headers.Authorization = `Bearer ${mobileToken}`;
      }

      try {
        const resp = await fetch(playUrl, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(6500),
        });
        if (!resp.ok) continue;
        const json = (await resp.json()) as { data?: ResolvedStreamInternal['data'] };
        const data = json.data || {};
        const rawStreams = data.streams || [];
        if (rawStreams.length > 0) {
          data.streams = rawStreams.map((s) => ({
            ...s,
            sourceKind: 'h5' as const,
          }));
          return {
            domain,
            referer: `${domain}/`,
            se: targetSe,
            ep: targetEp,
            resolved_se: targetSe,
            resolved_ep: targetEp,
            backend: 'h5' as const,
            data,
          };
        }
      } catch {
        // Try next mirror domain
      }
    }
    return null;
  };

  const first = await attemptOn(se, ep);
  if (first) return first;

  if (se === 0 && ep === 0) {
    return attemptOn(1, 1);
  }
  return attemptOn(0, 0);
}

export async function resolveStream(
  subjectId: string,
  detailPath: string,
  se: number,
  ep: number,
  preferBackend?: 'h5' | 'mobile'
): Promise<ResolvedStreamInternal> {
  const key = `${subjectId}|${detailPath}|${se}|${ep}|${preferBackend || 'auto'}`;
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

  let effectiveSlug = detailPath;
  let result: ResolvedStreamInternal | null = null;

  if (preferBackend !== 'mobile' && effectiveSlug && effectiveSlug !== subjectId) {
    try {
      const h5 = await resolveStreamH5(subjectId, effectiveSlug, se, ep);
      if (h5.data.hasResource && (h5.data.streams?.length || 0) > 0) {
        result = h5;
      }
    } catch {
      // Fall through cleanly to Web Mirror & Mobile Signed BFF
    }
  }

  // If H5 didn't succeed, fetch slug from Mobile detailUrl (if missing) & try Web Mirrors (unlocks 1080p/720p H264!)
  if (!result && preferBackend !== 'mobile') {
    if (!effectiveSlug || effectiveSlug === subjectId) {
      const details = await getMobileSubjectDetails(subjectId).catch(() => null);
      if (details?.detailPath) {
        effectiveSlug = details.detailPath;
      }
    }
    if (effectiveSlug && effectiveSlug !== subjectId) {
      result = await resolveWebMirrorStreams(subjectId, effectiveSlug, se, ep).catch(
        () => null
      );
    }
  }

  // Also resolve Mobile BFF stream (for missing titles OR direct CDN MP4 fallback!)
  const mobilePromise = resolveMobileStream(subjectId, se, ep).catch(() => null);

  if (!result) {
    const mob = await mobilePromise;
    result = mob || {
      domain: MOBILE_HOST_POOL[0],
      referer: '',
      se,
      ep,
      resolved_se: se,
      resolved_ep: ep,
      backend: 'mobile' as const,
      data: { hasResource: false, streams: [], hls: [], dash: [] },
    };
  } else {
    // Merge direct mobile MP4s as additional fallback streams (same episode match)
    const mob = await mobilePromise;
    if (mob && mob.data.streams && mob.data.streams.length > 0) {
      const existingUrls = new Set((result.data.streams || []).map((s) => s.url));
      const extras = mob.data.streams.filter((s) => s.url && !existingUrls.has(s.url));
      result.data.streams = [...(result.data.streams || []), ...extras];
      if (!result.data.dash?.length && mob.data.dash?.length) {
        result.data.dash = mob.data.dash;
      }
    }
  }

  streamCache.set(key, { result, expiresAt: now + STREAM_CACHE_TTL_MS });
  return result;
}

export async function getMobileSubjectDetails(subjectId: string): Promise<{
  title: string;
  detailPath: string;
  dubs: MovieBoxDubVariant[];
  resourceDetectors: unknown[];
  raw: Record<string, unknown>;
}> {
  const now = Date.now();
  const cached = detailCache.get(subjectId);

  const json = await mobileBffRequest(
    '/wefeed-mobile-bff/subject-api/get',
    'GET',
    { subjectId }
  );
  const data = (json.data as Record<string, unknown>) || {};
  const rawDubs = (data.dubs as Array<Record<string, unknown>> | undefined) || [];
  const dubs: MovieBoxDubVariant[] = rawDubs
    .map((d) => ({
      subject_id: String(d.subjectId || ''),
      lan_name: String(d.lanName || d.lanCode || 'Unknown'),
      lan_code: String(d.lanCode || ''),
      original: Boolean(d.original),
      type: Number(d.type ?? 0),
    }))
    .filter((d) => d.subject_id && d.type === 0); // type 0 = audio dub tracks

  const detailUrlStr = String(data.detailUrl || '').trim();
  const detailPath = detailUrlStr.includes('/')
    ? detailUrlStr.split('/').filter(Boolean).pop() || ''
    : detailUrlStr;

  const title = String(data.title || cached?.title || '');
  if (detailCache.size > 64) {
    for (const [k, v] of detailCache.entries()) {
      if (v.expiresAt <= now) detailCache.delete(k);
    }
  }
  detailCache.set(subjectId, {
    title,
    dubs,
    expiresAt: now + DETAIL_CACHE_TTL_MS,
  });

  return {
    title,
    detailPath,
    dubs,
    resourceDetectors: (data.resourceDetectors as unknown[]) || [],
    raw: data,
  };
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

  let streamId = stream.primaryStreamId;
  let streamFormat = 'MP4';

  if (stream.backend === 'h5') {
    if (streams.length > 0) {
      streamId = streams[0].id;
      streamFormat = streams[0].format || 'MP4';
    } else if (dash.length > 0) {
      streamId = dash[0].id;
      streamFormat = dash[0].format || 'DASH';
    }

    if (streamId && detailPath && detailPath !== subjectId) {
      try {
        const capPath = `/subject/caption?format=${encodeURIComponent(
          streamFormat
        )}&id=${encodeURIComponent(streamId)}&subjectId=${encodeURIComponent(
          subjectId
        )}&detailPath=${encodeURIComponent(detailPath)}`;

        const data = await bffRequest(capPath);
        const inner = data.data;
        const list = Array.isArray(inner)
          ? (inner as MovieBoxCaption[])
          : inner && typeof inner === 'object'
            ? ((inner as { captions?: MovieBoxCaption[] }).captions || [])
            : [];
        if (list.length > 0) return list;
      } catch {
        // Fallback to Mobile BFF get-stream-captions below
      }
    }
  }

  // Mobile BFF caption resolver (`get-stream-captions`)
  let targetStreamId = streamId;
  if (!targetStreamId) {
    try {
      const playParams: Record<string, string | number> = { subjectId };
      if (stream.resolved_se > 0) playParams.se = stream.resolved_se;
      if (stream.resolved_ep > 0) playParams.ep = stream.resolved_ep;
      const p2 = await mobileBffRequest(
        '/wefeed-mobile-bff/subject-api/play-info/v2',
        'GET',
        playParams,
        undefined,
        {
          'User-Agent': 'MovieBox/4.0.02 (Android 14; Pixel 6)',
          'X-M-Version': '4.0.02',
        }
      );
      const pStreams =
        ((p2.data as { streams?: Array<{ id?: string }> })?.streams || []);
      targetStreamId = pStreams[0]?.id ? String(pStreams[0].id) : undefined;
    } catch {
      // Ignore play-info lookup error
    }
  }

  if (targetStreamId) {
    try {
      const capRes = await mobileBffRequest(
        '/wefeed-mobile-bff/subject-api/get-stream-captions',
        'GET',
        { subjectId, streamId: targetStreamId }
      );
      const extCaptions =
        ((capRes.data as { extCaptions?: MovieBoxCaption[] })?.extCaptions ||
          []) as MovieBoxCaption[];
      if (extCaptions.length > 0) return extCaptions;
    } catch {
      // Ignore caption lookup error
    }
  }

  try {
    const extRes = await mobileBffRequest(
      '/wefeed-mobile-bff/subject-api/get-ext-captions',
      'GET',
      {
        subjectId,
        resourceId: targetStreamId || '0',
        episode: stream.resolved_ep,
      }
    );
    const extList =
      ((extRes.data as { extCaptions?: MovieBoxCaption[]; captions?: MovieBoxCaption[] })
        ?.extCaptions ||
        (extRes.data as { captions?: MovieBoxCaption[] })?.captions ||
        []) as MovieBoxCaption[];
    if (extList.length > 0) return extList;
  } catch {
    // Ignore ext-captions lookup error
  }

  return [];
}

const episodeCache = new Map<
  string,
  {
    seasons: Array<{
      season: number;
      episode_count: number;
      available_episodes: string;
      resolutions: unknown[];
    }>;
    expiresAt: number;
  }
>();

export async function getMobileEpisodes(subjectId: string) {
  const now = Date.now();
  const cached = episodeCache.get(subjectId);
  if (cached && now < cached.expiresAt) {
    return cached.seasons;
  }

  const json = await mobileBffRequest(
    '/wefeed-mobile-bff/subject-api/season-info',
    'GET',
    { subjectId }
  );
  const rawSeasons =
    ((json.data as { seasons?: Array<Record<string, unknown>> })?.seasons ||
      []) as Array<Record<string, unknown>>;
  const seasons = rawSeasons.map((s) => ({
    season: Number(s.se || 1),
    episode_count: Number(s.maxEp || 1),
    available_episodes: String(s.allEp || ''),
    resolutions: Array.isArray(s.resolutions) ? s.resolutions : [],
  }));

  if (episodeCache.size > 64) {
    for (const [k, v] of episodeCache.entries()) {
      if (v.expiresAt <= now) episodeCache.delete(k);
    }
  }
  episodeCache.set(subjectId, { seasons, expiresAt: now + DETAIL_CACHE_TTL_MS });
  return seasons;
}

export function sortMp4Streams<
  T extends { resolutions?: number | string; codecName?: string; codec?: string }
>(streams: T[]): T[] {
  return [...streams].sort((a, b) => {
    const codecA = String(a.codecName || a.codec || 'h264').toLowerCase();
    const codecB = String(b.codecName || b.codec || 'h264').toLowerCase();
    const h264A = codecA.includes('264') || codecA.includes('avc') ? 1 : 0;
    const h264B = codecB.includes('264') || codecB.includes('avc') ? 1 : 0;
    if (h264B !== h264A) return h264B - h264A;

    const resA = parseInt(String(a.resolutions || '0'), 10) || 0;
    const resB = parseInt(String(b.resolutions || '0'), 10) || 0;
    return resB - resA;
  });
}

export function pickMp4Stream(
  streams: NonNullable<ResolvedStreamInternal['data']['streams']>,
  res: string,
  codecPref?: string
) {
  if (!streams || streams.length === 0) return null;
  const sorted = sortMp4Streams(streams);
  const normCodec = codecPref ? codecPref.toLowerCase() : '';
  const target = res && res !== 'best' ? (res.endsWith('p') ? res.slice(0, -1) : res) : '';

  if (target && normCodec) {
    const exact = sorted.find(
      (s) =>
        String(s.resolutions) === target &&
        String(s.codecName || 'h264').toLowerCase().includes(normCodec)
    );
    if (exact) return exact;
  }

  if (target) {
    const byRes = sorted.find((s) => String(s.resolutions) === target);
    if (byRes) return byRes;
  }

  if (normCodec) {
    const byCodec = sorted.find((s) =>
      String(s.codecName || 'h264').toLowerCase().includes(normCodec)
    );
    if (byCodec) return byCodec;
  }

  return sorted[0];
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
  const raw = (inner.items || inner.list || []) as Array<Record<string, unknown>>;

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
      backend: 'h5' as const,
    }))
    .filter((item) => item.subject_id && item.slug);

  const pager = (inner.pager as { totalCount?: number } | undefined) || {};
  const total = Number(pager.totalCount || inner.total || items.length);
  return { query: q, host, page, total, items };
}

export async function searchMobileMovieBox(
  q: string,
  page = 1,
  perPage = 20,
  subjectType = 0
): Promise<{
  query: string;
  backend: 'mobile';
  page: number;
  total: number;
  items: MovieBoxSubjectItem[];
}> {
  const payload = {
    keyword: q,
    page,
    perPage,
    pageSize: perPage,
    subjectType,
    type: subjectType,
    q,
  };

  let json: Record<string, unknown>;
  try {
    json = await mobileBffRequest(
      '/wefeed-mobile-bff/subject-api/search/v2',
      'POST',
      {},
      payload
    );
  } catch {
    json = await mobileBffRequest(
      '/wefeed-mobile-bff/subject-api/search',
      'POST',
      {},
      payload
    );
  }

  const inner = (json.data as Record<string, unknown>) || {};
  const results = (inner.results as Array<Record<string, unknown>> | undefined) || [];
  const flatRaw: Array<Record<string, unknown>> = [];

  for (const group of results) {
    const subs = (group.subjects as Array<Record<string, unknown>> | undefined) || [];
    flatRaw.push(...subs);
  }
  if (flatRaw.length === 0) {
    const fallbackList =
      ((inner.items || inner.list || []) as Array<Record<string, unknown>>) || [];
    flatRaw.push(...fallbackList);
  }

  const items: MovieBoxSubjectItem[] = flatRaw
    .map((sub) => {
      const sid = String(sub.subjectId || '');
      return {
        name: String(sub.title || ''),
        poster_url:
          ((sub.cover as { url?: string } | undefined)?.url as string | undefined) ||
          null,
        slug: String(sub.detailPath || sid),
        subject_id: sid,
        badge: (sub.corner as string | undefined) || null,
        rating: (sub.imdbRatingValue as string | number | undefined) || null,
        release_date: (sub.releaseDate as string | undefined) || null,
        subject_type: (sub.subjectType as number | undefined) || null,
        backend: 'mobile' as const,
      };
    })
    .filter((item) => item.subject_id);

  const pager = (inner.pager as { totalCount?: number } | undefined) || {};
  const total = Number(pager.totalCount || inner.total || items.length);
  return { query: q, backend: 'mobile', page, total, items };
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

export function scoreMovieBoxCandidate(
  item: MovieBoxSubjectItem,
  targetTitle: string,
  targetYear?: number,
  targetKind?: 'film' | 'series'
): number {
  const normTarget = normalizeTitleForCompare(targetTitle);
  const normName = normalizeTitleForCompare(item.name);
  const targetWords = normTarget.split(' ').filter(Boolean);
  const nameWords = normName.split(' ').filter(Boolean);

  let titleScore = 0;
  if (normName === normTarget) {
    titleScore = 100;
  } else if (normName.startsWith(normTarget)) {
    const extraDiff = Math.max(0, nameWords.length - targetWords.length);
    titleScore = extraDiff === 0 ? 85 : Math.max(35, 70 - extraDiff * 12);
  } else if (normTarget.startsWith(normName) && nameWords.length > 0) {
    // Candidate is missing trailing words of the requested title (e.g. "Avengers" for "Avengers: Doomsday")
    const missing = targetWords.length - nameWords.length;
    titleScore = missing === 0 ? 80 : Math.max(5, 35 - missing * 20);
  } else {
    const nameSet = new Set(nameWords);
    const matchedWords = targetWords.filter((w) => nameSet.has(w));
    const ratio = targetWords.length > 0 ? matchedWords.length / targetWords.length : 0;
    if (normName.includes(normTarget)) {
      titleScore = 55;
    } else if (ratio >= 0.75) {
      titleScore = 45;
    } else if (matchedWords.length > 0 && ratio >= 0.5) {
      titleScore = 20;
    }
  }

  if (titleScore === 0) return -100;

  let s = titleScore;
  if (/\[cam\]/i.test(item.name)) s -= 25;
  if (/\b(soundtrack|ost|recap|trailer|teaser)\b/i.test(item.name)) s -= 60;
  if (item.subject_type && item.subject_type !== 1 && item.subject_type !== 2) {
    s -= 120;
  }

  if (targetYear && item.release_date) {
    const y = Number(String(item.release_date).slice(0, 4));
    if (Number.isFinite(y) && y > 1900) {
      if (y === targetYear) s += 40;
      else if (Math.abs(y - targetYear) <= 1) s += 15;
      else if (targetKind === 'series' && y > targetYear) s += 0;
      else if (Math.abs(y - targetYear) > 2) s -= 55;
    }
  }

  if (targetKind === 'film' && item.subject_type === 1) s += 20;
  if (targetKind === 'series' && item.subject_type === 2) s += 20;
  if (item.backend === 'h5') s += 5;

  if (titleScore < 35) {
    return Math.min(s, titleScore + 15);
  }

  return s;
}

export function rankMovieBoxCandidates(
  items: MovieBoxSubjectItem[],
  targetTitle: string,
  targetYear?: number,
  targetKind?: 'film' | 'series'
): MovieBoxSubjectItem[] {
  const videoItems = items.filter(
    (item) =>
      item.subject_type === 1 ||
      item.subject_type === 2 ||
      item.subject_type == null
  );
  const pool = videoItems.length > 0 ? videoItems : items;

  const byId = new Map<string, MovieBoxSubjectItem>();
  for (const item of pool) {
    const existing = byId.get(item.subject_id);
    if (!existing) {
      byId.set(item.subject_id, item);
      continue;
    }
    const yearMatch =
      targetYear && item.release_date?.startsWith(String(targetYear));
    if (
      (item.backend === 'h5' && existing.backend !== 'h5') ||
      yearMatch
    ) {
      byId.set(item.subject_id, {
        ...existing,
        ...item,
        slug: existing.backend === 'h5' ? existing.slug : item.slug,
      });
    }
  }

  return Array.from(byId.values()).sort(
    (a, b) =>
      scoreMovieBoxCandidate(b, targetTitle, targetYear, targetKind) -
      scoreMovieBoxCandidate(a, targetTitle, targetYear, targetKind)
  );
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
      markMapSuccess(providerState, host, elapsedMs);
      return { host, alive: true, latency_ms: elapsedMs };
    }
    markMapFailure(providerState, host, `HTTP ${resp.status}`);
    return { host, alive: false, error: `HTTP ${resp.status}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    markMapFailure(providerState, host, msg);
    return { host, alive: false, error: msg.slice(0, 120) };
  }
}

export async function probeMobileNode(baseUrl: string) {
  const start = Date.now();
  try {
    const parsedBase = new URL(baseUrl);
    const fullUrl = `${baseUrl}/wefeed-mobile-bff/user-api/visitor-login?host=${encodeURIComponent(
      parsedBase.hostname
    )}`;
    const resp = await fetch(fullUrl, {
      method: 'POST',
      headers: buildMobileHeaders(baseUrl, 'POST', fullUrl, '{}'),
      body: '{}',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const elapsedMs = Date.now() - start;
    if (resp.ok) {
      captureMobileXUser(resp);
      markMapSuccess(mobileProviderState, baseUrl, elapsedMs);
      return { host: baseUrl, alive: true, latency_ms: elapsedMs };
    }
    markMapFailure(mobileProviderState, baseUrl, `HTTP ${resp.status}`);
    return { host: baseUrl, alive: false, error: `HTTP ${resp.status}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    markMapFailure(mobileProviderState, baseUrl, msg);
    return { host: baseUrl, alive: false, error: msg.slice(0, 120) };
  }
}

export async function probeAllProviders() {
  const [h5Results, mobileResults] = await Promise.all([
    Promise.all(KNOWN_HOSTS.map((h) => probeProvider(h))),
    Promise.all(MOBILE_HOST_POOL.map((m) => probeMobileNode(m))),
  ]);
  return [...h5Results, ...mobileResults];
}

export function resetAllProviders() {
  for (const st of providerState.values()) {
    st.alive = true;
    st.consecutiveFailures = 0;
    st.circuitOpenUntil = 0;
    st.lastError = null;
  }
  for (const st of mobileProviderState.values()) {
    st.alive = true;
    st.consecutiveFailures = 0;
    st.circuitOpenUntil = 0;
    st.lastError = null;
  }
  bearerTokens.clear();
  mobileTokenCache = null;
  domainCache = { value: '', expiresAt: 0 };
}

function serializeProviderList(stateMap: Map<string, ProviderStatus>) {
  const now = Date.now();
  return Array.from(stateMap.values()).map((st) => ({
    host: st.host,
    alive: st.alive,
    circuit_open: st.circuitOpenUntil > now,
    consecutive_failures: st.consecutiveFailures,
    total_success: st.totalSuccess,
    total_failure: st.totalFailure,
    avg_latency_ms: Math.round(st.avgLatencyMs),
    last_error: st.lastError,
  }));
}

export function getProvidersSnapshot() {
  const h5List = serializeProviderList(providerState);
  const mobileList = serializeProviderList(mobileProviderState);

  return {
    default_host: DEFAULT_HOST,
    provider_count: h5List.length,
    healthy: h5List.filter((p) => p.alive && !p.circuit_open).length,
    degraded: h5List.filter((p) => !p.alive || p.circuit_open).length,
    providers: h5List,
    mobile_cluster: {
      provider_count: mobileList.length,
      healthy: mobileList.filter((p) => p.alive && !p.circuit_open).length,
      degraded: mobileList.filter((p) => !p.alive || p.circuit_open).length,
      providers: mobileList,
    },
    circuit_breaker: {
      threshold: CIRCUIT_BREAKER_THRESHOLD,
      window_seconds: CIRCUIT_BREAKER_SECONDS,
    },
  };
}

export function getMovieBoxAvailability() {
  const now = Date.now();
  const h5Healthy = Array.from(providerState.values()).filter(
    (st) => st.circuitOpenUntil <= now
  ).length;
  const mobileHealthy = Array.from(mobileProviderState.values()).filter(
    (st) => st.circuitOpenUntil <= now
  ).length;
  const available = h5Healthy > 0 || mobileHealthy > 0;
  return {
    provider: 'MovieBox' as const,
    available,
    healthy_h5: h5Healthy,
    healthy_mobile: mobileHealthy,
    reason: available
      ? undefined
      : 'All MovieBox upstream hosts are currently unreachable or rate-limited.',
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

  const mobileMap: Record<
    string,
    { alive: boolean; latency_ms: number; fails: number; circuit_open: boolean }
  > = {};
  for (const st of mobileProviderState.values()) {
    mobileMap[st.host] = {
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
    mobile_hosts: MOBILE_HOST_POOL,
    providers: providersMap,
    mobile_providers: mobileMap,
    tokens_cached: bearerTokens.size,
    mobile_token_active: Boolean(mobileTokenCache?.token),
    domain_cached: domainCache.value || null,
    domain_expires_in:
      domainCache.expiresAt > now
        ? Math.round((domainCache.expiresAt - now) / 1000)
        : 0,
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
  resPref: string,
  codecPref?: string
) {
  const stream = await resolveStream(subjectId, detailPath, se, ep);
  const picked = pickMp4Stream(stream.data.streams || [], resPref, codecPref);
  if (!picked?.url) {
    res.status(502).json({ error: `No MP4 source for res=${resPref}.` });
    return;
  }

  if (!isAllowedExternalMediaUrl(picked.url)) {
    res
      .status(502)
      .json({ error: 'Upstream stream URL rejected by safety policy.' });
    return;
  }

  let rangeHeader =
    typeof req.headers.range === 'string' && req.headers.range
      ? req.headers.range
      : undefined;

  // Vercel Serverless Functions cap single response bodies at ~4.5 MB.
  // Cap open-ended Range requests to 3.25 MB chunks on Vercel so 206 streaming works seamlessly.
  if (process.env.VERCEL === '1') {
    const VERCEL_CHUNK_BYTES = 3_407_872;
    if (!rangeHeader) {
      rangeHeader = `bytes=0-${VERCEL_CHUNK_BYTES - 1}`;
    } else {
      const m = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
      if (m) {
        const startByte = Number(m[1]);
        const endByte = m[2] ? Number(m[2]) : NaN;
        if (
          Number.isFinite(startByte) &&
          (!Number.isFinite(endByte) || endByte - startByte >= VERCEL_CHUNK_BYTES)
        ) {
          rangeHeader = `bytes=${startByte}-${startByte + VERCEL_CHUNK_BYTES - 1}`;
        }
      }
    }
  }

  const isMobileSource =
    picked.sourceKind === 'mobile-resource' ||
    picked.sourceKind === 'mobile-playinfo' ||
    (stream.backend === 'mobile' && picked.sourceKind !== 'h5');

  const makeUpstreamHeaders = (
    customReferer: string | null
  ): Record<string, string> => {
    const hdrs: Record<string, string> = {
      'User-Agent': customReferer ? BASE_USER_AGENT : 'okhttp/4.11.0',
      Accept: '*/*',
    };
    if (customReferer) {
      hdrs.Referer = customReferer;
    }
    if (picked.signCookie) {
      hdrs.Cookie = picked.signCookie;
    }
    if (rangeHeader) {
      hdrs.Range = rangeHeader;
    }
    return hdrs;
  };

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  const refererCandidates: Array<string | null> = isMobileSource
    ? [null, 'https://123moviesfree.club/', 'https://netfilm.world/']
    : [
        stream.referer || 'https://netfilm.world/',
        'https://123moviesfree.club/',
        'https://netfilm.world/',
        null,
      ];

  let upstreamResp: globalThis.Response | null = null;
  for (const refCandidate of Array.from(new Set(refererCandidates))) {
    upstreamResp = await fetch(picked.url, {
      method: 'GET',
      headers: makeUpstreamHeaders(refCandidate),
      signal: abortController.signal,
    });
    if (upstreamResp.status !== 403 && upstreamResp.status !== 429) {
      break;
    }
  }

  if (!upstreamResp || upstreamResp.status >= 400 || !upstreamResp.body) {
    res
      .status(502)
      .json({
        error: `Upstream stream error: ${upstreamResp?.status || 'no response'}`,
      });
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
  name: 'MovieBox Dual-Layer API (H5 Web BFF + Mobile/TV Signed Internal BFF)',
  version: MOVIEBOX_API_VERSION,
  sourceRepos: [
    'https://github.com/faisaljs/Moviebox-API',
    'https://github.com/solo12345689/moviebox-internal-api/blob/main/OFFICIAL_API_DOCUMENTATION.md',
  ],
  sourceRepo: 'https://github.com/faisaljs/Moviebox-API',
  officialDocsUrl:
    'https://github.com/solo12345689/moviebox-internal-api/blob/main/OFFICIAL_API_DOCUMENTATION.md',
  author: 'Faisal (@faisaljs) & MovieBox Internal Spec (@solo12345689)',
  upstreamBase: `${API_BASE} + https://api6.aoneroom.com/wefeed-mobile-bff`,
  capabilities: [
    'Dual-layer resolution: 7 H5 Web BFF mirrors + 8 signed Mobile/TV Internal BFF edge nodes',
    'Cryptographic request signing (x-tr-signature HMAC-MD5, X-Client-Token, X-Client-Build, visitor-login)',
    'Automatic fallback to wefeed-mobile-bff search/v2 & resource/v2 (isVip=true) for full global catalog',
    'Multi-language Audio Dub discovery via subject-api/get (dubs[] & resourceDetectors)',
    'Range-aware MP4 stream proxy (206 Partial Content seeking) with smart CDN header negotiation',
    'Inline SRT -> WebVTT conversion from both H5 /subject/caption and Mobile /get-stream-captions',
  ],
  signingSpec: {
    headers: [
      'x-tr-signature: {timestamp_ms}|2|{base64(hmac_md5(canonical))}',
      'X-Client-Token: {timestamp_ms},{md5(reversed_timestamp)}',
      'X-Client-Build: {stamp}.{md5(cert_sha256 + "oneroom" + stamp)}',
      'X-Client-Info: Android package/device/region telemetry JSON (sp_code: 90101)',
    ],
    canonicalFormat:
      'METHOD\\nAccept\\nContent-Type\\nContent-Length\\nTimestampMs\\nBodyMD5\\nPath?SortedQuery',
  },
  endpoints: [
    {
      group: 'Home & Browse',
      method: 'GET',
      path: '/api/moviebox/home',
      purpose: 'Featured sections and banners from MovieBox H5 home feed',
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
      purpose: 'Full-text search across MovieBox H5 + Mobile BFF fallback',
    },
    {
      group: 'Search & Metadata',
      method: 'GET',
      path: '/api/moviebox/mobile/search?q={query}&page=1',
      purpose: 'Direct signed Mobile BFF subject-api/search/v2 query',
    },
    {
      group: 'Search & Metadata',
      method: 'GET',
      path: '/api/moviebox/search/suggest?q={query}',
      purpose: 'Typeahead suggestions against MovieBox BFF',
    },
    {
      group: 'Search & Metadata',
      method: 'GET',
      path: '/api/moviebox/detail/{slug}',
      purpose: 'Full H5 metadata tree for a subject slug',
    },
    {
      group: 'Search & Metadata',
      method: 'GET',
      path: '/api/moviebox/dubs/{subjectId}',
      purpose: 'Available multi-language audio dubs & resourceDetectors via Mobile BFF subject-api/get',
    },
    {
      group: 'Streams & Subtitles',
      method: 'GET',
      path: '/api/moviebox/resolve?title={title}&year={year}&kind=film|series&se=1&ep=1',
      purpose: 'Dual-layer auto-match (H5 + Mobile BFF), MP4/DASH sources, audio dubs & captions',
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
      purpose: 'Range-aware MP4 passthrough with smart H5/Mobile CDN header negotiation',
    },
    {
      group: 'Streams & Subtitles',
      method: 'GET',
      path: '/api/moviebox/stream/{subjectId}/captions?detail_path={slug}',
      purpose: 'Unified subtitle track list (H5 + Mobile get-stream-captions)',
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
      purpose: 'Live health & circuit breaker state for all 7 H5 mirrors + 8 Mobile BFF nodes',
    },
    {
      group: 'Providers & Health',
      method: 'POST',
      path: '/api/moviebox/providers/probe',
      purpose: 'Force-probe all 15 H5 mirrors & Mobile BFF edge nodes immediately',
    },
    {
      group: 'Providers & Health',
      method: 'POST',
      path: '/api/moviebox/providers/reset',
      purpose: 'Reset all circuit breakers, H5/Mobile tokens, and player domain cache',
    },
    {
      group: 'Providers & Health',
      method: 'GET',
      path: '/api/moviebox/health',
      purpose: 'Liveness, token status, cache metrics, and cluster snapshot',
    },
  ],
};
