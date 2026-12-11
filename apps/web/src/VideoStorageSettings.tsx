import { useEffect, useRef, useState } from 'react';
import { clearVideos, subscribeToVideoStorage, summarizeVideos } from './video-storage';
import './video.css';

type Summary = { count: number; bytes: number };
function describeSize(summary: Summary) { return `${summary.count} 个视频 · ${(summary.bytes / 1024 / 1024).toFixed(1)} MiB`; }

export function VideoStorageSettings() {
  const [summary, setSummary] = useState<Summary>();
  const [pending, setPending] = useState<{ before?: number; label: string; summary: Summary }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const previewGeneration = useRef(0);

  useEffect(() => {
    let active = true;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void summarizeVideos().then(value => { if (active && current === revision) setSummary(value); })
        .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '无法读取本地视频存储'); });
    };
    refresh();
    const unsubscribe = subscribeToVideoStorage(refresh);
    return () => { active = false; unsubscribe(); };
  }, []);

  async function preview(days?: number) {
    const current = ++previewGeneration.current;
    setBusy(true); setError(''); setNotice(''); setPending(undefined);
    const before = days ? Date.now() - days * 24 * 60 * 60 * 1000 : undefined;
    try {
      const value = await summarizeVideos(before);
      if (current === previewGeneration.current) setPending({ before, label: days ? `清理 ${days} 天前保存的视频` : '清除所有本地视频', summary: value });
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法预览要清理的视频'); }
    finally { if (current === previewGeneration.current) setBusy(false); }
  }

  async function confirm() {
    if (!pending || busy) return;
    setBusy(true); setError('');
    try {
      const removed = await clearVideos(pending.before);
      setNotice(`已清理 ${describeSize(removed)}。不影响聊天记录及对方保存的视频。`);
      setPending(undefined);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '清理失败，请重试'); }
    finally { setBusy(false); }
  }

  return <details className="video-storage-settings">
    <summary>本地存储</summary>
    <div className="video-storage-panel">
      <h2>本地视频</h2>
      <p role="status">{summary ? describeSize(summary) : '正在读取占用…'}</p>
      <p className="video-help">视频默认一直保留，不自动过期。清理仅影响本浏览器的视频，不影响聊天记录、原文件或对方副本。</p>
      <div className="video-storage-actions">
        <button type="button" disabled={busy} onClick={() => void preview(30)}>清理 30 天前的视频</button>
        <button type="button" disabled={busy} onClick={() => void preview(90)}>清理 90 天前的视频</button>
        <button type="button" disabled={busy} onClick={() => void preview()}>清除所有本地视频</button>
      </div>
      {pending && <div className="video-delete-confirm" role="group" aria-label="确认清理本地视频">
        <p>{pending.label}：将删除 {describeSize(pending.summary)}。删除后无法在本机恢复。</p>
        <button type="button" disabled={busy} onClick={() => void confirm()}>{busy ? '正在清理…' : '确认清理'}</button>
        <button type="button" disabled={busy} onClick={() => { previewGeneration.current += 1; setPending(undefined); }}>取消</button>
      </div>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <p className="video-help">浏览器「清除网站数据」也会删除本地视频；仅清除缓存图片和文件不一定有效。视频在本机未加密，浏览器存储空间不足时也可能清退数据，请勿将这里作为唯一备份。</p>
    </div>
  </details>;
}
