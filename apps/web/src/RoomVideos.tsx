import { useEffect, useRef, useState } from 'react';
import { MAX_SAVED_VIDEOS, listVideos, readVideo, removeSyncedVideos, removeVideo, subscribeToVideoStorage, type SavedVideo, type VideoScope } from './video-storage';
import type { VideoSyncRequest, VideoTransfer, VideoTransferState } from './video-transfer';
import { canCompressVideo } from './video-compression';
import './video.css';

/** Some browsers require a second gesture after asynchronous IndexedDB loading. */
export async function requestVideoPlayback(video: Pick<HTMLVideoElement, 'play'>) {
  try { await video.play(); }
  catch { /* The native playback controls remain available. */ }
}

type PlaybackSync = Extract<VideoSyncRequest, { kind: 'playback' }>;
type PendingSync = {
  id: string;
  request: PlaybackSync;
  current: () => boolean;
  finish: (error?: Error) => void;
};

function VideoCover({ scope, id }: { scope: VideoScope; id: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let active = true;
    let source: string | undefined;
    void readVideo(scope, id).then(blob => {
      if (active && blob) setUrl(source = URL.createObjectURL(blob));
    }).catch(() => { /* Keep the placeholder for unreadable videos. */ });
    return () => {
      active = false;
      if (source) URL.revokeObjectURL(source);
    };
  }, [scope.roomId, scope.sessionId, id]);
  return <span className="video-cover" aria-hidden="true">
    <span>▶</span>
    {url && <video src={url} preload="auto" muted playsInline onLoadedData={event => { event.currentTarget.hidden = false; }} hidden />}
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
  const [removing, setRemoving] = useState<string>();
  const [removalPreview, setRemovalPreview] = useState<{ request: VideoSyncRequest; videos: SavedVideo[] }>();
  const input = useRef<HTMLInputElement>(null);
  const compressUpload = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const syncMenu = useRef<HTMLDivElement>(null);
  const syncButton = useRef<HTMLButtonElement>(null);
  const pendingPlay = useRef<string | undefined>(undefined);
  const pendingSync = useRef<PendingSync | undefined>(undefined);
  const positions = useRef(new Map<string, number>());
  const transferBusy = ['compressing', 'preparing', 'offered', 'incoming', 'transferring'].includes(state.phase);
  const sync = state.sync;
  const incomingSync = sync?.phase === 'incoming' ? sync.request : undefined;
  const syncRemovals = removalPreview?.request === incomingSync ? removalPreview?.videos : undefined;
  const syncBusy = sync?.phase === 'offered' || sync?.phase === 'incoming' || sync?.phase === 'applying' || sync?.phase === 'waiting-video';
  const incoming = state.phase === 'incoming';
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
  function playSelected(video: HTMLVideoElement) {
    pendingPlay.current = undefined;
    void requestVideoPlayback(video);
  }

  function sizePlayer(video: HTMLVideoElement) {
    if (video.videoWidth && video.videoHeight) video.style.setProperty('--video-aspect', String(video.videoWidth / video.videoHeight));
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
      if (pending.request.paused) video.pause();
      else {
        try { await video.play(); }
        catch { setError('进度已同步，请点击播放器继续播放'); }
      }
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
        <p role="status" className="video-incoming-name">{state.name}</p>
        <button type="button" className="video-accept" disabled={!canShare} onClick={() => void run(() => transfer.accept())}>接收视频</button>
        <button type="button" onClick={() => transfer.cancel()}>拒绝视频</button>
      </div>}
      {incomingSync && <div className="video-incoming" role="group" aria-label="视频同步请求">
        <p role="status" className="video-incoming-name" title={incomingSync.kind === 'playback' ? incomingSync.video.name : undefined}>
          {incomingSync.kind === 'playback' ? `进度同步 · ${incomingSync.video.name} · ${Math.floor(incomingSync.currentTime / 60)}:${String(Math.floor(incomingSync.currentTime % 60)).padStart(2, '0')}`
            : syncRemovals ? `列表同步 · 移除 ${syncRemovals.length} 个本机视频` : '列表同步 · 正在核对视频'}
        </p>
        <button type="button" className="video-accept" disabled={!canShare || (incomingSync.kind === 'list' && !syncRemovals)} onClick={() => void run(() => transfer.acceptSync(acceptSync))}>{incomingSync.kind === 'list' ? '确认移除' : '接受同步'}</button>
        <button type="button" onClick={() => void run(() => transfer.rejectSync())}>拒绝同步</button>
        {syncRemovals && syncRemovals.length > 0 && <ul className="video-sync-removals" aria-label="将移除的本机视频">
          {syncRemovals.map(video => <li key={video.id}>{video.name}</li>)}
        </ul>}
      </div>}
      <button type="button" aria-label="本房间视频" aria-haspopup="dialog" aria-controls="room-video-list" onClick={openList}>本房间视频 <span aria-hidden="true">{videos.length}/{MAX_SAVED_VIDEOS}</span></button>
      <button type="button" disabled={uploadDisabled}
        title={videos.length >= MAX_SAVED_VIDEOS ? '视频已满，请先移除一个本机视频' : !canShare ? '对方在线后可上传' : undefined}
        onClick={() => { compressUpload.current = false; input.current?.click(); }}>上传视频</button>
      {canCompressVideo() && <button type="button" disabled={uploadDisabled}
        title="在本机降低画质，压缩时间约为视频时长。原文件最大 100 MiB，压缩后最大 25 MiB。"
        onClick={() => { compressUpload.current = true; input.current?.click(); }}>压缩上传</button>}
      <input type="file" accept="video/mp4,.mp4" aria-label="选择视频" hidden ref={input} disabled={uploadDisabled} onChange={event => {
        const picker = event.currentTarget;
        const file = picker.files?.[0];
        const compress = compressUpload.current;
        compressUpload.current = false;
        if (file) void run(() => transfer.share(file, { compress })).finally(() => {
          if (picker.files?.[0] === file) picker.value = '';
        });
      }} />
      <div className="video-sync-control" ref={syncMenu}>
        <button type="button" ref={syncButton} aria-expanded={syncOpen} aria-controls="video-sync-options"
          disabled={!canShare || transferBusy || syncBusy} onClick={() => setSyncOpen(open => !open)}>同步</button>
        {syncOpen && canShare && !transferBusy && !syncBusy && <div className="video-sync-options" id="video-sync-options" role="group" aria-label="视频同步选项">
          <button type="button" disabled={!selected || !url} onClick={() => {
            const video = player.current;
            if (!selected || !video || video.readyState < 1) { setError('请先选择并加载视频'); return; }
            setSyncOpen(false);
            const { id, name, sha256 } = selected;
            void run(() => transfer.requestSync({ kind: 'playback', video: { id, name, sha256 }, currentTime: video.currentTime, paused: video.paused }));
          }}>进度同步</button>
          <button type="button" onClick={() => {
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
        if (playerVisible) {
          player.current?.pause();
          pendingPlay.current = undefined;
        }
        setExpanded(!playerVisible);
      }}>{playerVisible ? '收起' : '展开'}</button>
    </div>
    {transferBusy && !incoming && <div className="video-transfer-status">
      <div role="status">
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
    {sync && sync.phase !== 'incoming' && !transferBusy && <div className="video-transfer-status">
      <p role={sync.phase === 'error' ? 'alert' : 'status'}>{sync.phase === 'offered' ? '等待对方确认同步' : sync.phase === 'waiting-video' ? '本机缺少该视频，等待对方发送…' : sync.phase === 'applying' ? '正在应用同步…' : sync.phase === 'complete' ? '同步完成' : sync.error}</p>
      {(sync.phase === 'offered' || sync.phase === 'waiting-video') && <button type="button" onClick={() => void run(() => transfer.rejectSync())}>取消同步</button>}
    </div>}
    {selected && <div className="video-player-area" id="room-video-player" hidden={!playerVisible}>
      {url ? <video key={selected.id} ref={player} src={url} controls playsInline preload="metadata" aria-label="视频播放器" title={selected.name} onTimeUpdate={event => positions.current.set(selected.id, event.currentTarget.currentTime)} onResize={event => sizePlayer(event.currentTarget)} onLoadedMetadata={event => {
        sizePlayer(event.currentTarget);
        const pending = pendingSync.current;
        if (pending?.id === selected.id) { void applyPlayback(event.currentTarget, pending); return; }
        const position = positions.current.get(selected.id);
        if (position && Number.isFinite(event.currentTarget.duration) && position < event.currentTarget.duration) event.currentTarget.currentTime = position;
        if (pendingPlay.current === selected.id) playSelected(event.currentTarget);
      }} onError={() => {
        const message = '无法播放本机副本。请尝试重新上传原文件，建议使用 H.264 编码的 MP4。';
        if (pendingSync.current?.id === selected.id) pendingSync.current.finish(new Error(message));
        setError(message);
      }} /> : <p role="status" className="video-now-playing">正在读取视频…</p>}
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
            <button type="button" aria-label={`播放：${video.name}`} aria-pressed={video.id === selectedId} onClick={() => {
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
