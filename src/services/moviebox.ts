import { buildApiUrl } from '../config/api';

export interface StandardizedSubtitle {
  language: string;
  code?: string;
  format: 'vtt' | 'srt';
  url: string;
}

export interface MovieBoxStreamSource {
  id?: string;
  quality?: string;
  resolution: string | null;
  resolutions?: number | string;
  format: string;
  url: string;
  size?: number | string;
  duration?: number;
  codec?: string;
  sourceKind?: 'h5' | 'mobile-resource' | 'mobile-playinfo';
  subtitles?: StandardizedSubtitle[];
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

export interface MovieBoxCandidate {
  name: string;
  poster_url: string | null;
  slug: string;
  subject_id: string;
  badge?: string | null;
  rating?: string | number | null;
  release_date?: string | null;
  backend?: 'h5' | 'mobile';
}

export interface MovieBoxResolveResponse {
  provider: 'MovieBox';
  success: boolean;
  unavailable?: boolean;
  error?: string;
  matched: {
    subject_id: string;
    detail_path: string;
    name: string;
    backend?: 'h5' | 'mobile';
  };
  candidates: MovieBoxCandidate[];
  dubs?: MovieBoxDubVariant[];
  se: number;
  ep: number;
  has_resource: boolean;
  sources: MovieBoxStreamSource[];
  hls: unknown[];
  dash: unknown[];
  captions: MovieBoxCaption[];
}

export interface MovieBoxAvailabilityStatus {
  provider: 'MovieBox';
  available: boolean;
  healthy_h5: number;
  healthy_mobile: number;
  reason?: string;
}

export interface MovieBoxProviderEntry {
  host: string;
  alive: boolean;
  circuit_open: boolean;
  consecutive_failures: number;
  total_success: number;
  total_failure: number;
  avg_latency_ms: number;
  last_error: string | null;
}

export interface MovieBoxProvidersSnapshot {
  default_host: string;
  provider_count: number;
  healthy: number;
  degraded: number;
  providers: MovieBoxProviderEntry[];
  mobile_cluster?: {
    provider_count: number;
    healthy: number;
    degraded: number;
    providers: MovieBoxProviderEntry[];
  };
  circuit_breaker: {
    threshold: number;
    window_seconds: number;
  };
}

export interface MovieBoxDocsSpec {
  name: string;
  version: string;
  sourceRepo: string;
  officialDocsUrl?: string;
  author: string;
  upstreamBase: string;
  capabilities: string[];
  signingSpec?: {
    headers: string[];
    canonicalFormat: string;
  };
  endpoints: Array<{
    group: string;
    method: string;
    path: string;
    purpose: string;
  }>;
}

export async function fetchMovieBoxStatus(
  signal?: AbortSignal
): Promise<MovieBoxAvailabilityStatus> {
  const timeoutSignal = AbortSignal.timeout(8000);
  const combined = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  const res = await fetch(buildApiUrl('/api/moviebox/status'), {
    signal: combined,
  });
  return res.json();
}

export async function resolveMovieBoxStream(params: {
  title: string;
  year?: number;
  kind: 'film' | 'series';
  se: number;
  ep: number;
  subjectId?: string;
  detailPath?: string;
  signal?: AbortSignal;
}): Promise<MovieBoxResolveResponse> {
  const qs = new URLSearchParams({
    title: params.title,
    kind: params.kind,
    se: String(params.kind === 'series' ? params.se : 0),
    ep: String(params.kind === 'series' ? params.ep : 0),
  });
  if (params.year) qs.set('year', String(params.year));
  if (params.subjectId) {
    qs.set('subjectId', params.subjectId);
    if (params.detailPath) {
      qs.set('detailPath', params.detailPath);
    }
  }

  const timeoutSignal = AbortSignal.timeout(22000);
  const combinedSignal = params.signal
    ? AbortSignal.any([params.signal, timeoutSignal])
    : timeoutSignal;

  const res = await fetch(
    buildApiUrl(`/api/moviebox/resolve?${qs.toString()}`),
    { signal: combinedSignal }
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Failed to resolve MovieBox stream.');
  }
  return data as MovieBoxResolveResponse;
}

export function buildMovieBoxProxyUrl(
  subjectId: string,
  detailPath: string,
  se: number,
  ep: number,
  res = 'best',
  codec?: string
): string {
  const qs = new URLSearchParams({
    se: String(se),
    ep: String(ep),
    res,
  });
  if (detailPath) qs.set('detail_path', detailPath);
  if (codec) qs.set('codec', codec);
  return buildApiUrl(
    `/api/moviebox/stream/${encodeURIComponent(subjectId)}/proxy?${qs.toString()}`
  );
}

export function buildMovieBoxSubtitleUrl(
  subjectId: string,
  lang: string,
  detailPath: string,
  se: number,
  ep: number
): string {
  const qs = new URLSearchParams({
    se: String(se),
    ep: String(ep),
  });
  if (detailPath) qs.set('detail_path', detailPath);
  return buildApiUrl(
    `/api/moviebox/stream/${encodeURIComponent(
      subjectId
    )}/subtitles/${encodeURIComponent(lang)}?${qs.toString()}`
  );
}

export async function fetchMovieBoxDocs(): Promise<MovieBoxDocsSpec> {
  const res = await fetch(buildApiUrl('/api/moviebox/docs'), {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('Failed to load MovieBox API docs.');
  return res.json();
}

export async function fetchMovieBoxProviders(): Promise<MovieBoxProvidersSnapshot> {
  const res = await fetch(buildApiUrl('/api/moviebox/providers'), {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('Failed to load MovieBox providers.');
  return res.json();
}

export async function probeMovieBoxProviders(): Promise<{
  snapshot: MovieBoxProvidersSnapshot;
}> {
  const res = await fetch(buildApiUrl('/api/moviebox/providers/probe'), {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('Failed to probe providers.');
  return res.json();
}

export async function resetMovieBoxProviders(): Promise<{
  snapshot: MovieBoxProvidersSnapshot;
}> {
  const res = await fetch(buildApiUrl('/api/moviebox/providers/reset'), {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('Failed to reset providers.');
  return res.json();
}
