import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { mediaUrl } from '../services/api';
import type { VideoSource } from '../services/types';
import { useLanguage } from '../i18n';

type PlaybackSettings = { volume: number; muted: boolean; rate: number };
type SafariVideo = HTMLVideoElement & {
  webkitPresentationMode?: string;
  webkitSetPresentationMode?: (mode: string) => void;
};
function savedPreference(key: string, fallback: string) {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}
function savePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Playback also works in private mode. */
  }
}

function isPictureInPicture(video: SafariVideo) {
  return (
    video.webkitPresentationMode === 'picture-in-picture' ||
    document.pictureInPictureElement === video
  );
}

export default function MediaPlayer({
  source,
  nextSource,
  poster,
  autoStart,
  onNearEnd,
  onEnded,
  onRetry,
}: {
  source: VideoSource;
  nextSource?: VideoSource;
  poster: string;
  autoStart: boolean;
  onNearEnd: () => void;
  onEnded: () => void;
  onRetry: () => void;
}) {
  const { t } = useLanguage();
  const [audio, setAudio] = useState(() => savedPreference('pine-audio', 'original'));
  const [subtitle, setSubtitle] = useState(() => savedPreference('pine-subtitle', 'off'));
  const audioChoice = source.audioTracks?.some((track) => track.language === audio)
    ? audio
    : 'original';
  const subtitleChoice = source.subtitles.some((track) => track.language === subtitle)
    ? subtitle
    : 'off';
  const selectedSource = (item: VideoSource) => {
    const track = item.audioTracks?.find((track) => track.language === audio);
    return track ? { ...item, url: track.url } : item;
  };
  const current = selectedSource(source);
  const following = nextSource ? selectedSource(nextSource) : undefined;
  const settings = useRef<PlaybackSettings>({ volume: 1, muted: false, rate: 1 });
  // Safari may enter PiP through system controls without notifying the page first.
  const [pinnedKey, setPinnedKey] = useState<string | undefined>(() =>
    typeof (document.createElement('video') as SafariVideo).webkitSetPresentationMode === 'function'
      ? 'primary'
      : undefined,
  );
  const activeKey = pinnedKey ?? source.id;
  const sources = [{ key: activeKey, source: current, active: true }];
  if (following && following.id !== source.id)
    sources.push({
      key: pinnedKey ? `preload:${following.id}` : following.id,
      source: following,
      active: false,
    });
  return (
    <>
      <div className="media-shell">
        {sources.map((item) => (
          <VideoSlot
            key={item.key}
            source={item.source}
            nextSource={item.active ? following : undefined}
            subtitle={subtitle}
            poster={poster}
            active={item.active}
            keepVideo={!!pinnedKey}
            onPin={() => setPinnedKey(activeKey)}
            autoStart={autoStart}
            settings={settings}
            onNearEnd={onNearEnd}
            onEnded={onEnded}
            onRetry={onRetry}
          />
        ))}
      </div>
      <div className="media-preferences">
        <label>
          <span>{t('Audio')}</span>
          <select
            value={audioChoice}
            disabled={!source.audioTracks?.length}
            onChange={(event) => {
              setAudio(event.target.value);
              savePreference('pine-audio', event.target.value);
            }}
          >
            <option value="original">{t('Original audio')}</option>
            {source.audioTracks?.map((track) => (
              <option key={track.language} value={track.language}>
                {t('Dubbed')} · {track.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{t('Subtitles')}</span>
          <select
            value={subtitleChoice}
            disabled={!source.subtitles.length}
            onChange={(event) => {
              setSubtitle(event.target.value);
              savePreference('pine-subtitle', event.target.value);
            }}
          >
            <option value="off">{t(source.subtitles.length ? 'Off' : 'No subtitles')}</option>
            {source.subtitles.map((track) => (
              <option key={track.language} value={track.language}>
                {track.label}
              </option>
            ))}
          </select>
        </label>
      </div>
    </>
  );
}

function VideoSlot({
  source,
  nextSource,
  subtitle,
  poster,
  active,
  keepVideo,
  onPin,
  autoStart,
  settings,
  onNearEnd,
  onEnded,
  onRetry,
}: {
  source: VideoSource;
  nextSource?: VideoSource;
  subtitle: string;
  poster: string;
  active: boolean;
  keepVideo: boolean;
  onPin: () => void;
  autoStart: boolean;
  settings: { current: PlaybackSettings };
  onNearEnd: () => void;
  onEnded: () => void;
  onRetry: () => void;
}) {
  const { t } = useLanguage();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(true);
  const loadedSource = useRef<{ id: string; url: string } | undefined>(undefined);
  // The callbacks track the active slot without reloading its buffered source.
  const playback = useRef({ active, autoStart });
  playback.current = { active, autoStart };
  const presentation = useRef({ active, onPin });
  presentation.current = { active, onPin };
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const pin = () => {
      if (presentation.current.active && isPictureInPicture(video)) presentation.current.onPin();
    };
    video.addEventListener('enterpictureinpicture', pin);
    video.addEventListener('webkitpresentationmodechanged', pin);
    return () => {
      video.removeEventListener('enterpictureinpicture', pin);
      video.removeEventListener('webkitpresentationmodechanged', pin);
      // Only release the video when leaving the player, never between episodes.
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, []);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let disposed = false;
    let hls: import('hls.js').default | undefined;
    const sameEpisode = loadedSource.current?.id === source.id;
    const resumeTime = sameEpisode ? video.currentTime : 0;
    const resumePlaying = sameEpisode ? !video.paused : undefined;
    let restored = false;
    loadedSource.current = { id: source.id, url: source.url };
    setError(false);
    setBusy(true);
    const restore = () => {
      if (restored || video.readyState < 1) return;
      restored = true;
      if (sameEpisode && resumeTime > 0)
        video.currentTime = Number.isFinite(video.duration)
          ? Math.min(resumeTime, Math.max(0, video.duration - 0.05))
          : resumeTime;
      video.playbackRate = settings.current.rate;
    };
    const ready = () => {
      restore();
      setBusy(false);
      if (playback.current.active && (resumePlaying ?? playback.current.autoStart))
        void video.play().catch(() => {});
    };
    const failed = () => {
      if (disposed) return;
      setBusy(false);
      setError(true);
    };
    video.addEventListener('loadeddata', ready);
    video.addEventListener('loadedmetadata', restore);
    video.addEventListener('error', failed);
    const timer = setTimeout(failed, source.url.includes('/dubbed/') ? 90_000 : 30_000);
    const loaded = () => clearTimeout(timer);
    video.addEventListener('loadeddata', loaded);
    async function load() {
      if (
        /\.m3u8(?:\?|$)/i.test(source.url) &&
        !video!.canPlayType('application/vnd.apple.mpegurl')
      ) {
        const { default: Hls } = await import('hls.js');
        if (disposed) return;
        if (!Hls.isSupported()) return failed();
        hls = new Hls({ maxBufferLength: 20, maxMaxBufferLength: 30, backBufferLength: 10 });
        hls.loadSource(mediaUrl(source.url));
        hls.attachMedia(video!);
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) failed();
        });
      } else {
        const url = mediaUrl(source.url);
        // ended may already have switched the native video synchronously.
        if (video!.getAttribute('src') !== url) video!.src = url;
        else if (video!.readyState >= 2) {
          loaded();
          ready();
        }
        if (playback.current.active && (resumePlaying ?? playback.current.autoStart))
          void video!.play().catch(() => {});
      }
    }
    void load().catch(failed);
    return () => {
      disposed = true;
      clearTimeout(timer);
      video.removeEventListener('loadeddata', ready);
      video.removeEventListener('loadedmetadata', restore);
      video.removeEventListener('loadeddata', loaded);
      video.removeEventListener('error', failed);
      hls?.destroy();
    };
  }, [source.id, source.url]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!active) {
      video.pause();
      video.muted = true;
      return;
    }
    video.volume = settings.current.volume;
    video.muted = settings.current.muted;
    video.playbackRate = settings.current.rate;
    if (autoStart && video.readyState >= 2) void video.play().catch(() => {});
  }, [active, autoStart, settings]);
  const applySubtitles = () => {
    const video = videoRef.current;
    if (!video) return;
    for (const track of Array.from(video.textTracks))
      track.mode = track.language === subtitle ? (active ? 'showing' : 'hidden') : 'disabled';
  };
  useEffect(applySubtitles, [subtitle, active, source.id, source.subtitles]);
  const rememberSettings = () => {
    const video = videoRef.current;
    if (video && active)
      settings.current = { volume: video.volume, muted: video.muted, rate: video.playbackRate };
  };
  return (
    <>
      <video
        ref={videoRef}
        controls={active}
        playsInline
        crossOrigin="anonymous"
        preload="auto"
        style={{ visibility: active ? 'visible' : 'hidden' }}
        aria-hidden={!active}
        tabIndex={active ? 0 : -1}
        poster={active ? mediaUrl(source.cover || poster) : undefined}
        onVolumeChange={rememberSettings}
        onRateChange={rememberSettings}
        onTimeUpdate={(event) => {
          const video = event.currentTarget;
          if (
            active &&
            !video.paused &&
            Number.isFinite(video.duration) &&
            video.duration > 0 &&
            video.duration - video.currentTime <= 20
          )
            onNearEnd();
        }}
        onEnded={() => {
          if (!active) return;
          const video = videoRef.current;
          if (video && (keepVideo || isPictureInPicture(video))) {
            onPin();
            // Keep the native PiP session alive inside the ended event, rather
            // than waiting for a route change and a new media element.
            if (
              nextSource &&
              (!/\.m3u8(?:\?|$)/i.test(nextSource.url) ||
                video.canPlayType('application/vnd.apple.mpegurl'))
            ) {
              video.src = mediaUrl(nextSource.url);
              void video.play().catch(() => {});
            }
          }
          onEnded();
        }}
        aria-label={active ? `${t('Playing episode')} ${source.number}` : undefined}
      >
        {source.subtitles.map((track) => (
          <track
            key={`${source.id}:${track.url}`}
            kind="subtitles"
            src={mediaUrl(track.url)}
            srcLang={track.language}
            label={track.label}
            default={track.language === subtitle}
            onLoad={applySubtitles}
          />
        ))}
      </video>
      {active && busy && !error && (
        <div className="media-loading" role="status" aria-label="Đang tải video">
          <span className="spinner" />
        </div>
      )}
      {active && error && (
        <div className="media-error" role="alert">
          <p>{t('Could not play this episode. Reload the source.')}</p>
          <button className="button secondary" onClick={onRetry}>
            <RefreshCw size={17} />
            Tải lại
          </button>
        </div>
      )}
    </>
  );
}
