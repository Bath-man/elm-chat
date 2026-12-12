import { useEffect, useRef, useState } from 'react';
import { MAX_SAVED_VIDEOS, listVideos, readVideo, removeSyncedVideos, removeVideo, subscribeToVideoStorage, type SavedVideo, type VideoScope } from './video-storage';
import type { VideoPlaybackSnapshot, VideoSyncRequest, VideoTransfer, VideoTransferState } from './video-transfer';
import './video.css';

/** Some browsers require a second gesture after asynchronous IndexedDB loading. */
export async function requestVideoPlayback(video: Pick<HTMLVideoElement, 'play'>) {
  try { await video.play(); }
  catch { /* The native playback controls remain available. */ }
}

type PendingSync = {
  id: string;
  request: VideoPlaybackSnapshot;
  current: () => boolean;
  finish: (error?: Error) => void;
};

function VideoRequestDetails({ label, names }: { label: string; names: string[] }) {
  return <details className="video-request-details">
    <summary aria-label={`查看${label}`}>详情</summary>
    <ul className="video-request-list" aria-label={label}>{names.map((name, index) => <li key={index}>{name}</li>)}</ul>
  </details>;
}

function VideoCover({ scope, id }: { scope: VideoScope; id: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let active = true;
    let source: string | undefined;
    let releaseDecoder: (() => void) | undefined;
    void readVideo(scope, id).then(blob => {
      if (!active || !blob) return;
      const video = document.createElement('video');
      const videoUrl = URL.createObjectURL(blob);
      const release = releaseDecoder = () => {
        releaseDecoder = undefined;
        video.onloadeddata = video.onerror = null;
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(videoUrl);
      };
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.onloadeddata = () => {
        try {
          if (!active || !video.videoWidth || !video.videoHeight) return;
          const canvas = document.createElement('canvas');
          const scale = Math.min(1, 480 / video.videoWidth);
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          const context = canvas.getContext('2d');
          if (!context) return;
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          canvas.toBlob(image => {
            if (active && image) setUrl(source = URL.createObjectURL(image));
          }, 'image/jpeg', 0.82);
        } catch { /* Keep the placeholder if this browser cannot draw the frame. */ }
        finally {
          release();
        }
      };
      video.onerror = release;
      video.src = videoUrl;
    }).catch(() => { /* Keep the placeholder for unreadable videos. */ });
    return () => {
      active = false;
      if (source) URL.revokeObjectURL(source);
      releaseDecoder?.();
    };
  }, [scope.roomId, scope.sessionId, id]);
  return <span className="video-cover" aria-hidden="true">
    {!url && <span>▶</span>}
    {url && <img src={url} alt="" />}
  </span>;
}

export function RoomVideos({ scope, enabled, canShare, transfer, state, onPlayerVisibilityChange }: {
  scope: VideoScope;
  enabled: boolean;
  canShare: boolean;
  transfer: VideoTransfer;
  state: VideoTransferState;
  onPlayerVisibilityChange?: (visible: boolean) => void;
}) {
  const [videos, setVideos] = useState<SavedVideo[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [source, setSource] = useState<{ id: string; url: string }>();
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncToast, setSyncToast] = useState(false);
  const [playbackBlocked, setPlaybackBlocked] = useState<HTMLVideoElement>();
  const [playingUrl, setPlayingUrl] = useState<string>();
  const [mutedUrl, setMutedUrl] = useState<string>();
  const [timeline, setTimeline] = useState<{ url: string; time: number; duration: number }>();
  const [removing, setRemoving] = useState<string>();
  const [removalPreview, setRemovalPreview] = useState<{ request: VideoSyncRequest; videos: SavedVideo[] }>();
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const syncMenu = useRef<HTMLDivElement>(null);
  const syncButton = useRef<HTMLButtonElement>(null);
  const pendingPlay = useRef<string | undefined>(undefined);
  const pendingSync = useRef<PendingSync | undefined>(undefined);
  const localStart = useRef<{ video: HTMLVideoElement; at: number; started: boolean; recovered: boolean } | undefined>(undefined);
  const audibleFollower = useRef<string | undefined>(undefined);
  const positions = useRef(new Map<string, number>());
  const transferBusy = ['compressing', 'preparing', 'offered', 'incoming', 'transferring'].includes(state.phase);
  const sync = state.sync;
  const playbackId = state.playback?.id;
  const playbackRole = state.playback?.role;
  // Keep Android playback inline without the browser's native control surface.
  const inlineControls = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
  const managedControls = inlineControls || playbackRole === 'follower';
  // The host publishes local controls; only the follower may apply remote state.
  const remote = playbackRole === 'follower' ? state.playback?.remote : undefined;
  const remoteVideo = remote && videos.find(video => video.id === remote.video.id && video.sha256 === remote.video.sha256);
  const incomingSync = sync?.phase === 'incoming' ? sync.request : undefined;
  const syncRemovals = removalPreview?.request === incomingSync ? removalPreview?.videos : undefined;
  const syncBusy = sync?.phase === 'offered' || sync?.phase === 'incoming' || sync?.phase === 'applying' || sync?.phase === 'waiting-video';
  const incoming = state.phase === 'incoming';
  const batch = state.batch;
  const selected = videos.find(video => video.id === selectedId);
  const playerVisible = enabled && expanded && Boolean(selected);
  const uploadDisabled = !canShare || transferBusy || syncBusy || videos.length >= MAX_SAVED_VIDEOS;

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void listVideos(scope).then(items => {
        if (!active || current !== revision) return;
        setVideos(items);
        setSelectedId(id => id && !items.some(item => item.id === id) ? undefined : id);
      }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '无法读取本地视频'); });
    };
    refresh();
    const unsubscribe = subscribeToVideoStorage(refresh);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [scope.roomId, scope.sessionId, enabled]);

  useEffect(() => { onPlayerVisibilityChange?.(playerVisible); }, [playerVisible, onPlayerVisibilityChange]);

  const completedSync = sync?.phase === 'complete' ? sync : undefined;
  useEffect(() => {
    if (!completedSync) return;
    setSyncToast(true);
    const timer = window.setTimeout(() => setSyncToast(false), 2400);
    return () => {
      window.clearTimeout(timer);
      setSyncToast(false);
    };
  }, [completedSync]);

  useEffect(() => {
    if (!syncOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Node && !syncMenu.current?.contains(event.target)) setSyncOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') { setSyncOpen(false); syncButton.current?.focus(); }
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [syncOpen]);

  useEffect(() => {
    if (incomingSync?.kind !== 'list') {
      setRemovalPreview(undefined);
      return;
    }
    let active = true;
    void listVideos(scope).then(items => {
      if (!active) return;
      const videos = items.filter(item => !incomingSync.videos.some(video => video.id === item.id && video.sha256 === item.sha256));
      setRemovalPreview({ request: incomingSync, videos });
    }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '无法读取本地视频'); });
    return () => { active = false; };
  }, [incomingSync, scope]);

  useEffect(() => () => pendingSync.current?.finish(new Error('同步请求已失效')), [scope]);

  useEffect(() => {
    if (!enabled || !selectedId) { setSource(undefined); return; }
    let active = true;
    let objectUrl: string | undefined;
    setSource(undefined);
    void readVideo(scope, selectedId).then(blob => {
      if (!active) return;
      if (!blob) throw new Error('这个视频已从本机移除');
      objectUrl = URL.createObjectURL(blob);
      setSource({ id: selectedId, url: objectUrl });
    }).catch(cause => {
      if (!active) return;
      const error = cause instanceof Error ? cause : new Error('无法读取视频');
      if (pendingSync.current?.id === selectedId) pendingSync.current.finish(error);
      setSelectedId(undefined);
      setError(error.message);
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [scope.roomId, scope.sessionId, selectedId, enabled]);

  const url = source && source.id === selectedId ? source.url : undefined;
  const isPlaying = url !== undefined && url === playingUrl;
  const isMuted = url !== undefined && url === mutedUrl;
  const progress = timeline?.url === url ? timeline : undefined;
  const showPlaybackButton = playbackRole !== 'follower' || (remoteVideo?.id === selectedId && remote && !remote.paused && !isPlaying);
  const playbackLabel = isPlaying ? '暂停视频' : '播放视频';

  function playbackSnapshot(video: HTMLVideoElement, item: SavedVideo): VideoPlaybackSnapshot | undefined {
    if (video.readyState < 1 || !Number.isFinite(video.currentTime)) return;
    const { id, name, sha256 } = item;
    return { kind: 'playback', video: { id, name, sha256 }, currentTime: video.currentTime, paused: video.paused || video.ended };
  }

  function publishPlayback(video: HTMLVideoElement) {
    if (playbackRole !== 'host' || !selected || player.current !== video) return;
    const snapshot = playbackSnapshot(video, selected);
    if (snapshot) void transfer.publishPlayback(snapshot).catch(cause => {
      setError(cause instanceof Error ? cause.message : '无法发送播放状态');
    });
  }

  useEffect(() => {
    if (playbackRole !== 'host' || !selectedId) return;
    const publish = () => { if (player.current) publishPlayback(player.current); };
    publish();
    const timer = window.setInterval(publish, 1000);
    return () => window.clearInterval(timer);
  }, [playbackId, playbackRole, selectedId, url, videos, transfer]);

  // Selecting a new local copy may take longer than receiving the next state.
  // Once its metadata is ready, apply only the current state from the host.
  useEffect(() => {
    if (!remote) return;
    if (!remoteVideo || selectedId !== remoteVideo.id) {
      player.current?.pause();
      pendingPlay.current = undefined;
      setSelectedId(remoteVideo?.id);
      if (remoteVideo) setExpanded(true);
      return;
    }
    if (player.current && player.current.readyState >= 1) applyRemotePlayback(player.current, remote);
  }, [remote, remoteVideo, selectedId, url]);

  useEffect(() => { setPlaybackBlocked(undefined); }, [playbackId, url]);

  function applyRemotePlayback(video: HTMLVideoElement, snapshot: VideoPlaybackSnapshot) {
    if (!Number.isFinite(video.duration)) return;
    const position = Math.min(video.duration, snapshot.currentTime);
    if (!video.seeking && Math.abs(video.currentTime - position) > (snapshot.paused ? 0.08 : 0.45)) video.currentTime = position;
    // WebViews can reject audible play() without a fresh gesture. Also avoid
    // taking audio focus from the host when both participants use one device.
    if (audibleFollower.current !== playbackId) video.muted = true;
    if (snapshot.paused) video.pause();
    else if (video.paused && playbackBlocked !== video) {
      void video.play().catch(cause => {
        if (player.current !== video) return;
        if (cause instanceof DOMException && cause.name === 'AbortError') return; // newer remote pause/seek
        setPlaybackBlocked(video);
        if (!(cause instanceof DOMException && cause.name === 'NotAllowedError')) setError('本机无法开始同步播放，请点「播放视频」重试。');
      });
    }
  }

  function playSelected(video: HTMLVideoElement) {
    pendingPlay.current = undefined;
    if (playbackRole === 'follower') {
      if (remote && !remote.paused) startLocalPlayback(video);
    }
    else if (inlineControls) startLocalPlayback(video);
    else void requestVideoPlayback(video);
  }

  function startLocalPlayback(video: HTMLVideoElement) {
    if (!video.paused && !video.ended) return;
    if (inlineControls && playbackRole !== 'follower') localStart.current = { video, at: performance.now(), started: false, recovered: false };
    playWithFeedback(video);
  }

  function playWithFeedback(video: HTMLVideoElement) {
    // Invoke directly from the trusted click when possible.
    void video.play().catch(cause => {
      if (player.current !== video || !video.paused) return;
      if (cause instanceof DOMException && cause.name === 'AbortError') return; // handled by the pause event
      setError(cause instanceof DOMException && cause.name === 'NotAllowedError'
        ? '浏览器阻止了播放，请点「播放视频」，或检查浏览器的视频播放设置。'
        : '无法播放此视频，请检查浏览器是否支持此视频编码。');
    });
  }

  function handleLocalPause(video: HTMLVideoElement) {
    if (!video.paused) return; // an earlier queued event after playback has already resumed
    setPlayingUrl(undefined);
    const start = localStart.current;
    if (start?.video === video && playbackRole !== 'follower' && !video.ended && !video.error) {
      // Android owns audio focus and can interrupt even a successful play()
      // call. Our own pause clears this marker; retry only one early interruption.
      if (!start.recovered && !video.muted && !document.hidden && performance.now() - start.at < 1200) {
        start.recovered = true;
        video.muted = true;
        setError('播放被中断，已改用静音模式重试。可手动开启声音。');
        playWithFeedback(video);
        return;
      }
      localStart.current = undefined;
      setError('浏览器中断了视频播放。若反复发生，请关闭 Via 的外部/系统播放器，或用 Chrome 打开房间。');
    }
    publishPlayback(video);
  }

  function pauseLocally(video = player.current) {
    localStart.current = undefined;
    video?.pause();
  }

  function togglePlayback() {
    const video = player.current;
    if (!video) return;
    setError('');
    if (!video.paused && !video.ended) {
      if (playbackRole !== 'follower') pauseLocally(video);
    } else {
      startLocalPlayback(video);
    }
  }

  function toggleSound() {
    const video = player.current;
    if (!video) return;
    video.muted = !video.muted;
    if (playbackRole === 'follower') audibleFollower.current = video.muted ? undefined : playbackId;
    if (!video.muted) setError('');
    if (remote && !remote.paused && video.paused) playWithFeedback(video);
  }

  function updateTimeline(video: HTMLVideoElement) {
    if (managedControls && url && Number.isFinite(video.duration)) setTimeline({ url, duration: video.duration, time: video.currentTime });
  }

  function sizePlayer(video: HTMLVideoElement) {
    if (video.videoWidth && video.videoHeight) video.parentElement?.style.setProperty('--video-aspect', String(video.videoWidth / video.videoHeight));
  }

  function openList() {
    if (!dialog.current?.open) {
      dialog.current?.showModal();
      setListOpen(true);
    }
  }

  async function applyPlayback(video: HTMLVideoElement, pending: PendingSync) {
    if (!pending.current()) { pending.finish(new Error('同步请求已失效')); return; }
    try {
      if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error('无法读取视频的播放进度');
      video.currentTime = Math.min(video.duration, pending.request.currentTime);
      // Wait for the follower session before changing play/pause. Its latest
      // snapshot may already supersede the state captured in the offer.
      pending.finish();
    } catch (cause) {
      pending.finish(cause instanceof Error ? cause : new Error('无法同步播放进度'));
    }
  }

  async function acceptSync(request: VideoSyncRequest, current: () => boolean): Promise<void | 'missing'> {
    if (request.kind === 'list') {
      if (!syncRemovals) throw new Error('无法读取待移除的视频');
      await removeSyncedVideos(scope, syncRemovals, current);
      return;
    }
    const items = await listVideos(scope);
    const item = items.find(video => video.id === request.video.id && video.sha256 === request.video.sha256);
    if (!current()) return;
    if (!item) return 'missing';
    pendingPlay.current = undefined;
    setExpanded(true);
    await new Promise<void>((resolve, reject) => {
      const pending: PendingSync = {
        id: item.id, request, current,
        finish(error) {
          clearTimeout(timer);
          if (pendingSync.current === pending) pendingSync.current = undefined;
          if (error) reject(error);
          else resolve();
        }
      };
      const timer = setTimeout(() => pending.finish(new Error('读取视频超时，请重试')), 12_000);
      pendingSync.current = pending;
      if (item.id === selectedId && player.current && player.current.readyState >= 1) void applyPlayback(player.current, pending);
      else setSelectedId(item.id);
    });
  }

  async function run(action: () => Promise<void>) {
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '视频操作失败，请重试'); }
  }

  if (!enabled) return null;
  return <section className="room-videos" aria-label="房间视频">
    <div className="video-toolbar">
      {incoming && <div className="video-incoming" role="group" aria-label="视频接收请求">
        <p role="status" className="video-incoming-name" title={batch ? undefined : state.name}>{batch ? `收到 ${batch.total} 个视频` : state.name}</p>
        {batch && <VideoRequestDetails label="批量接收的视频" names={batch.names} />}
        <button type="button" className="video-accept" disabled={!canShare} onClick={() => void run(() => transfer.accept())}>{batch ? '接收全部视频' : '接收视频'}</button>
        <button type="button" onClick={() => transfer.cancel()}>拒绝视频</button>
      </div>}
      {incomingSync && <div className="video-incoming" role="group" aria-label="视频同步请求">
        <p role="status" className="video-incoming-name" title={incomingSync.kind === 'playback' ? incomingSync.video.name : undefined}>
          {incomingSync.kind === 'playback' ? `进度同步 · ${Math.floor(incomingSync.currentTime / 60)}:${String(Math.floor(incomingSync.currentTime % 60)).padStart(2, '0')} · ${incomingSync.video.name}`
            : syncRemovals ? `移除 ${syncRemovals.length} 个本机视频` : '正在核对视频…'}
        </p>
        {syncRemovals && syncRemovals.length > 0 && <VideoRequestDetails label="将移除的本机视频" names={syncRemovals.map(video => video.name)} />}
        <button type="button" className="video-accept" disabled={!canShare || (incomingSync.kind === 'list' && !syncRemovals)} onClick={() => void run(() => transfer.acceptSync(acceptSync))}>{incomingSync.kind === 'list' ? '确认移除' : '接受同步'}</button>
        <button type="button" onClick={() => void run(() => transfer.rejectSync())}>拒绝同步</button>
      </div>}
      <div className="video-toolbar-controls">
        <button type="button" aria-label="本房间视频" aria-haspopup="dialog" aria-controls="room-video-list" onClick={openList}>本房间视频 <span aria-hidden="true">{videos.length}/{MAX_SAVED_VIDEOS}</span></button>
        <button type="button" disabled={uploadDisabled}
          title="视频会先在本机压缩，再加密传输。单个原视频最大 500 MiB。"
          onClick={() => { input.current?.click(); }}>上传视频</button>
        <input type="file" accept="video/*,.mp4" multiple aria-label="选择视频" hidden ref={input} disabled={uploadDisabled} onChange={event => {
          const picker = event.currentTarget;
          const selection = picker.files;
          const files = Array.from(selection ?? []);
          void run(async () => {
            try {
              if (files.length > 1) await transfer.shareBatch(files, { compress: true });
              else if (files.length === 1) await transfer.share(files[0], { compress: true });
            } finally {
              // Keep provider permissions alive until all picker files have
              // stable local snapshots. Clearing early breaks Android pickers.
              if (picker.files === selection) picker.value = '';
            }
          });
        }} />
        <div className="video-sync-control" ref={syncMenu}>
          <button type="button" ref={syncButton} aria-expanded={syncOpen} aria-controls="video-sync-options"
            className={playbackId ? 'video-sync-active' : undefined}
            disabled={!playbackId && (!canShare || transferBusy || syncBusy)} onClick={() => setSyncOpen(open => !open)}>{playbackId ? '同步中' : '同步'}</button>
          {syncOpen && (playbackId || (canShare && !transferBusy && !syncBusy)) && <div className="video-sync-options" id="video-sync-options" role="group" aria-label="视频同步选项">
            {playbackId ? <button type="button" onClick={() => {
              setSyncOpen(false);
              void run(() => transfer.stopPlayback());
            }}>停止同步</button> : <button type="button" disabled={!selected || !url} onClick={() => {
              const video = player.current;
              const snapshot = selected && video && playbackSnapshot(video, selected);
              if (!snapshot) { setError('请先选择并加载视频'); return; }
              setSyncOpen(false);
              void run(() => transfer.requestSync(snapshot));
            }}>进度同步</button>}
            <button type="button" disabled={!canShare || transferBusy || syncBusy} onClick={() => {
              setSyncOpen(false);
              void run(async () => {
                const items = await listVideos(scope);
                await transfer.requestSync({ kind: 'list', videos: items.map(({ id, sha256 }) => ({ id, sha256 })) });
              });
            }}>视频列表同步</button>
          </div>}
        </div>
        <button type="button" className="video-expand" aria-expanded={playerVisible} aria-controls={selected ? 'room-video-player' : 'room-video-list'} onClick={() => {
          if (!selected) { openList(); return; }
          if (playerVisible && playbackRole !== 'follower') {
            pauseLocally();
            pendingPlay.current = undefined;
          }
          setExpanded(!playerVisible);
        }}>{playerVisible ? '收起' : '展开'}</button>
      </div>
    </div>
    {transferBusy && !incoming && <div className="video-transfer-status">
      <div role="status">
        {batch && <span className="video-batch-count">{state.phase === 'offered' ? `${batch.total} 个视频` : `${batch.index}/${batch.total}`} · </span>}
        {state.phase === 'compressing' ? <>正在压缩 <progress aria-label="视频压缩进度" max={1} value={state.progress} /></>
          : state.phase === 'preparing' ? '正在读取视频…' : state.phase === 'offered' ? '等待对方接收' : <>
          {state.direction === 'receiving' ? '正在接收' : '正在发送'} <progress aria-label="视频传输进度" max={1} value={state.progress} /> {Math.round(state.progress * 100)}%
        </>}
      </div>
      <button type="button" onClick={() => {
        transfer.cancel();
        if (input.current) input.current.value = '';
      }}>取消传输</button>
    </div>}
    {sync && sync.phase !== 'incoming' && sync.phase !== 'complete' && !transferBusy && <div className="video-transfer-status">
      <p role={sync.phase === 'error' ? 'alert' : 'status'}>{sync.phase === 'offered' ? '等待对方确认同步' : sync.phase === 'waiting-video' ? '本机缺少该视频，等待对方发送…' : sync.phase === 'applying' ? '正在应用同步…' : sync.error}</p>
      {(sync.phase === 'offered' || sync.phase === 'waiting-video') && <button type="button" onClick={() => void run(() => transfer.rejectSync())}>取消同步</button>}
    </div>}
    <div className="video-toast" role="status" aria-atomic="true">{syncToast && <span>同步完成</span>}</div>
    {remote && !remoteVideo && <p className="video-transfer-status" role="status">本机缺少「{remote.video.name}」，接收该视频后继续同步。</p>}
    {remote && !remote.paused && playbackBlocked && <p className="video-transfer-status" role="status">请点「播放视频」继续同步。</p>}
    {selected && <div className="video-player-area" id="room-video-player" hidden={!playerVisible}>
      {url ? <div className="video-player-frame">
        <video key={selected.id} ref={player} src={url} controls={!managedControls} playsInline preload="metadata" aria-label="视频播放器" title={selected.name}
          onPlay={event => {
            if (!event.currentTarget.paused) { setPlayingUrl(url); setPlaybackBlocked(undefined); publishPlayback(event.currentTarget); }
          }}
          onPlaying={event => {
            const start = localStart.current;
            if (start?.video === event.currentTarget && !start.started) {
              start.at = performance.now();
              start.started = true;
            }
            publishPlayback(event.currentTarget);
          }}
          onPause={event => handleLocalPause(event.currentTarget)}
          onVolumeChange={event => setMutedUrl(event.currentTarget.muted ? url : undefined)}
          onSeeked={event => publishPlayback(event.currentTarget)}
          onEnded={event => { localStart.current = undefined; setPlayingUrl(undefined); publishPlayback(event.currentTarget); }}
          onEmptied={() => setPlayingUrl(undefined)}
          onTimeUpdate={event => {
            positions.current.set(selected.id, event.currentTarget.currentTime);
            updateTimeline(event.currentTarget);
          }} onResize={event => sizePlayer(event.currentTarget)} onLoadedMetadata={event => {
            sizePlayer(event.currentTarget);
            updateTimeline(event.currentTarget);
            const pending = pendingSync.current;
            if (pending?.id === selected.id) { void applyPlayback(event.currentTarget, pending); return; }
            if (remoteVideo?.id === selected.id && remote) { applyRemotePlayback(event.currentTarget, remote); return; }
            const position = positions.current.get(selected.id);
            if (position && Number.isFinite(event.currentTarget.duration) && position < event.currentTarget.duration) event.currentTarget.currentTime = position;
            if (pendingPlay.current === selected.id) playSelected(event.currentTarget);
            publishPlayback(event.currentTarget);
          }} onError={() => {
            setPlayingUrl(undefined);
            const message = '无法播放本机副本。请尝试重新上传原文件，建议使用 H.264 编码的 MP4。';
            if (pendingSync.current?.id === selected.id) pendingSync.current.finish(new Error(message));
            setError(message);
        }} />
        {showPlaybackButton && <button type="button" className="video-playback-button" aria-label={playbackLabel} title={playbackLabel}
          onClick={togglePlayback}><span aria-hidden="true">{isPlaying ? 'Ⅱ' : '▶'}</span></button>}
        {managedControls && <button type="button" className="video-sound-button"
          onClick={toggleSound}>{isMuted ? '开启声音' : '静音'}</button>}
        {managedControls && <input className="video-seek" type="range" aria-label="视频进度" min={0}
          max={progress?.duration ?? 0} step={0.01} value={progress?.time ?? 0}
          disabled={!progress?.duration || playbackRole === 'follower'} onChange={event => {
            if (!player.current) return;
            player.current.currentTime = event.currentTarget.valueAsNumber;
            updateTimeline(player.current);
          }} />}
      </div> : <p role="status" className="video-now-playing">正在读取视频…</p>}
    </div>}
    {state.error && <p className="error-text video-error" role="alert">{state.error}</p>}
    {error && <p className="error-text video-error" role="alert">{error}</p>}
    <dialog id="room-video-list" ref={dialog} className="video-list-dialog" aria-labelledby="room-video-list-title"
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}
      onClose={() => { setRemoving(undefined); setListOpen(false); }}>
      <div className="video-dialog-content">
        <header className="video-dialog-header">
          <h2 id="room-video-list-title">本房间视频</h2>
          <button type="button" aria-label="关闭视频列表" onClick={() => dialog.current?.close()}>关闭</button>
        </header>
        {videos.length ? <ul className="video-list" aria-label="本房间已保存视频">{videos.map(video => <li key={video.id}>
          {listOpen && <VideoCover scope={scope} id={video.id} />}
          <span className="video-item-name">{video.name}</span>
          <div className="video-actions">
            <button type="button" aria-label={`播放：${video.name}`} aria-pressed={video.id === selectedId}
              disabled={playbackRole === 'follower' && video.id !== remote?.video.id}
              title={playbackRole === 'follower' ? '正在跟随对方选中的视频' : undefined} onClick={() => {
              dialog.current?.close();
              setError('');
              setExpanded(true);
              pendingPlay.current = video.id;
              if (selectedId === video.id && player.current) playSelected(player.current);
              else setSelectedId(video.id);
            }}>播放</button>
            <button type="button" aria-label={`移除：${video.name}`} onClick={() => setRemoving(video.id)}>移除</button>
          </div>
          {removing === video.id && <div className="video-delete-confirm" role="group" aria-label="确认移除本机视频">
            <p>从本机移除这个视频？</p>
            <button type="button" onClick={() => void run(async () => { await removeVideo(scope, video.id); setRemoving(undefined); })}>确认移除</button>
            <button type="button" onClick={() => setRemoving(undefined)}>取消</button>
          </div>}
        </li>)}</ul> : <p className="video-empty">暂无视频</p>}
        {error && removing && <p className="error-text" role="alert">{error}</p>}
      </div>
    </dialog>
  </section>;
}
