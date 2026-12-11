import { useEffect, useRef, useState } from 'react';
import { MAX_SAVED_VIDEOS, listVideos, readVideo, removeVideo, subscribeToVideoStorage, type SavedVideo, type VideoScope } from './video-storage';
import type { VideoTransfer, VideoTransferState } from './video-transfer';
import './video.css';

function sizeLabel(bytes: number) { return `${(bytes / 1024 / 1024).toFixed(1)} MiB`; }

/** Some browsers require a second gesture after asynchronous IndexedDB loading. */
export async function requestVideoPlayback(video: Pick<HTMLVideoElement, 'play'>, onBlocked: () => void) {
  try { await video.play(); }
  catch { onBlocked(); }
}

export function RoomVideos({ scope, enabled, canShare, transfer, state, onExpandedChange }: {
  scope: VideoScope;
  enabled: boolean;
  canShare: boolean;
  transfer: VideoTransfer;
  state: VideoTransferState;
  onExpandedChange?: (expanded: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(state.phase === 'incoming');
  const [videos, setVideos] = useState<SavedVideo[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [source, setSource] = useState<{ id: string; url: string }>();
  const [playHint, setPlayHint] = useState('');
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const pendingPlay = useRef<string | undefined>(undefined);
  const positions = useRef(new Map<string, number>());
  const busy = ['preparing', 'offered', 'incoming', 'transferring'].includes(state.phase);
  const selected = videos.find(video => video.id === selectedId);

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

  useEffect(() => {
    if (state.phase === 'incoming') setExpanded(true);
  }, [state.phase]);
  useEffect(() => { onExpandedChange?.(enabled && expanded); }, [enabled, expanded, onExpandedChange]);
  useEffect(() => { if (!expanded) { pendingPlay.current = undefined; player.current?.pause(); } }, [expanded]);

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
    void requestVideoPlayback(video, () => { if (player.current === video) setPlayHint('请点击播放器中的播放按钮开始观看。'); });
  }

  async function run(action: () => Promise<void>) {
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '视频操作失败，请重试'); }
  }

  if (!enabled) return null;
  return <section className={`room-videos${expanded ? ' is-expanded' : ''}`} aria-label="房间视频">
    <div className="video-toolbar">
      <button type="button" aria-label="本房间视频" aria-expanded={expanded} aria-controls="room-video-panel" onClick={() => setExpanded(value => !value)}>本房间视频<span className="video-count"> {videos.length}/{MAX_SAVED_VIDEOS}</span></button>
      {busy && <span className="video-compact-status" role="status">{state.phase === 'incoming' ? '收到视频邀请' : state.phase === 'offered' ? '等待接收' : '正在传输视频'}</span>}
      {expanded && <button type="button" className="video-collapse" onClick={() => setExpanded(false)}>收起视频</button>}
    </div>
    <div id="room-video-panel" hidden={!expanded}>
      {selected && <div className="video-player-area">
        <p className="video-now-playing">{selected.name}</p>
        {url ? <video ref={player} src={url} controls playsInline preload="metadata" aria-label="视频播放器" onTimeUpdate={event => positions.current.set(selected.id, event.currentTarget.currentTime)} onLoadedMetadata={event => {
          const position = positions.current.get(selected.id);
          if (position && Number.isFinite(event.currentTarget.duration) && position < event.currentTarget.duration) event.currentTarget.currentTime = position;
          if (expanded && pendingPlay.current === selected.id) playSelected(event.currentTarget);
        }} onError={() => setError('浏览器无法播放此视频。建议使用 H.264 编码的 MP4 视频。')} /> : <p role="status">正在读取视频…</p>}
      </div>}
      {playHint && <p className="video-help" role="status">{playHint}</p>}
      <div className="video-add-row">
        <button type="button" disabled={!canShare || busy || videos.length >= MAX_SAVED_VIDEOS} onClick={() => input.current?.click()}>选择视频并分享</button>
        <input type="file" accept="video/mp4,.mp4" aria-label="选择视频" className="sr-only" ref={input} disabled={!canShare || busy || videos.length >= MAX_SAVED_VIDEOS} onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void run(() => transfer.share(file));
        }} />
        <span className="video-help">每房间最多 {MAX_SAVED_VIDEOS} 个 · 单个 MP4 ≤ 25 MiB</span>
      </div>
      {!canShare && <p className="video-help">当前只能观看本机视频，连接恢复后才能分享。</p>}
      {videos.length >= MAX_SAVED_VIDEOS && <p className="video-help">本房间已存满，请先移除一个视频再保存新视频。</p>}
      <div className="video-transfer-status" aria-live="polite">
        {state.name && busy && <p>{state.name}</p>}
        {state.phase === 'incoming' && <div className="video-actions"><button type="button" disabled={!canShare} onClick={() => void run(() => transfer.accept())}>接收视频</button><button type="button" onClick={() => transfer.cancel()}>拒绝视频</button></div>}
        {state.phase === 'preparing' && <p>正在保存并准备分享…</p>}
        {state.phase === 'offered' && <p>已保存到本机，等待对方接收…</p>}
        {state.phase === 'transferring' && <p>{state.direction === 'receiving' ? '正在接收' : '正在发送'} <progress aria-label="视频传输进度" max={1} value={state.progress} /> {Math.round(state.progress * 100)}%</p>}
        {busy && state.phase !== 'incoming' && <button type="button" onClick={() => transfer.cancel()}>取消传输</button>}
        {state.phase === 'complete' && <p>视频已接收并保存，可从列表选择播放。</p>}
        {state.error && <p className="error-text" role="alert">{state.error}</p>}
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
      {videos.length ? <ul className="video-list" aria-label="本房间已保存视频">{videos.map(video => <li key={video.id}>
        <div className="video-item-info"><span className="video-item-name">{video.name}</span><small>{sizeLabel(video.size)} · {new Date(video.savedAt).toLocaleDateString('zh-CN')}</small></div>
        <div className="video-actions">
          <button type="button" aria-label={`播放：${video.name}`} aria-pressed={video.id === selectedId} onClick={() => {
            setError(''); setPlayHint('');
            pendingPlay.current = video.id;
            if (selectedId === video.id && player.current) playSelected(player.current);
            else setSelectedId(video.id);
          }}>播放</button>
          <button type="button" aria-label={`分享：${video.name}`} disabled={!canShare || busy} onClick={() => void run(() => transfer.reshare(video.id))}>分享</button>
          <button type="button" aria-label={`移除：${video.name}`} onClick={() => setRemoving(video.id)}>移除</button>
        </div>
        {removing === video.id && <div className="video-delete-confirm" role="group" aria-label="确认移除本机视频"><p>仅移除此浏览器的副本，不影响对方。{selectedId === video.id ? '当前播放会停止。' : ''}</p><button type="button" onClick={() => void run(async () => { await removeVideo(scope, video.id); setRemoving(undefined); })}>确认移除</button><button type="button" onClick={() => setRemoving(undefined)}>取消</button></div>}
      </li>)}</ul> : <p className="video-empty">暂无本地视频。新视频保存后会出现在这里。</p>}
      <p className="video-help video-storage-note">视频仅保存在此浏览器，不进入聊天记录或备份；可在首页「本地存储」中清理。</p>
    </div>
  </section>;
}
