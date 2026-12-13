import { useEffect, useState } from 'react';
import {
  X,
  RefreshCw,
  RotateCcw,
  Play,
  ExternalLink,
  CheckCircle2,
  AlertCircle,
  KeyRound,
} from 'lucide-react';
import { motion } from 'motion/react';
import {
  MovieBoxDocsSpec,
  MovieBoxProviderEntry,
  MovieBoxProvidersSnapshot,
  fetchMovieBoxDocs,
  fetchMovieBoxProviders,
  probeMovieBoxProviders,
  resetMovieBoxProviders,
} from '../services/moviebox';

interface ApiDocsModalProps {
  onClose: () => void;
}

const TESTABLE_ENDPOINTS = [
  { label: 'GET /api/moviebox/health', path: '/api/moviebox/health' },
  { label: 'GET /api/moviebox/providers', path: '/api/moviebox/providers' },
  { label: 'GET /api/moviebox/home', path: '/api/moviebox/home' },
  {
    label: 'GET /api/moviebox/search?q=Game+of+Thrones',
    path: '/api/moviebox/search?q=Game%20of%20Thrones',
  },
  {
    label: 'GET /api/moviebox/dubs/2036860087691609120',
    path: '/api/moviebox/dubs/2036860087691609120',
  },
];

function ProviderTable({ rows }: { rows: MovieBoxProviderEntry[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="border-b border-white/[0.08] text-[#8E8C86]">
            <th className="py-2.5 pr-4 font-medium">Endpoint / Mirror</th>
            <th className="py-2.5 pr-4 font-medium">State</th>
            <th className="py-2.5 pr-4 font-medium">Latency</th>
            <th className="py-2.5 pr-4 font-medium">Success / Fail</th>
            <th className="py-2.5 font-medium">Last Error</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-white/[0.06] tabular-nums">
          {rows.map((prov) => (
            <tr key={prov.host}>
              <td className="py-2.5 pr-4 font-mono text-[#F5F2EB]">{prov.host}</td>
              <td className="py-2.5 pr-4">
                {prov.alive && !prov.circuit_open ? (
                  <span className="inline-flex items-center gap-1.5 text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Healthy
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-amber-400">
                    <AlertCircle className="h-3.5 w-3.5" />
                    {prov.circuit_open ? 'Circuit Open' : 'Degraded'}
                  </span>
                )}
              </td>
              <td className="py-2.5 pr-4 font-mono text-[#C8C4BA]">
                {prov.avg_latency_ms > 0 ? `${prov.avg_latency_ms} ms` : '—'}
              </td>
              <td className="py-2.5 pr-4 font-mono text-[#C8C4BA]">
                {prov.total_success} / {prov.total_failure}
              </td>
              <td className="py-2.5 text-[#8E8C86]">{prov.last_error || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ApiDocsModal({ onClose }: ApiDocsModalProps) {
  const [docs, setDocs] = useState<MovieBoxDocsSpec | null>(null);
  const [providers, setProviders] = useState<MovieBoxProvidersSnapshot | null>(
    null
  );
  const [probing, setProbing] = useState(false);
  const [testingPath, setTestingPath] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string>('');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    Promise.all([fetchMovieBoxDocs(), fetchMovieBoxProviders()])
      .then(([docRes, provRes]) => {
        setDocs(docRes);
        setProviders(provRes);
      })
      .catch(() => {});

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);

  const handleProbeAll = async () => {
    setProbing(true);
    try {
      const res = await probeMovieBoxProviders();
      setProviders(res.snapshot);
    } finally {
      setProbing(false);
    }
  };

  const handleReset = async () => {
    setProbing(true);
    try {
      const res = await resetMovieBoxProviders();
      setProviders(res.snapshot);
    } finally {
      setProbing(false);
    }
  };

  const handleRunTest = async (path: string) => {
    setTestingPath(path);
    try {
      const res = await fetch(path);
      const data = await res.json();
      setTestResult(JSON.stringify(data, null, 2));
    } catch (err) {
      setTestResult(
        JSON.stringify(
          { error: err instanceof Error ? err.message : 'Request failed' },
          null,
          2
        )
      );
    } finally {
      setTestingPath(null);
    }
  };

  const groupedEndpoints = (docs?.endpoints || []).reduce<
    Record<string, MovieBoxDocsSpec['endpoints']>
  >((acc, ep) => {
    acc[ep.group] = acc[ep.group] || [];
    acc[ep.group].push(ep);
    return acc;
  }, {});

  const totalHealthy =
    (providers?.healthy ?? 0) + (providers?.mobile_cluster?.healthy ?? 0);
  const totalCount =
    (providers?.provider_count ?? 7) +
    (providers?.mobile_cluster?.provider_count ?? 8);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      role="dialog"
      aria-modal="true"
      aria-label="KD Movies Video Sources & MovieBox API Docs"
      className="fixed inset-0 z-[70] overflow-y-auto bg-[#090A0B]/95 backdrop-blur-xl"
    >
      {/* Top Bar */}
      <div className="sticky top-0 z-20 border-b border-white/[0.08] bg-[#090A0B]/90 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-[1200px] items-center justify-between px-5 sm:px-8">
          <div>
            <p className="text-[11px] font-medium tracking-[0.12em] uppercase text-[#D4AF6A]">
              Video Sources & REST Documentation
            </p>
            <h2 className="font-serif text-2xl font-medium text-[#F5F2EB]">
              MovieBox Dual-Layer BFF Integration
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close API docs"
            className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/[0.12] bg-white/[0.04] text-[#F5F2EB] transition-colors hover:border-[#D4AF6A]/60 hover:text-[#D4AF6A] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="mx-auto max-w-[1200px] space-y-10 px-5 py-8 sm:px-8">
        {/* Source Summary */}
        <section className="grid grid-cols-1 gap-6 rounded-xl border border-white/[0.08] bg-[#0F1114] p-6 lg:grid-cols-12">
          <div className="space-y-3 lg:col-span-7">
            <p className="text-xs font-medium tracking-[0.1em] uppercase text-[#D4AF6A]">
              Integrated Video Architecture · {docs?.version || '2.9.1 + Internal BFF v4'}
            </p>
            <h3 className="font-serif text-3xl font-medium text-[#F5F2EB]">
              H5 Web BFF + Signed Mobile/TV Internal BFF
            </h3>
            <p className="text-sm leading-relaxed text-[#B8B4AA]">
              KD Movies fuses both{' '}
              <span className="text-[#F5F2EB]">faisaljs/Moviebox-API</span> (H5 Web
              BFF) and{' '}
              <span className="text-[#F5F2EB]">
                solo12345689/moviebox-internal-api
              </span>{' '}
              (HMAC-MD5 signed Mobile/TV BFF) behind{' '}
              <code className="font-mono text-xs text-[#D4AF6A]">/api/moviebox/*</code>
              . Titles missing on H5 mirrors automatically fall over to the 8-node
              Mobile cluster with multi-language audio dubs, Range-proxied MP4s, and
              inline WebVTT subtitles.
            </p>
            <div className="flex flex-wrap items-center gap-5 pt-1">
              <a
                href="https://github.com/faisaljs/Moviebox-API"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#D4AF6A] hover:underline"
              >
                <span>Moviebox-API (H5 BFF)</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
              <a
                href="https://github.com/solo12345689/moviebox-internal-api/blob/main/OFFICIAL_API_DOCUMENTATION.md"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#D4AF6A] hover:underline"
              >
                <span>OFFICIAL_API_DOCUMENTATION.md</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>

          <div className="space-y-2 border-t border-white/[0.07] pt-4 text-xs text-[#A8A6A0] lg:col-span-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">
            <p className="font-medium text-[#F5F2EB]">Key Capabilities</p>
            <ul className="space-y-1.5">
              {(docs?.capabilities || []).map((cap) => (
                <li key={cap} className="leading-relaxed">
                  · {cap}
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* Internal BFF Cryptographic Signing Protocol */}
        {docs?.signingSpec && (
          <section className="rounded-xl border border-white/[0.08] bg-[#0F1114] p-6">
            <div className="mb-3 flex items-center gap-2 text-xs font-medium tracking-[0.1em] uppercase text-[#D4AF6A]">
              <KeyRound className="h-3.5 w-3.5" />
              <span>Internal BFF Request Signing Protocol (`x-tr-signature`)</span>
            </div>
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="rounded-lg border border-white/[0.06] bg-[#0B0C0E] p-4">
                <p className="mb-2 text-xs font-medium text-[#F5F2EB]">
                  Signed Headers
                </p>
                <ul className="space-y-1 font-mono text-[11px] text-[#C8C4BA]">
                  {docs.signingSpec.headers.map((hdr) => (
                    <li key={hdr}>{hdr}</li>
                  ))}
                </ul>
              </div>
              <div className="rounded-lg border border-white/[0.06] bg-[#0B0C0E] p-4">
                <p className="mb-2 text-xs font-medium text-[#F5F2EB]">
                  Canonical HMAC-MD5 String
                </p>
                <code className="block font-mono text-[11px] leading-relaxed text-[#D4AF6A] break-all">
                  {docs.signingSpec.canonicalFormat}
                </code>
              </div>
            </div>
          </section>
        )}

        {/* Live Dual-Cluster Provider Health */}
        <section className="space-y-6 rounded-xl border border-white/[0.08] bg-[#0F1114] p-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h3 className="font-serif text-2xl font-medium text-[#F5F2EB]">
                Live Cluster Health ({totalHealthy}/{totalCount} Healthy)
              </h3>
              <p className="mt-1 text-xs text-[#8E8C86]">
                Circuit breaker opens after {providers?.circuit_breaker.threshold ?? 3}{' '}
                failures for {providers?.circuit_breaker.window_seconds ?? 60}s across
                both H5 Web Mirrors and Mobile Signed Edge Nodes.
              </p>
            </div>

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={handleProbeAll}
                disabled={probing}
                className="inline-flex h-9 items-center gap-2 rounded-md bg-[#D4AF6A] px-4 text-xs font-semibold text-[#090A0B] transition-colors hover:bg-[#E2C285] disabled:opacity-60 cursor-pointer"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${probing ? 'animate-spin' : ''}`}
                />
                <span>Probe All Nodes</span>
              </button>

              <button
                type="button"
                onClick={handleReset}
                disabled={probing}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-white/15 bg-white/[0.04] px-3.5 text-xs font-medium text-[#F5F2EB] transition-colors hover:border-[#D4AF6A]/60 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Reset Breakers</span>
              </button>
            </div>
          </div>

          <div className="space-y-5">
            <div>
              <h4 className="mb-2 text-xs font-medium tracking-[0.08em] uppercase text-[#D4AF6A]">
                Layer 1 · H5 Web BFF Mirrors ({providers?.healthy ?? 0}/
                {providers?.provider_count ?? 7})
              </h4>
              <ProviderTable rows={providers?.providers || []} />
            </div>

            {providers?.mobile_cluster && (
              <div>
                <h4 className="mb-2 text-xs font-medium tracking-[0.08em] uppercase text-[#D4AF6A]">
                  Layer 2 · Signed Mobile/TV Internal BFF Nodes (
                  {providers.mobile_cluster.healthy}/
                  {providers.mobile_cluster.provider_count})
                </h4>
                <ProviderTable rows={providers.mobile_cluster.providers} />
              </div>
            )}
          </div>
        </section>

        {/* Endpoint Documentation + Live Tester */}
        <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="space-y-6 rounded-xl border border-white/[0.08] bg-[#0F1114] p-6 lg:col-span-7">
            <h3 className="font-serif text-2xl font-medium text-[#F5F2EB]">
              REST Endpoints Reference
            </h3>

            {Object.entries(groupedEndpoints).map(([group, endpoints]) => (
              <div key={group} className="space-y-2.5">
                <h4 className="text-xs font-medium tracking-[0.1em] uppercase text-[#D4AF6A]">
                  {group}
                </h4>
                <div className="divide-y divide-white/[0.06] rounded-lg border border-white/[0.06] bg-[#0B0C0E]">
                  {endpoints.map((ep) => (
                    <div key={ep.path} className="p-3.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[11px] font-semibold text-[#D4AF6A]">
                          {ep.method}
                        </span>
                        <code className="font-mono text-xs text-[#F5F2EB] break-all">
                          {ep.path}
                        </code>
                      </div>
                      <p className="mt-1 text-xs text-[#8E8C86]">{ep.purpose}</p>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {/* Interactive Endpoint Probe */}
          <div className="flex flex-col rounded-xl border border-white/[0.08] bg-[#0F1114] p-6 lg:col-span-5">
            <h3 className="font-serif text-2xl font-medium text-[#F5F2EB]">
              Live Endpoint Inspector
            </h3>
            <p className="mt-1 text-xs text-[#8E8C86]">
              Execute a live request against the integrated MovieBox backend.
            </p>

            <div className="mt-4 space-y-2">
              {TESTABLE_ENDPOINTS.map((item) => (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => handleRunTest(item.path)}
                  disabled={testingPath !== null}
                  className="flex w-full items-center justify-between rounded-lg border border-white/[0.08] bg-[#0B0C0E] px-3.5 py-2.5 text-left font-mono text-xs text-[#F5F2EB] transition-colors hover:border-[#D4AF6A]/50 cursor-pointer"
                >
                  <span className="truncate pr-2">{item.label}</span>
                  <Play className="h-3.5 w-3.5 shrink-0 text-[#D4AF6A]" />
                </button>
              ))}
            </div>

            <div className="mt-4 flex-1 overflow-hidden rounded-lg border border-white/[0.08] bg-[#070809] p-3.5">
              <pre className="max-h-[420px] overflow-auto font-mono text-[11px] leading-relaxed text-[#C8C4BA]">
                {testingPath
                  ? `Fetching ${testingPath}...`
                  : testResult || '// Select an endpoint above to inspect live JSON'}
              </pre>
            </div>
          </div>
        </section>
      </div>
    </motion.div>
  );
}
