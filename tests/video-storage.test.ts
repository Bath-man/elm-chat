import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearVideos, listVideos, reserveVideo, saveVideo, summarizeVideos, subscribeToVideoStorage, readVideoStorageGeneration, VideoReservationConflict } from '../apps/web/src/video-storage';

afterEach(() => vi.unstubAllGlobals());
const scope = { roomId: 'room', sessionId: 'session' };
const video = { id: 'one', name: 'clip.mp4', size: 3, sha256: 'hash' };

function database() {
  const opening: any = {};
  const requests: { store: string; operation: string; key: unknown; request: any }[] = [];
  const stores = new Map<string, any>();
  for (const name of ['videos', 'blobs', 'reservations', 'state']) {
    const request = (operation: string, key?: unknown) => { const result = {}; requests.push({ store: name, operation, key, request: result }); return result; };
    stores.set(name, {
      get: vi.fn((key) => request('get', key)),
      getAll: vi.fn(() => request('getAll')),
      index: vi.fn((index) => ({ getAll: (key: unknown) => request(index, key) })),
      put: vi.fn(), delete: vi.fn(), clear: vi.fn(),
    });
  }
  const transaction: any = { objectStore: (name: string) => stores.get(name), abort: vi.fn() };
  const db = { transaction: vi.fn(() => transaction), close: vi.fn() };
  vi.stubGlobal('indexedDB', { open: () => opening });
  return { stores, transaction, db, requests,
    async open() { opening.result = db; opening.onsuccess(); await Promise.resolve(); },
    answer(index: number, result: unknown) { const request = requests[index].request; request.result = result; request.onsuccess(); },
  };
}

describe('local room video storage', () => {
  it('fails explicitly when IndexedDB is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(listVideos(scope)).rejects.toThrow('本地视频');
  });

  it('lists metadata for only the requested room and identity, after commit', async () => {
    const storage = database();
    let complete = false;
    const promise = listVideos(scope).then(result => { complete = true; return result; });
    await storage.open();
    expect(storage.requests[0]).toMatchObject({ store: 'videos', operation: 'scope', key: ['room', 'session'] });
    storage.answer(0, [{ ...video, ...scope, savedAt: 100 }]);
    expect(complete).toBe(false);
    storage.transaction.oncomplete();
    expect(await promise).toEqual([{ ...video, savedAt: 100 }]);
  });

  it('allows the twelfth room slot even across browser identities', async () => {
    const storage = database();
    const promise = reserveVideo(scope, 'new', 'attempt');
    void promise.catch(() => {});
    await storage.open();
    storage.answer(0, Array.from({ length: 11 }, (_, i) => ({ ...scope, id: String(i), sessionId: 'other' })));
    storage.answer(1, []);
    expect(storage.stores.get('reservations').put).toHaveBeenCalledOnce();
    storage.transaction.oncomplete();
    await promise;
  });

  it('counts saved videos and live reservations across room identities before reserving', async () => {
    const storage = database();
    const promise = reserveVideo(scope, 'new', 'attempt');
    const rejected = expect(promise).rejects.toThrow('12');
    await storage.open();
    storage.answer(0, Array.from({ length: 11 }, (_, i) => ({ ...scope, id: String(i), sessionId: 'other' })));
    storage.answer(1, [{ ...scope, id: 'pending', attemptId: 'old', expiresAt: Date.now() + 60_000 }]);
    expect(storage.transaction.abort).toHaveBeenCalledOnce();
    storage.transaction.onabort();
    await rejected;
    expect(storage.stores.get('reservations').put).not.toHaveBeenCalled();
  });

  it('reclaims expired reservations but counts duplicate saved slots once', async () => {
    const storage = database();
    const promise = reserveVideo(scope, 'one', 'attempt');
    await storage.open();
    storage.answer(0, Array.from({ length: 12 }, (_, i) => ({ ...scope, id: i === 0 ? 'one' : String(i) })));
    storage.answer(1, [{ ...scope, id: 'expired', attemptId: 'old', expiresAt: 1 }]);
    expect(storage.stores.get('reservations').delete).toHaveBeenCalledWith(['room', 'session', 'expired']);
    expect(storage.stores.get('reservations').put).toHaveBeenCalledWith(expect.objectContaining({ ...scope, id: 'one', attemptId: 'attempt' }));
    storage.transaction.oncomplete();
    await promise;
  });

  it('does not resurrect an upload whose reservation was cleared', async () => {
    const storage = database();
    const promise = saveVideo(scope, video, new Blob(['abc']), 'attempt');
    const rejected = expect(promise).rejects.toThrow('失效');
    await storage.open();
    storage.answer(0, undefined);
    storage.transaction.onabort();
    await rejected;
    expect(storage.stores.get('blobs').put).not.toHaveBeenCalled();
  });

  it('saves bytes and metadata atomically and resolves only after commit', async () => {
    const storage = database();
    const blob = new Blob(['abc']);
    let complete = false;
    const promise = saveVideo(scope, video, blob, 'attempt').then(() => { complete = true; });
    await storage.open();
    storage.answer(0, { ...scope, id: 'one', attemptId: 'attempt', expiresAt: Date.now() + 60_000 });
    storage.answer(1, undefined);
    expect(storage.stores.get('blobs').put).toHaveBeenCalledWith({ ...scope, id: 'one', blob });
    expect(storage.stores.get('videos').put).toHaveBeenCalledWith(expect.objectContaining({ ...scope, ...video }));
    expect(complete).toBe(false);
    storage.transaction.oncomplete();
    await promise;
  });


  it('repeated saving preserves the existing Blob and original saved date', async () => {
    const storage = database();
    const promise = saveVideo(scope, video, new Blob(['abc']), 'attempt');
    await storage.open();
    storage.answer(0, { ...scope, id: 'one', attemptId: 'attempt', expiresAt: Date.now() + 60_000 });
    storage.answer(1, { ...scope, ...video, savedAt: 1 });
    expect(storage.stores.get('videos').put).not.toHaveBeenCalled();
    expect(storage.stores.get('blobs').put).not.toHaveBeenCalled();
    expect(storage.stores.get('reservations').delete).toHaveBeenCalledWith(['room', 'session', 'one']);
    storage.transaction.oncomplete();
    await promise;
  });

  it('reports storage quota failures instead of claiming bytes were saved', async () => {
    const storage = database();
    const promise = saveVideo(scope, video, new Blob(['abc']), 'attempt');
    const rejected = expect(promise).rejects.toThrow('空间不足');
    await storage.open();
    storage.answer(0, { ...scope, id: 'one', attemptId: 'attempt', expiresAt: Date.now() + 60_000 });
    storage.answer(1, undefined);
    storage.transaction.error = new DOMException('full', 'QuotaExceededError');
    storage.transaction.onabort();
    await rejected;
  });

  it('clears only old videos by saved date and preserves reservations for date-based cleaning', async () => {
    const storage = database();
    const promise = clearVideos(100);
    await storage.open();
    storage.answer(0, [{ ...scope, ...video, savedAt: 99 }, { ...scope, ...video, id: 'keep', savedAt: 100 }]);
    expect(storage.stores.get('videos').delete).toHaveBeenCalledWith(['room', 'session', 'one']);
    expect(storage.stores.get('videos').delete).toHaveBeenCalledTimes(1);
    expect(storage.stores.get('reservations').clear).not.toHaveBeenCalled();
    storage.transaction.oncomplete();
    expect(await promise).toEqual({ count: 1, bytes: 3 });
  });

  it('full clearing invalidates in-flight reservations and reports only saved bytes', async () => {
    const storage = database();
    const promise = clearVideos();
    await storage.open();
    storage.answer(0, [{ ...scope, ...video, savedAt: 10 }]);
    storage.answer(1, { id: 'generation', value: 4 });
    expect(storage.stores.get('reservations').clear).toHaveBeenCalledOnce();
    expect(storage.stores.get('state').put).toHaveBeenCalledWith({ id: 'generation', value: 5 });
    storage.transaction.oncomplete();
    expect(await promise).toEqual({ count: 1, bytes: 3 });
  });


  it('notifies same-tab listeners of clear-all only after the transaction commits', async () => {
    const storage = database();
    const listener = vi.fn();
    const unsubscribe = subscribeToVideoStorage(listener);
    try {
      const promise = clearVideos();
      await storage.open();
      storage.answer(0, []);
      storage.answer(1, { id: 'generation', value: 2 });
      expect(listener).not.toHaveBeenCalled();
      storage.transaction.oncomplete();
      await promise;
      expect(listener).toHaveBeenCalledWith('clear-all', 3);
    } finally { unsubscribe(); }
  });

  it('ordinary cleanup emits changed, never clear-all', async () => {
    const storage = database();
    const listener = vi.fn();
    const unsubscribe = subscribeToVideoStorage(listener);
    try {
      const promise = clearVideos(100);
      await storage.open();
      storage.answer(0, []);
      storage.transaction.oncomplete();
      await promise;
      expect(listener).toHaveBeenCalledWith('changed', undefined);
    } finally { unsubscribe(); }
  });

  it('stores video metadata only under the caller-owned scope', async () => {
    const storage = database();
    const promise = saveVideo(scope, { ...video, roomId: 'injected', sessionId: 'injected' } as typeof video, new Blob(['abc']), 'attempt');
    await storage.open();
    storage.answer(0, { ...scope, id: 'one', attemptId: 'attempt', expiresAt: Date.now() + 60_000 });
    storage.answer(1, undefined);
    expect(storage.stores.get('videos').put).toHaveBeenCalledWith(expect.objectContaining(scope));
    storage.transaction.oncomplete();
    await promise;
  });


  it('reads a durable cleanup generation, defaulting to zero for a new database', async () => {
    const storage = database();
    const promise = readVideoStorageGeneration();
    await storage.open();
    storage.answer(0, undefined);
    storage.transaction.oncomplete();
    expect(await promise).toBe(0);
  });

  it('rejects a pre-clear attempt before any reservation is made', async () => {
    const storage = database();
    const promise = reserveVideo(scope, 'one', 'owner', 3);
    const rejected = expect(promise).rejects.toThrow('清理');
    await storage.open();
    storage.answer(0, { id: 'generation', value: 4 });
    storage.transaction.onabort();
    await rejected;
    expect(storage.stores.get('reservations').put).not.toHaveBeenCalled();
  });

  it('accepts reservations only against the same durable cleanup generation', async () => {
    const storage = database();
    const promise = reserveVideo(scope, 'one', 'owner', 4);
    await storage.open();
    storage.answer(0, { id: 'generation', value: 4 });
    storage.answer(1, []);
    storage.answer(2, []);
    expect(storage.stores.get('reservations').put).toHaveBeenCalledWith(expect.objectContaining({ id: 'one', attemptId: 'owner' }));
    storage.transaction.oncomplete();
    await promise;
  });

  it('exposes a distinct conflict when a different tab owns the reservation', async () => {
    const storage = database();
    const promise = reserveVideo(scope, 'one', 'different-owner');
    const rejected = expect(promise).rejects.toBeInstanceOf(VideoReservationConflict);
    await storage.open();
    storage.answer(0, []);
    storage.answer(1, [{ ...scope, id: 'one', attemptId: 'first-owner', expiresAt: Date.now() + 60_000 }]);
    storage.transaction.onabort();
    await rejected;
  });

  it('reports old saved videos without reading blobs', async () => {
    const storage = database();
    const promise = summarizeVideos(100);
    await storage.open();
    storage.answer(0, [{ ...scope, ...video, savedAt: 99 }, { ...scope, ...video, id: 'new', savedAt: 101 }]);
    storage.transaction.oncomplete();
    expect(await promise).toEqual({ count: 1, bytes: 3 });
    expect(storage.stores.get('blobs').get).not.toHaveBeenCalled();
  });
});
