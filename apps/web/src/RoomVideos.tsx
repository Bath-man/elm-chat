import { useEffect, useRef, useState } from 'react';
import { MAX_SAVED_VIDEOS, listVideos, readVideo, removeVideo, subscribeToVideoStorage, type SavedVideo, type VideoScope } from './video-storage';
import type { VideoTransfer, VideoTransferState } from './video-transfer';
import './video.css';

/** Some browsers require a second gesture after asynchronous IndexedDB loading. */
export async function requestVideoPlayback(video: Pick<HTMLVideoElement, 'play'>) {
  try { await video.play(); }
  catch { /* The native playback controls remain available. */ }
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
  const [removing, setRemoving] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const pendingPlay = useRef<string | undefined>(undefined);
  const positions = useRef(new Map<string, number>());
  const busy = ['preparing', 'offered', 'incoming', 'transferring'].includes(state.phase);
  const incoming = state.phase === 'incoming';
  const selected = videos.find(video => video.id === selectedId);
  const playerVisible = enabled && Boolean(selected);
  const uploadDisabled = !canShare || busy || videos.length >= MAX_SAVED_VIDEOS;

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
    if (!enabled || !selectedId) { setSource(undefined); return; }
    let active = true;
    let objectUrl: string | undefined;
    setSource(undefined);
    void readVideo(scope, selectedId).then(blob => {
      if (!active) return;
      if (!blob) { setSelectedId(undefined); setError('这个视频已从本机移除'); return; }
      objectUrl = URL.createObjectURL(blob);
      setSource({ id: selectedId, url: objectUrl });
    }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '无法读取视频'); });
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
      <button type="button" aria-label="本房间视频" aria-haspopup="dialog" aria-controls="room-video-list" onClick={() => { if (!dialog.current?.open) dialog.current?.showModal(); }}>本房间视频 <span aria-hidden="true">{videos.length}/{MAX_SAVED_VIDEOS}</span></button>
      <button type="button" disabled={uploadDisabled}
        title={videos.length >= MAX_SAVED_VIDEOS ? '视频已满，请先移除一个本机视频' : !canShare ? '对方在线后可上传' : undefined}
        onClick={() => input.current?.click()}>上传视频</button>
      <input type="file" accept="video/mp4,.mp4" aria-label="选择视频" hidden ref={input} disabled={uploadDisabled} onChange={event => {
        const picker = event.currentTarget;
        const file = picker.files?.[0];
        if (file) void run(() => transfer.share(file)).finally(() => {
          if (picker.files?.[0] === file) picker.value = '';
        });
      }} />
    </div>
    {busy && !incoming && <div className="video-transfer-status">
      <div role="status">
        {state.phase === 'preparing' ? '正在读取视频…' : state.phase === 'offered' ? '等待对方接收' : <>
          {state.direction === 'receiving' ? '正在接收' : '正在发送'} <progress aria-label="视频传输进度" max={1} value={state.progress} /> {Math.round(state.progress * 100)}%
        </>}
      </div>
      <button type="button" onClick={() => {
        transfer.cancel();
        if (input.current) input.current.value = '';
      }}>取消传输</button>
    </div>}
    {selected && <div className="video-player-area">
      <p className="video-now-playing">{selected.name}</p>
      {url ? <video ref={player} src={url} controls playsInline preload="metadata" aria-label="视频播放器" onTimeUpdate={event => positions.current.set(selected.id, event.currentTarget.currentTime)} onLoadedMetadata={event => {
        const position = positions.current.get(selected.id);
        if (position && Number.isFinite(event.currentTarget.duration) && position < event.currentTarget.duration) event.currentTarget.currentTime = position;
        if (pendingPlay.current === selected.id) playSelected(event.currentTarget);
      }} onError={() => setError('无法播放本机副本。请尝试重新上传原文件，建议使用 H.264 编码的 MP4。')} /> : <p role="status" className="video-now-playing">正在读取视频…</p>}
    </div>}
    {state.error && <p className="error-text video-error" role="alert">{state.error}</p>}
    {error && <p className="error-text video-error" role="alert">{error}</p>}
    <dialog id="room-video-list" ref={dialog} className="video-list-dialog" aria-labelledby="room-video-list-title"
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}
      onClose={() => setRemoving(undefined)}>
      <div className="video-dialog-content">
        <header className="video-dialog-header">
          <h2 id="room-video-list-title">本房间视频</h2>
          <button type="button" aria-label="关闭视频列表" onClick={() => dialog.current?.close()}>关闭</button>
        </header>
        {videos.length ? <ul className="video-list" aria-label="本房间已保存视频">{videos.map(video => <li key={video.id}>
          <span className="video-item-name">{video.name}</span>
          <div className="video-actions">
            <button type="button" aria-label={`播放：${video.name}`} aria-pressed={video.id === selectedId} onClick={() => {
              dialog.current?.close();
              setError('');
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
