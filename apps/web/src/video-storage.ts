import { MAX_FILE_BYTES } from '@elm-chat/shared';

/** Video bytes are local-only, separate from chat history and encrypted exports. */
export type VideoScope = { roomId: string; sessionId: string };
export type SavedVideo = { id: string; name: string; size: number; savedAt: number; sha256: string };
type StoredVideo = SavedVideo & VideoScope;
type Reservation = VideoScope & { id: string; attemptId: string; expiresAt: number };
type Totals = { count: number; bytes: number };
const DATABASE = 'elm-chat-videos';
const DATA_STORES = ['videos', 'blobs', 'reservations'];
const STORES = [...DATA_STORES, 'state'];
export const MAX_SAVED_VIDEOS = 12;
export const VIDEO_RESERVATION_MS = 30 * 60 * 1000;
export type VideoStorageChange = 'changed' | 'clear-all';
export class VideoReservationConflict extends Error {
  constructor() {
    super('此视频正在另一个页面接收，请稍后重试。');
    this.name = 'VideoReservationConflict';
  }
}
const listeners = new Set<(change: VideoStorageChange, generation?: number) => void>();
const CHANNEL = 'elm-chat-video-storage';
let channel: BroadcastChannel | undefined;

function emit(change: VideoStorageChange, generation?: number) {
  for (const listener of listeners) listener(change, generation);
}
const reconcile = () => emit('changed');
function notify(change: VideoStorageChange, generation?: number) {
  emit(change, generation);
  if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
    const sender = new BroadcastChannel(CHANNEL);
    sender.postMessage(change === 'clear-all' ? { change, generation } : 'changed');
    sender.close();
  }
}

/** Includes foreground reconciliation in case a suspended tab missed a broadcast. */
export function subscribeToVideoStorage(listener: (change: VideoStorageChange, generation?: number) => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== 'undefined') {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = event => {
        if (event.data === 'changed') emit('changed');
        else if (event.data?.change === 'clear-all' && Number.isSafeInteger(event.data.generation)) emit('clear-all', event.data.generation);
      };
    }
    window.addEventListener('focus', reconcile);
    document.addEventListener('visibilitychange', reconcile);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== 'undefined') {
      channel?.close();
      channel = undefined;
      window.removeEventListener('focus', reconcile);
      document.removeEventListener('visibilitychange', reconcile);
    }
  };
}

function storageError(error: unknown): Error {
  if (error instanceof Error && error.name === 'QuotaExceededError') {
    return new Error('浏览器存储空间不足，请在首页清理本地视频后重试。');
  }
  return error instanceof Error ? error : new Error('无法使用本地视频存储，请允许浏览器保存网站数据。');
}
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('无法使用本地视频存储，请允许浏览器保存网站数据。'));
      return;
    }
    const request = indexedDB.open(DATABASE, 2);
    let blocked = false;
    request.onupgradeneeded = () => {
      for (const name of DATA_STORES) {
        if (request.result.objectStoreNames.contains(name)) continue;
        const store = request.result.createObjectStore(name, { keyPath: ['roomId', 'sessionId', 'id'] });
        if (name !== 'blobs') {
          store.createIndex('room', 'roomId');
          store.createIndex('scope', ['roomId', 'sessionId']);
        }
      }
      if (!request.result.objectStoreNames.contains('state')) request.result.createObjectStore('state', { keyPath: 'id' });
    };
    request.onerror = () => reject(storageError(request.error));
    request.onblocked = () => {
      blocked = true;
      reject(new Error('本地视频存储正在更新，请关闭其他旧版页面后重试。'));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

type Context = {
  store: (name: string) => IDBObjectStore;
  fail: (error: Error) => void;
  read: <T>(request: IDBRequest<T>, done: (value: T) => void) => void;
};
async function transact<T>(mode: IDBTransactionMode, operation: (context: Context) => () => T, change: VideoStorageChange = 'changed', generation?: () => number | undefined): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    let failure: unknown;
    let result: () => T;
    try {
      const transaction = db.transaction(STORES, mode);
      const fail = (error: Error) => { failure = error; transaction.abort(); };
      transaction.onabort = () => { db.close(); reject(storageError(failure ?? transaction.error)); };
      transaction.oncomplete = () => {
        db.close();
        resolve(result());
        if (mode === 'readwrite') notify(change, generation?.());
      };
      result = operation({
        store: name => transaction.objectStore(name), fail,
        read: (request, done) => {
          request.onsuccess = () => {
            try { done(request.result); } catch (error) { fail(storageError(error)); }
          };
        }
      });
    } catch (error) { db.close(); reject(storageError(error)); }
  });
}
function key(scope: VideoScope, id: string): string[] { return [scope.roomId, scope.sessionId, id]; }
function metadata({ roomId: _room, sessionId: _session, ...video }: StoredVideo): SavedVideo { return video; }
function totals(videos: StoredVideo[], before?: number): Totals {
  return videos.reduce((sum, video) => {
    if (before === undefined || video.savedAt < before) { sum.count++; sum.bytes += video.size; }
    return sum;
  }, { count: 0, bytes: 0 });
}

export function listVideos(scope: VideoScope): Promise<SavedVideo[]> {
  return transact('readonly', ({ store, read }) => {
    let videos: SavedVideo[] = [];
    read(store('videos').index('scope').getAll([scope.roomId, scope.sessionId]), (rows: StoredVideo[]) => {
      videos = rows.map(metadata).sort((a, b) => a.savedAt - b.savedAt || a.id.localeCompare(b.id));
    });
    return () => videos;
  });
}
export function readVideo(scope: VideoScope, id: string): Promise<Blob | undefined> {
  return transact('readonly', ({ store, read }) => {
    let blob: Blob | undefined;
    read(store('blobs').get(key(scope, id)), row => { blob = row?.blob; });
    return () => blob;
  });
}

/** Same-scope existing IDs reserve no extra slot, but still need a fresh live reservation to save. */
export function reserveVideo(scope: VideoScope, id: string, attemptId: string, expectedGeneration?: number): Promise<void> {
  return transact('readwrite', ({ store, read, fail }) => {
    const reserve = () => {
      read(store('videos').index('room').getAll(scope.roomId), (videos: StoredVideo[]) => {
        read(store('reservations').index('room').getAll(scope.roomId), (reservations: Reservation[]) => {
          const now = Date.now();
          const occupied = new Set(videos.map(video => JSON.stringify(key(video, video.id))));
          for (const reservation of reservations) {
            if (reservation.expiresAt <= now) {
              store('reservations').delete(key(reservation, reservation.id));
              continue;
            }
            const entryKey = JSON.stringify(key(reservation, reservation.id));
            occupied.add(entryKey);
            if (entryKey === JSON.stringify(key(scope, id)) && reservation.attemptId !== attemptId) {
              fail(new VideoReservationConflict());
              return;
            }
          }
          if (!occupied.has(JSON.stringify(key(scope, id))) && occupied.size >= MAX_SAVED_VIDEOS) {
            fail(new Error(`本房间已保存或正在接收 ${MAX_SAVED_VIDEOS} 个视频，请先移除一个本机视频。`));
            return;
          }
          store('reservations').put({ ...scope, id, attemptId, expiresAt: now + VIDEO_RESERVATION_MS });
        });
      });
    };
    if (expectedGeneration === undefined) reserve();
    else read(store('state').get('generation'), (row: { value: number } | undefined) => {
      if ((row?.value ?? 0) !== expectedGeneration) { fail(new Error('本地视频已被清理，请重新发起分享。')); return; }
      reserve();
    });
    return () => undefined;
  });
}
export function releaseVideo(scope: VideoScope, id: string, attemptId: string): Promise<void> {
  return transact('readwrite', ({ store, read }) => {
    read(store('reservations').get(key(scope, id)), (reservation: Reservation | undefined) => {
      if (reservation?.attemptId === attemptId) store('reservations').delete(key(scope, id));
    });
    return () => undefined;
  });
}
export function saveVideo(scope: VideoScope, video: Omit<SavedVideo, 'savedAt'>, blob: Blob, attemptId: string): Promise<void> {
  if (blob.size !== video.size || video.size <= 0 || video.size > MAX_FILE_BYTES) {
    return Promise.reject(new Error('视频大小无效，单个视频不能超过 25 MiB。'));
  }
  return transact('readwrite', ({ store, read, fail }) => {
    read(store('reservations').get(key(scope, video.id)), (reservation: Reservation | undefined) => {
      if (!reservation || reservation.attemptId !== attemptId || reservation.expiresAt <= Date.now()) {
        fail(new Error('本次视频保存已失效，请重新分享。'));
        return;
      }
      read(store('videos').get(key(scope, video.id)), (existing: StoredVideo | undefined) => {
        if (existing && (existing.sha256 !== video.sha256 || existing.size !== video.size)) {
          fail(new Error('视频标识与已保存内容冲突。'));
          return;
        }
        if (!existing) {
          store('videos').put({ ...scope, id: video.id, name: video.name, size: video.size, sha256: video.sha256, savedAt: Date.now() });
          store('blobs').put({ ...scope, id: video.id, blob });
        }
        store('reservations').delete(key(scope, video.id));
      });
    });
    return () => undefined;
  });
}
export function removeVideo(scope: VideoScope, id: string): Promise<void> {
  return transact('readwrite', ({ store }) => {
    for (const name of DATA_STORES) store(name).delete(key(scope, id));
    return () => undefined;
  });
}

/** Delete only the scoped copies previewed by the recipient before accepting sync. */
export function removeSyncedVideos(scope: VideoScope, copies: readonly Pick<SavedVideo, 'id' | 'sha256' | 'savedAt'>[], current: () => boolean): Promise<number> {
  if (copies.length === 0) return Promise.resolve(0);
  return transact('readwrite', ({ store, read, fail }) => {
    let removed = 0;
    for (const copy of copies) {
      const copyKey = key(scope, copy.id);
      read(store('videos').get(copyKey), (row: StoredVideo | undefined) => {
        if (!current()) { fail(new Error('同步请求已失效')); return; }
        if (row?.sha256 !== copy.sha256 || row.savedAt !== copy.savedAt) return;
        // An independently reserved receive can still write a fresh copy.
        store('videos').delete(copyKey);
        store('blobs').delete(copyKey);
        removed++;
      });
    }
    return () => removed;
  });
}
export function summarizeVideos(before?: number): Promise<Totals> {
  return transact('readonly', ({ store, read }) => {
    let summary: Totals = { count: 0, bytes: 0 };
    read(store('videos').getAll(), (videos: StoredVideo[]) => { summary = totals(videos, before); });
    return () => summary;
  });
}
export function clearVideos(before?: number): Promise<Totals> {
  let generation: number | undefined;
  return transact('readwrite', ({ store, read }) => {
    let summary: Totals = { count: 0, bytes: 0 };
    read(store('videos').getAll(), (videos: StoredVideo[]) => {
      summary = totals(videos, before);
      for (const video of videos) {
        if (before !== undefined && video.savedAt >= before) continue;
        for (const name of DATA_STORES) store(name).delete(key(video, video.id));
      }
      // Every pending attempt is invalidated, including those with no bytes committed yet.
      if (before === undefined) {
        store('reservations').clear();
        read(store('state').get('generation'), (row: { value: number } | undefined) => {
          generation = (row?.value ?? 0) + 1;
          store('state').put({ id: 'generation', value: generation });
        });
      }
    });
    return () => summary;
  }, before === undefined ? 'clear-all' : 'changed', () => generation);
}

/** Captured before asynchronous preparation, then asserted atomically by reserveVideo. */
export function readVideoStorageGeneration(): Promise<number> {
  return transact('readonly', ({ store, read }) => {
    let generation = 0;
    read(store('state').get('generation'), (row: { value: number } | undefined) => { generation = row?.value ?? 0; });
    return () => generation;
  });
}
