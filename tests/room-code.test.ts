import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { base64UrlToBytes, deriveRoomKey } from '@elm-chat/crypto';
import { deriveRoomCode, deriveRoomCodeSecret, generateRoomCode, normalizeRoomCode, roomCodeBrowserKey } from '../apps/web/src/room-code';
import { RoomCodeJoin } from '../apps/web/src/RoomCodeJoin';

function localStorageFixture() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, values };
}

describe('homepage room codes', () => {
  it('normalizes outer whitespace and Unicode without weakening case or internal spacing', () => {
    expect(normalizeRoomCode('  Secret cafe\u0301 phrase  ')).toBe('Secret café phrase');
    expect(normalizeRoomCode('Secret  café phrase')).not.toBe(normalizeRoomCode('secret café phrase'));
    expect(() => normalizeRoomCode('short')).toThrow('12–128');
    expect(() => normalizeRoomCode('a'.repeat(129))).toThrow('12–128');
    expect(normalizeRoomCode('😀'.repeat(12))).toBe('😀'.repeat(12));
  });

  it('counts each Han character as two units, including supplementary characters', () => {
    expect(normalizeRoomCode('  雾灯松影潮𠮷  ')).toBe('雾灯松影潮𠮷');
    expect(normalizeRoomCode('雾灯松影AB12')).toBe('雾灯松影AB12');
    expect(normalizeRoomCode('〇'.repeat(6))).toBe('〇'.repeat(6));
    expect(() => normalizeRoomCode('雾灯松影潮。')).toThrow('每个汉字按 2 个字符计');
    expect(normalizeRoomCode('雾'.repeat(64))).toBe('雾'.repeat(64));
    expect(() => normalizeRoomCode('雾'.repeat(64) + 'A')).toThrow('12–128');
  });

  it('generates a usable 128-bit random code rather than a short room number', () => {
    const first = generateRoomCode();
    expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(base64UrlToBytes(first)).toHaveLength(16);
    expect(normalizeRoomCode(first)).toBe(first);
    expect(generateRoomCode()).not.toBe(first);
  });

  it('derives stable matching values and independently labeled, per-room encryption secrets', async () => {
    const first = await deriveRoomCode('  Secret cafe\u0301 phrase  ');
    const second = await deriveRoomCode('Secret café phrase');
    const different = await deriveRoomCode('secret café phrase');
    expect(first.matchKey).toBe(second.matchKey);
    expect(first.matchKey).not.toBe(different.matchKey);
    expect(first.matchKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.material.extractable).toBe(false);
    const secret = await deriveRoomCodeSecret(first.material, 'room-one');
    expect(secret).toBe(await deriveRoomCodeSecret(second.material, 'room-one'));
    expect(secret).not.toBe(first.matchKey);
    expect(secret).not.toBe(await deriveRoomCodeSecret(first.material, 'room-two'));
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await deriveRoomKey(secret)).algorithm.name).toBe('AES-GCM');
  });

  it('keeps browser retries stable while separating browsers and codes', async () => {
    const alice = localStorageFixture();
    const bob = localStorageFixture();
    const key = 'A'.repeat(43);
    const first = await roomCodeBrowserKey(key, alice);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await roomCodeBrowserKey(key, alice)).toBe(first);
    expect(await roomCodeBrowserKey(key, bob)).not.toBe(first);
    expect(await roomCodeBrowserKey('B'.repeat(43), alice)).not.toBe(first);
    expect([...alice.values.values()]).not.toContain(key);
    expect([...alice.values.values()]).not.toContain(first);
  });

  it('refuses to proceed when it cannot persist a browser identity', async () => {
    await expect(roomCodeBrowserKey('A'.repeat(43), { getItem: () => null, setItem: () => {} })).rejects.toThrow('本地身份');
  });

  it('provides a collapsed accessible homepage entry without changing existing navigation', () => {
    const html = renderToStaticMarkup(createElement(RoomCodeJoin, { saveCreator: () => {} }));
    expect(html).toContain('用暗号进入');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('href=');
  });
});
