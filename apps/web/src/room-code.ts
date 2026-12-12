import { bytesToBase64Url, base64UrlToBytes } from '@elm-chat/crypto';

const encoder = new TextEncoder();
const namespace = 'elm-chat:room-code:v1';
const browserSeedKey = `${namespace}:browser-seed`;
const hanCharacter = /[\p{Unified_Ideograph}〇]/u;

export function normalizeRoomCode(value: string): string {
  const code = value.trim().normalize('NFC');
  let length = 0;
  for (const character of code) {
    length += hanCharacter.test(character) ? 2 : 1;
  }
  if (length < 12 || length > 128) throw new Error('暗号长度须为 12–128，每个汉字按 2 个字符计。');
  return code;
}

export function generateRoomCode(): string {
  // Sixteen uniformly random bytes: 128 bits, not a short guessable room number.
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

async function labeledBits(material: CryptoKey, label: string): Promise<string> {
  const bits = await crypto.subtle.deriveBits({
    name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(namespace), info: encoder.encode(label)
  }, material, 256);
  return bytesToBase64Url(new Uint8Array(bits));
}

export async function deriveRoomCode(value: string): Promise<{ matchKey: string; material: CryptoKey }> {
  const code = normalizeRoomCode(value);
  const password = await crypto.subtle.importKey('raw', encoder.encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, salt: encoder.encode(namespace)
  }, password, 256);
  const material = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits']);
  return { matchKey: await labeledBits(material, 'match-key'), material };
}

export function deriveRoomCodeSecret(material: CryptoKey, roomId: string): Promise<string> {
  // A reused code must not reuse encryption keys across different rooms.
  return labeledBits(material, `room-secret:${roomId}`);
}

export async function roomCodeBrowserKey(matchKey: string, storage: Pick<Storage, 'getItem' | 'setItem'>): Promise<string> {
  let seed = storage.getItem(browserSeedKey);
  if (!seed || !/^[A-Za-z0-9_-]{43}$/.test(seed)) {
    seed = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    storage.setItem(browserSeedKey, seed);
    if (storage.getItem(browserSeedKey) !== seed) throw new Error('浏览器未能保存本地身份。');
  }
  const key = await crypto.subtle.importKey('raw', base64UrlToBytes(seed) as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`${namespace}:browser:${matchKey}`));
  return bytesToBase64Url(new Uint8Array(signature));
}
