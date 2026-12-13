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

export interface MovieBoxCandidate {
  name: string;
  poster_url: string | null;
  slug: string;
  subject_id: string;
  badge?: string | null;
  rating?: string | number | null;
  release_date?: string | null;
}

export interface MovieBoxResolveResponse {
  matched: {
    subject_id: string;
    detail_path: string;
    name: string;
  };
  candidates: MovieBoxCandidate[];
  se: number;
  ep: number;
  has_resource: boolean;
  sources: MovieBoxStreamSource[];
  hls: unknown[];
  dash: unknown[];
  captions: MovieBoxCaption[];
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
  circuit_breaker: {
    threshold: number;
    window_seconds: number;
  };
}

export interface MovieBoxDocsSpec {
  name: string;
  version: string;
  sourceRepo: string;
  author: string;
  upstreamBase: string;
  capabilities: string[];
  endpoints: Array<{
    group: string;
    method: string;
    path: string;
    purpose: string;
  }>;
}

export async function resolveMovieBoxStream(params: {
  title: string;
  year?: number;
  kind: 'film' | 'series';
  se: number;
  ep: number;
  subjectId?: string;
  detailPath?: string;
}): Promise<MovieBoxResolveResponse> {
  const qs = new URLSearchParams({
    title: params.title,
    kind: params.kind,
    se: String(params.kind === 'series' ? params.se : 0),
    ep: String(params.kind === 'series' ? params.ep : 0),
  });
  if (params.year) qs.set('year', String(params.year));
  if (params.subjectId && params.detailPath) {
    qs.set('subjectId', params.subjectId);
    qs.set('detailPath', params.detailPath);
  }

  const res = await fetch(`/api/moviebox/resolve?${qs.toString()}`);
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
  res = 'best'
): string {
  const qs = new URLSearchParams({
    detail_path: detailPath,
    se: String(se),
    ep: String(ep),
    res,
  });
  return `/api/moviebox/stream/${encodeURIComponent(subjectId)}/proxy?${qs.toString()}`;
}

export function buildMovieBoxSubtitleUrl(
  subjectId: string,
  lang: string,
  detailPath: string,
  se: number,
  ep: number
): string {
  const qs = new URLSearchParams({
    detail_path: detailPath,
    se: String(se),
    ep: String(ep),
  });
  return `/api/moviebox/stream/${encodeURIComponent(
    subjectId
  )}/subtitles/${encodeURIComponent(lang)}?${qs.toString()}`;
}

export async function fetchMovieBoxDocs(): Promise<MovieBoxDocsSpec> {
  const res = await fetch('/api/moviebox/docs');
  if (!res.ok) throw new Error('Failed to load MovieBox API docs.');
  return res.json();
}

export async function fetchMovieBoxProviders(): Promise<MovieBoxProvidersSnapshot> {
  const res = await fetch('/api/moviebox/providers');
  if (!res.ok) throw new Error('Failed to load MovieBox providers.');
  return res.json();
}

export async function probeMovieBoxProviders(): Promise<{
  snapshot: MovieBoxProvidersSnapshot;
}> {
  const res = await fetch('/api/moviebox/providers/probe', { method: 'POST' });
  if (!res.ok) throw new Error('Failed to probe providers.');
  return res.json();
}

export async function resetMovieBoxProviders(): Promise<{
  snapshot: MovieBoxProvidersSnapshot;
}> {
  const res = await fetch('/api/moviebox/providers/reset', { method: 'POST' });
  if (!res.ok) throw new Error('Failed to reset providers.');
  return res.json();
}
