import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { requestVideoPlayback, RoomVideos } from '../apps/web/src/RoomVideos';
import { VideoStorageSettings } from '../apps/web/src/VideoStorageSettings';

const base = { scope: { roomId: 'room', sessionId: 'session' }, enabled: true, canShare: true, transfer: {} as never };
describe('local video interface', () => {
  it('keeps a compact list entry without autoplay or an unnecessary player', () => {
    const html = renderToStaticMarkup(createElement(RoomVideos, { ...base, state: { phase: 'idle', progress: 0 } }));
    expect(html).toContain('aria-label="本房间视频"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('上传视频');
    expect(html).not.toContain('收起视频');
    expect(html).not.toContain('视频仅保存在此浏览器');
    expect(html).not.toContain('视频接收请求');
    expect(html).not.toContain('<video');
    expect(html).not.toContain('autoplay');
  });
  it('exposes an incoming video and explicit receiving consent', () => {
    const html = renderToStaticMarkup(createElement(RoomVideos, { ...base, state: { phase: 'incoming', direction: 'receiving', name: 'short.mp4', progress: 0 } }));
    expect(html).toContain('short.mp4');
    expect(html).toContain('接收视频');
    expect(html).toContain('拒绝视频');
    expect(html).toContain('class="video-accept"');
    expect(html.indexOf('视频接收请求')).toBeLessThan(html.indexOf('上传视频'));
    expect(html.indexOf('接收视频')).toBeLessThan(html.indexOf('<dialog'));
  });
  it('offers one acceptance action for a batch and keeps the picker multi-select', () => {
    const html = renderToStaticMarkup(createElement(RoomVideos, {
      ...base,
      state: {
        phase: 'incoming', direction: 'receiving', progress: 0,
        batch: { total: 2, index: 1, names: ['first.mp4', 'second.mp4'] }
      }
    }));
    expect(html).toContain('multiple=""');
    expect(html).toContain('收到 2 个视频');
    expect(html).toContain('first.mp4');
    expect(html).toContain('second.mp4');
    expect(html.match(/接收全部视频/g)).toHaveLength(1);
    expect(html).not.toContain('>接收视频<');
  });
  it('does not expose video controls for rooms where storage is forbidden', () => {
    const html = renderToStaticMarkup(createElement(RoomVideos, { ...base, enabled: false, state: { phase: 'idle', progress: 0 } }));
    expect(html).toBe('');
  });
  it('offers video-only cleanup choices and explains browser data clearing', () => {
    const html = renderToStaticMarkup(createElement(VideoStorageSettings));
    expect(html).toContain('本地存储');
    expect(html).toContain('清理 30 天前的视频');
    expect(html).toContain('清理 90 天前的视频');
    expect(html).toContain('清除所有本地视频');
    expect(html).toContain('不影响聊天记录');
    expect(html).toContain('网站数据');
  });
});


describe('explicit video playback', () => {
  it('calls native play only on request', async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    await requestVideoPlayback({ play });
    expect(play).toHaveBeenCalledOnce();
  });
  it('falls back to native controls when a browser rejects deferred playback', async () => {
    const play = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    await expect(requestVideoPlayback({ play })).resolves.toBeUndefined();
    expect(play).toHaveBeenCalledOnce();
  });
});
