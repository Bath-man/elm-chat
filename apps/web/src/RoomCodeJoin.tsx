import { useState, type FormEvent } from 'react';
import { ROOM_CODE_TTL_MS, type RoomCodeResponse } from '@elm-chat/shared';
import { deriveRoomCode, deriveRoomCodeSecret, generateRoomCode, normalizeRoomCode, roomCodeBrowserKey } from './room-code';
import './room-code.css';

class RoomCodeError extends Error {}
const storageFailure = '请允许本站使用本地存储，再重试。暗号入房需要保存本机身份。';

export function RoomCodeJoin({ saveCreator }: { saveCreator: (roomId: string, token: string) => void }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ url: string; expiresAt: number }>();

  function changeCode(value: string) { setCode(value); setError(''); setResult(undefined); }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(''); setResult(undefined);
    let normalized: string;
    try { normalized = normalizeRoomCode(code); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '暗号格式不正确。'); return; }
    setBusy(true);
    try {
      const { matchKey, material } = await deriveRoomCode(normalized);
      let browserKey: string;
      try { browserKey = await roomCodeBrowserKey(matchKey, window.localStorage); }
      catch { throw new RoomCodeError(storageFailure); }
      const response = await fetch('/api/room-code', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ matchKey, browserKey })
      });
      if (!response.ok) {
        // Do not echo untrusted response text, code or private URLs into errors.
        if (response.status === 409) throw new RoomCodeError('这个暗号已由两方使用。请与对方约定一个新暗号。');
        if (response.status === 410) throw new RoomCodeError('配对已过期或房间已关闭，请与对方约定一个新暗号。');
        if (response.status === 429) throw new RoomCodeError('尝试过于频繁，请稍后再试。');
        throw new RoomCodeError('暂时无法获取房间链接，请稍后重试。');
      }
      const room = await response.json() as RoomCodeResponse;
      if (!room || typeof room.roomId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(room.roomId) ||
          !Number.isFinite(room.expiresAt) ||
          !(
            (typeof room.creatorToken === 'string' && room.creatorToken.length > 0 && room.inviteToken === undefined) ||
            (typeof room.inviteToken === 'string' && room.inviteToken.length > 0 && room.creatorToken === undefined)
          )) {
        throw new RoomCodeError('房间链接无效，请重试。');
      }
      const secret = await deriveRoomCodeSecret(material, room.roomId);
      if (room.creatorToken) {
        try { saveCreator(room.roomId, room.creatorToken); }
        catch { throw new RoomCodeError(storageFailure); }
      }
      const url = new URL(`/c/${room.roomId}`, window.location.origin);
      if (room.inviteToken) url.searchParams.set('invite', room.inviteToken);
      url.hash = secret;
      setResult({ url: url.href, expiresAt: room.expiresAt });
    } catch (cause) {
      setError(cause instanceof RoomCodeError ? cause.message : '无法获取房间链接，请检查网络与浏览器设置后重试。');
    } finally { setBusy(false); }
  }

  return <section className={`room-code-entry${open ? ' is-open' : ''}`} aria-label="暗号入房">
    <button type="button" className="room-code-trigger" aria-expanded={open} aria-controls="room-code-panel" onClick={() => setOpen(!open)}><svg className="action-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="7" cy="7" r="4"/><path d="m10 10 7 7m-3-3 2-2m-5-1 2-2"/></svg>暗号加入</button>
    {open && <div id="room-code-panel" className="room-code-panel">
      <h2>用同一暗号加入</h2>
      <p>双方输入相同暗号，在 {ROOM_CODE_TTL_MS / 60_000} 分钟内配对。</p>
      <form onSubmit={event => void submit(event)}>
        <label htmlFor="room-code-input">暗号</label>
        <input id="room-code-input" value={code} disabled={busy} onChange={event => changeCode(event.target.value)} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-describedby="room-code-help" required />
        <p id="room-code-help">12–128 个字符 · 汉字按 2 个计 · 区分大小写</p>
        <div className="room-code-actions">
          <button type="button" disabled={busy} onClick={() => changeCode(generateRoomCode())}>随机生成</button>
          <button type="submit" className="primary-button" disabled={busy}>{busy ? '正在生成…' : '加入房间'}</button>
        </div>
      </form>
      {error && <p className="error-text" role="alert">{error}</p>}
      {result && <div className="room-code-result" role="status">
        <p>配对成功。请使用自己的链接，不要转发。</p>
        <label htmlFor="room-code-link">房间链接</label>
        <input id="room-code-link" value={result.url} readOnly onFocus={event => event.currentTarget.select()} />
        <a className="primary-button room-code-enter" href={result.url}>进入聊天房间</a>
        <p>链接有效至 {new Date(result.expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} · 请勿公开</p>
      </div>}
      <p>暗号和聊天密钥不会发送给服务器。请勿使用常见短语或个人信息。</p>
    </div>}
  </section>;
}
