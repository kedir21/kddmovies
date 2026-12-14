import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  ChevronRight,
  ChevronLeft,
  Server,
  Loader2,
  Subtitles,
  Film,
  BookOpen,
  Languages,
} from 'lucide-react';
import { motion } from 'motion/react';
import { FilmItem } from '../types/cinema';
import {
  MovieBoxCandidate,
  MovieBoxDubVariant,
  MovieBoxResolveResponse,
  MovieBoxStreamSource,
  buildMovieBoxProxyUrl,
  buildMovieBoxSubtitleUrl,
  resolveMovieBoxStream,
} from '../services/moviebox';

type StreamSource = 'thugtv' | 'vidstuck' | 'moviebox';

interface ScreeningPlayerProps {
  film: FilmItem;
  initialSeason?: number;
  initialEpisode?: number;
  episodeTitle?: string;
  onClose: () => void;
  onOpenDocs?: () => void;
}

interface PlaybackAttempt {
  url: string;
  isDirect: boolean;
  resolution: string;
  codec?: string;
}

const STREAM_SOURCES: Array<{ id: StreamSource; label: string }> = [
  { id: 'thugtv', label: 'ThugTV' },
  { id: 'vidstuck', label: 'VidStuck' },
  { id: 'moviebox', label: 'MovieBox' },
];

const SUBTITLE_PREF_KEY = 'kd_movies_sub_lang';

function checkHevcSupport(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const v = document.createElement('video');
    return Boolean(
      v.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"') ||
        v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"')
    );
  } catch {
    return false;
  }
}

function isHevcSource(src: MovieBoxStreamSource): boolean {
  const codec = (src.codec || '').toLowerCase();
  return codec.includes('hevc') || codec.includes('265') || codec.includes('hvc');
}

function pickInitialSourceIndex(
  sources: MovieBoxStreamSource[],
  hevcOk: boolean
): number {
  if (sources.length === 0) return 0;
  const h264Indices = sources
    .map((src, idx) => ({ src, idx }))
    .filter(({ src }) => !isHevcSource(src));

  const pool =
    h264Indices.length > 0
      ? h264Indices
      : hevcOk
        ? sources.map((src, idx) => ({ src, idx }))
        : sources.map((src, idx) => ({ src, idx }));

  const exact1080 = pool.find(({ src }) => src.resolution === '1080p');
  if (exact1080) return exact1080.idx;
  const exact720 = pool.find(({ src }) => src.resolution === '720p');
  if (exact720) return exact720.idx;
  return pool[0].idx;
}

export function ScreeningPlayer({
  film,
  initialSeason = 1,
  initialEpisode = 1,
  episodeTitle,
  onClose,
  onOpenDocs,
}: ScreeningPlayerProps) {
  const [season, setSeason] = useState(initialSeason);
  const [episode, setEpisode] = useState(initialEpisode);
  const [source, setSource] = useState<StreamSource>('thugtv');

  // MovieBox direct stream state
  const [mbLoading, setMbLoading] = useState(false);
  const [mbError, setMbError] = useState<string | null>(null);
  const [mbData, setMbData] = useState<MovieBoxResolveResponse | null>(null);
  const [mbCandidates, setMbCandidates] = useState<MovieBoxCandidate[]>([]);
  const [mbDubs, setMbDubs] = useState<MovieBoxDubVariant[]>([]);
  const [mbSelectedCandidate, setMbSelectedCandidate] = useState<{
    subjectId: string;
    detailPath?: string;
  } | null>(null);
  const [mbSelectedSourceIdx, setMbSelectedSourceIdx] = useState<number>(0);
  const [mbPlayAttempt, setMbPlayAttempt] = useState<number>(0);
  const [mbSubLang, setMbSubLang] = useState<string>(() => {
    try {
      return window.localStorage.getItem(SUBTITLE_PREF_KEY) || 'en';
    } catch {
      return 'en';
    }
  });

  const videoRef = useRef<HTMLVideoElement>(null);
  const hevcSupported = useMemo(() => checkHevcSupport(), []);

  useEffect(() => {
    setSeason(initialSeason);
    setEpisode(initialEpisode);
    setMbSelectedCandidate(null);
    setMbDubs([]);
    setMbSelectedSourceIdx(0);
    setMbPlayAttempt(0);
  }, [film.tmdbId, initialSeason, initialEpisode]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SUBTITLE_PREF_KEY, mbSubLang);
    } catch {
      // Ignore storage errors
    }
  }, [mbSubLang]);

  // Keyboard shortcuts (Esc to close + MovieBox HTML5 player controls)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }

      if (source !== 'moviebox' || !videoRef.current) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'TEXTAREA')
      ) {
        return;
      }

      const vid = videoRef.current;
      if (e.key === ' ' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (vid.paused) vid.play().catch(() => {});
        else vid.pause();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        vid.currentTime = Math.min(vid.duration || vid.currentTime + 5, vid.currentTime + 5);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        vid.currentTime = Math.max(0, vid.currentTime - 5);
      } else if (e.key.toLowerCase() === 'm') {
        vid.muted = !vid.muted;
      } else if (e.key.toLowerCase() === 'f') {
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        } else {
          vid.requestFullscreen?.().catch(() => {});
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose, source]);

  const activeResolveAbortRef = useRef<AbortController | null>(null);

  const loadMovieBox = useCallback(async () => {
    activeResolveAbortRef.current?.abort();
    const controller = new AbortController();
    activeResolveAbortRef.current = controller;

    setMbLoading(true);
    setMbError(null);
    setMbPlayAttempt(0);
    try {
      const resolved = await resolveMovieBoxStream({
        title: film.title,
        year: film.year,
        kind: film.kind,
        se: season,
        ep: episode,
        subjectId: mbSelectedCandidate?.subjectId,
        detailPath: mbSelectedCandidate?.detailPath,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      setMbData(resolved);
      if (resolved.candidates.length > 0) {
        setMbCandidates(resolved.candidates);
      }
      if (resolved.dubs && resolved.dubs.length > 0) {
        setMbDubs(resolved.dubs);
      }
      if (resolved.sources.length > 0) {
        setMbSelectedSourceIdx(
          pickInitialSourceIndex(resolved.sources, hevcSupported)
        );
      } else {
        setMbSelectedSourceIdx(0);
      }
      if (!resolved.success || !resolved.has_resource || resolved.sources.length === 0) {
        setMbError(
          resolved.error ||
            'MovieBox returned no authorized playable MP4 stream for this title or episode.'
        );
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setMbData(null);
      setMbError(
        err instanceof Error
          ? err.message
          : 'Unable to resolve MovieBox stream.'
      );
    } finally {
      if (!controller.signal.aborted) {
        setMbLoading(false);
      }
    }
  }, [
    film.title,
    film.year,
    film.kind,
    season,
    episode,
    mbSelectedCandidate,
    hevcSupported,
  ]);

  useEffect(() => {
    if (source === 'moviebox') {
      loadMovieBox();
    } else {
      activeResolveAbortRef.current?.abort();
    }
    return () => {
      activeResolveAbortRef.current?.abort();
    };
  }, [source, loadMovieBox]);

  // Dispose previous HTML5 video buffers and abort active range streams on source change or unmount
  useEffect(() => {
    const vid = videoRef.current;
    return () => {
      if (vid) {
        try {
          vid.pause();
          vid.removeAttribute('src');
          vid.load();
        } catch {
          // Ignore teardown errors
        }
      }
    };
  }, [source, mbData?.matched.subject_id, mbSelectedSourceIdx, mbPlayAttempt]);

  const playbackAttempts = useMemo<PlaybackAttempt[]>(() => {
    if (!mbData || !mbData.has_resource || mbData.sources.length === 0) {
      return [];
    }

    const safeIdx =
      mbSelectedSourceIdx >= 0 && mbSelectedSourceIdx < mbData.sources.length
        ? mbSelectedSourceIdx
        : 0;
    const primary = mbData.sources[safeIdx];
    const others = mbData.sources
      .filter((_, idx) => idx !== safeIdx)
      .sort((a, b) => {
        const aPlayable = !isHevcSource(a) || hevcSupported ? 1 : 0;
        const bPlayable = !isHevcSource(b) || hevcSupported ? 1 : 0;
        return bPlayable - aPlayable;
      });

    const orderedSources = [primary, ...others];
    const attempts: PlaybackAttempt[] = [];
    const seenUrls = new Set<string>();

    for (const src of orderedSources) {
      const resLabel = src.resolution || 'best';
      const proxyUrl = buildMovieBoxProxyUrl(
        mbData.matched.subject_id,
        mbData.matched.detail_path,
        mbData.se,
        mbData.ep,
        resLabel,
        src.codec
      );

      if (!seenUrls.has(proxyUrl)) {
        seenUrls.add(proxyUrl);
        attempts.push({
          url: proxyUrl,
          isDirect: false,
          resolution: resLabel,
          codec: src.codec,
        });
      }
    }

    return attempts;
  }, [mbData, mbSelectedSourceIdx, hevcSupported]);

  const activePlayback = playbackAttempts[mbPlayAttempt] || null;
  const movieboxVideoUrl = activePlayback?.url || '';

  const handleVideoError = () => {
    if (mbPlayAttempt + 1 < playbackAttempts.length) {
      setMbPlayAttempt((prev) => prev + 1);
      return;
    }

    const onlyHevcAvailable =
      !hevcSupported &&
      Boolean(mbData?.sources.length) &&
      mbData!.sources.every((s) => isHevcSource(s));

    setMbError(
      onlyHevcAvailable
        ? 'This MovieBox stream only provides HEVC (H.265) video, which is not supported by your current browser. Please switch to ThugTV or VidStuck.'
        : 'Unable to play the MovieBox MP4 stream in this browser. Try another quality or switch to ThugTV / VidStuck.'
    );
  };

  const isSeries = film.kind === 'series';

  const embedUrl =
    source === 'vidstuck'
      ? isSeries
        ? `https://vidstuck.cc/embed/tv/${film.tmdbId}/${season}/${episode}`
        : `https://vidstuck.cc/embed/movie/${film.tmdbId}`
      : isSeries
        ? `https://embed.thugtv.st/tv/${film.tmdbId}/${season}/${episode}`
        : `https://embed.thugtv.st/movie/${film.tmdbId}`;

  const totalSeasons = Math.max(film.seasons || film.seasonsList?.length || 1, 1);

  const availableCaptions = mbData?.captions || [];
  const activeCaption =
    mbSubLang !== 'off'
      ? availableCaptions.find(
          (c) => c.lan.toLowerCase() === mbSubLang.toLowerCase()
        )
      : undefined;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.25 }}
      role="dialog"
      aria-modal="true"
      aria-label={`KD Movies player: ${film.title}`}
      className="fixed inset-0 z-[60] flex flex-col justify-between bg-[#040506] p-4 sm:p-6 lg:p-8"
    >
      {/* Top Bar inside Screening Room */}
      <div className="mx-auto flex w-full max-w-[1160px] flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[11px] font-medium tracking-[0.12em] uppercase text-[#D4AF6A]">
            {isSeries
              ? `KD Movies · Season ${season} · Episode ${episode}`
              : 'KD Movies · Feature Presentation'}
          </p>
          <h2 className="truncate font-serif text-2xl font-medium text-[#F5F2EB]">
            {film.title}
            {episodeTitle ? ` — ${episodeTitle}` : ''}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {/* Source Selector (ThugTV / VidStuck / MovieBox) */}
          <div
            role="group"
            aria-label="Stream source"
            className="flex items-center gap-1 rounded-full border border-white/12 bg-white/[0.04] p-1"
          >
            <Server className="ml-2 mr-1 h-3.5 w-3.5 text-[#D4AF6A]" />
            {STREAM_SOURCES.map((item) => {
              const active = source === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSource(item.id)}
                  className={`h-7 rounded-full px-3 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-[#D4AF6A] text-[#090A0B]'
                      : 'text-[#B8B4AA] hover:text-[#F5F2EB]'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          {/* MovieBox-specific Quality, Audio Dub & Subtitle Controls */}
          {source === 'moviebox' && mbData && mbData.sources.length > 0 && (
            <>
              <select
                aria-label="Stream quality"
                value={mbSelectedSourceIdx}
                onChange={(e) => {
                  setMbError(null);
                  setMbPlayAttempt(0);
                  setMbSelectedSourceIdx(Number(e.target.value));
                }}
                className="h-9 rounded-full border border-white/15 bg-[#0E1013] px-3 font-mono text-xs text-[#F5F2EB] focus:border-[#D4AF6A] focus:outline-none cursor-pointer"
              >
                {mbData.sources.map((src, idx) => {
                  const resValue = src.resolution || 'best';
                  const codecTag = src.codec ? ` · ${src.codec.toUpperCase()}` : '';
                  return (
                    <option key={`${resValue}-${src.codec || 'mp4'}-${idx}`} value={idx}>
                      {resValue}
                      {codecTag}
                    </option>
                  );
                })}
              </select>

              {mbDubs.length > 1 && (
                <div className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-[#0E1013] px-3 text-xs text-[#F5F2EB]">
                  <Languages className="h-3.5 w-3.5 text-[#D4AF6A]" />
                  <select
                    aria-label="Audio dub language"
                    value={mbData.matched.subject_id}
                    onChange={(e) =>
                      setMbSelectedCandidate({
                        subjectId: e.target.value,
                      })
                    }
                    className="bg-transparent text-xs text-[#F5F2EB] focus:outline-none cursor-pointer"
                  >
                    {mbDubs.map((dub) => (
                      <option
                        key={dub.subject_id}
                        value={dub.subject_id}
                        className="bg-[#0E1013]"
                      >
                        {dub.lan_name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {availableCaptions.length > 0 && (
                <div className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-[#0E1013] px-3 text-xs text-[#F5F2EB]">
                  <Subtitles className="h-3.5 w-3.5 text-[#D4AF6A]" />
                  <select
                    aria-label="Subtitle language"
                    value={activeCaption ? activeCaption.lan : 'off'}
                    onChange={(e) => setMbSubLang(e.target.value)}
                    className="bg-transparent text-xs text-[#F5F2EB] focus:outline-none cursor-pointer"
                  >
                    <option value="off" className="bg-[#0E1013]">
                      Subtitles Off
                    </option>
                    {availableCaptions.map((cap) => (
                      <option
                        key={cap.lan}
                        value={cap.lan}
                        className="bg-[#0E1013]"
                      >
                        {cap.lanName || cap.lan.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}

          {/* TV Season & Episode Controls */}
          {isSeries && (
            <div className="flex items-center gap-2 rounded-full border border-white/12 bg-white/[0.04] px-3 py-1.5 text-xs">
              <label htmlFor="player-season" className="text-[#8E8C86]">
                S
              </label>
              <select
                id="player-season"
                value={season}
                onChange={(e) => {
                  setSeason(Number(e.target.value));
                  setEpisode(1);
                }}
                className="bg-transparent font-mono text-[#F5F2EB] focus:outline-none cursor-pointer"
              >
                {Array.from({ length: totalSeasons }).map((_, idx) => (
                  <option
                    key={idx + 1}
                    value={idx + 1}
                    className="bg-[#0E1013] text-[#F5F2EB]"
                  >
                    {idx + 1}
                  </option>
                ))}
              </select>

              <span className="text-white/20">/</span>

              <button
                type="button"
                onClick={() => setEpisode((e) => Math.max(1, e - 1))}
                disabled={episode <= 1}
                aria-label="Previous episode"
                className="text-[#C8C4BA] hover:text-[#D4AF6A] disabled:opacity-30 cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>

              <span className="font-mono text-[#F5F2EB] tabular-nums">
                E{episode}
              </span>

              <button
                type="button"
                onClick={() => setEpisode((e) => e + 1)}
                aria-label="Next episode"
                className="text-[#C8C4BA] hover:text-[#D4AF6A] cursor-pointer"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={onClose}
            aria-label="Exit screening room"
            className="inline-flex h-9 items-center gap-2 rounded-full border border-white/15 bg-white/[0.05] px-4 text-xs font-medium text-[#F5F2EB] transition-colors hover:border-[#D4AF6A]/60 hover:text-[#D4AF6A] cursor-pointer"
          >
            <X className="h-4 w-4" />
            <span className="hidden sm:inline">Close</span>
          </button>
        </div>
      </div>

      {/* MovieBox Alternate Match Selector (if multiple matches / dubs exist) */}
      {source === 'moviebox' && mbCandidates.length > 1 && (
        <div className="mx-auto mt-2 flex w-full max-w-[1160px] items-center gap-2 overflow-x-auto no-scrollbar text-xs">
          <span className="text-[#8E8C86] whitespace-nowrap shrink-0">
            MovieBox Match:
          </span>
          {mbCandidates.slice(0, 5).map((cand) => {
            const isMatched = mbData?.matched.subject_id === cand.subject_id;
            return (
              <button
                key={cand.subject_id}
                type="button"
                onClick={() =>
                  setMbSelectedCandidate({
                    subjectId: cand.subject_id,
                    detailPath: cand.slug,
                  })
                }
                className={`rounded-md border px-2.5 py-1 text-[11px] transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  isMatched
                    ? 'border-[#D4AF6A]/60 bg-[#D4AF6A]/15 text-[#E2C285]'
                    : 'border-white/10 bg-white/[0.03] text-[#9C9A94] hover:text-[#F5F2EB]'
                }`}
              >
                {cand.name}
              </button>
            );
          })}
        </div>
      )}

      {/* Center Video Viewport */}
      <div className="mx-auto my-auto flex w-full max-w-[1160px] items-center justify-center py-4">
        <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-white/[0.1] bg-black shadow-[0_32px_90px_rgba(0,0,0,0.9)]">
          {source === 'moviebox' ? (
            mbLoading ? (
              <div className="flex h-full w-full flex-col items-center justify-center gap-3 text-sm text-[#C8C4BA]">
                <Loader2 className="h-7 w-7 animate-spin text-[#D4AF6A]" />
                <span>Resolving MovieBox direct MP4 stream & captions...</span>
              </div>
            ) : mbError || !movieboxVideoUrl ? (
              <div className="flex h-full w-full flex-col items-center justify-center px-6 text-center">
                <Film className="mb-3 h-8 w-8 text-[#D4AF6A]/70" strokeWidth={1.35} />
                <p className="font-serif text-2xl text-[#F5F2EB]">
                  MovieBox stream unavailable
                </p>
                <p className="mt-2 max-w-md text-xs leading-relaxed text-[#9C9A94]">
                  {mbError || 'No direct stream returned for this selection.'}
                </p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={loadMovieBox}
                    className="h-9 rounded-md border border-white/15 bg-white/[0.05] px-4 text-xs font-medium text-[#F5F2EB] hover:border-[#D4AF6A]/60 cursor-pointer"
                  >
                    Retry MovieBox
                  </button>
                  <button
                    type="button"
                    onClick={() => setSource('thugtv')}
                    className="h-9 rounded-md bg-[#D4AF6A] px-4 text-xs font-semibold text-[#090A0B] hover:bg-[#E2C285] cursor-pointer"
                  >
                    Switch to ThugTV
                  </button>
                  <button
                    type="button"
                    onClick={() => setSource('vidstuck')}
                    className="h-9 rounded-md border border-white/15 bg-white/[0.05] px-4 text-xs font-medium text-[#F5F2EB] hover:border-[#D4AF6A]/60 cursor-pointer"
                  >
                    Switch to VidStuck
                  </button>
                </div>
              </div>
            ) : (
              <video
                ref={videoRef}
                key={movieboxVideoUrl}
                src={movieboxVideoUrl}
                controls
                autoPlay
                playsInline
                onError={handleVideoError}
                className="h-full w-full bg-black"
              >
                {activeCaption && mbData && (
                  <track
                    key={`${activeCaption.lan}-${mbData.matched.subject_id}`}
                    kind="subtitles"
                    label={activeCaption.lanName || activeCaption.lan.toUpperCase()}
                    srcLang={activeCaption.lan}
                    src={buildMovieBoxSubtitleUrl(
                      mbData.matched.subject_id,
                      activeCaption.lan,
                      mbData.matched.detail_path,
                      mbData.se,
                      mbData.ep
                    )}
                    default
                  />
                )}
              </video>
            )
          ) : (
            <iframe
              key={embedUrl}
              src={embedUrl}
              title={`${film.title} stream`}
              width="960"
              height="540"
              frameBorder="0"
              allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
              allowFullScreen
              referrerPolicy="origin"
              className="h-full w-full border-0"
            />
          )}
        </div>
      </div>

      {/* Subtle Footer */}
      <div className="mx-auto flex w-full max-w-[1160px] flex-wrap items-center justify-between gap-2 text-xs text-[#7D7B75]">
        <span>
          {film.director} · {film.year} · Source:{' '}
          {source === 'vidstuck'
            ? 'VidStuck'
            : source === 'moviebox'
              ? activePlayback?.isDirect
                ? 'MovieBox (Direct CDN MP4)'
                : 'MovieBox (Direct MP4 Proxy)'
              : 'ThugTV'}
        </span>

        <div className="flex items-center gap-4">
          {onOpenDocs && (
            <button
              type="button"
              onClick={onOpenDocs}
              className="inline-flex items-center gap-1.5 text-[#9C9A94] transition-colors hover:text-[#D4AF6A] cursor-pointer"
            >
              <BookOpen className="h-3.5 w-3.5" />
              <span>API Docs</span>
            </button>
          )}
          <span className="font-mono tabular-nums">
            TMDB #{film.tmdbId}
          </span>
        </div>
      </div>
    </motion.div>
  );
}
