import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveRoomKey, generateRoomSecret, decryptText, encryptText, sha256Base64Url, bytesToBase64Url, base64UrlToBytes } from "@elm-chat/crypto";
import type { PeerVideoPacket } from "@elm-chat/shared";

const storage = vi.hoisted(() => ({
  items: new Map<string, { video: {id:string;name:string;size:number;sha256:string;savedAt:number}; blob: Blob }>(),
  reservations: new Set<string>(),
  generation: 0,
}));
vi.mock("../apps/web/src/video-storage", async (importOriginal) => {
  const { MAX_SAVED_VIDEOS } = await importOriginal<typeof import("../apps/web/src/video-storage")>();
  const itemKey = (scope: {roomId:string;sessionId:string}, id:string) => scope.roomId + "/" + scope.sessionId + "/" + id;
  class VideoReservationConflict extends Error {}
  return {
    MAX_SAVED_VIDEOS,
    VideoReservationConflict,
    readVideoStorageGeneration: vi.fn(async () => storage.generation),
    reserveVideo: vi.fn(async (scope, id, attempt, expectedGeneration) => {
      if (expectedGeneration !== undefined && expectedGeneration !== storage.generation) throw new Error("本地视频已被清理，请重新分享");
      const prefix = itemKey(scope,id) + "/";
      if ([...storage.reservations].some(key=>key.startsWith(prefix) && key !== prefix + attempt)) throw new VideoReservationConflict("此视频正在另一个页面接收");
      storage.reservations.add(prefix + attempt);
    }),
    releaseVideo: vi.fn(async (scope, id, attempt) => { storage.reservations.delete(itemKey(scope,id) + "/" + attempt); }),
    saveVideo: vi.fn(async (scope, video, blob, attempt) => {
      const key = itemKey(scope, video.id);
      if (!storage.reservations.delete(key + "/" + attempt)) throw new Error("视频保存已取消");
      storage.items.set(key, { video: {...video,savedAt:Date.now()}, blob });
    }),
    listVideos: vi.fn(async scope => [...storage.items.entries()].filter(([key]) => key.startsWith(scope.roomId + "/" + scope.sessionId + "/")).map(([,v])=>v.video)),
    readVideo: vi.fn(async (scope,id) => storage.items.get(itemKey(scope,id))?.blob),
  };
});
import { MAX_SAVED_VIDEOS, readVideoStorageGeneration, reserveVideo } from "../apps/web/src/video-storage";
import { compressVideo } from "../apps/web/src/video-compression";
vi.mock("../apps/web/src/video-compression", () => ({ compressVideo: vi.fn(async (file: File) => ({ file, compressed: false })) }));
import { VideoTransfer, VIDEO_CHUNK_BYTES } from "../apps/web/src/video-transfer";

function movie(size = VIDEO_CHUNK_BYTES * 3 + 5, name = "secret-film.mp4") {
  const data = new Uint8Array(size);
  data.set([0,0,0,24,102,116,121,112,105,115,111,109]);
  return new File([data], name, {type:"video/mp4"});
}
async function waitFor(predicate:()=>boolean) {
  await vi.waitFor(() => expect(predicate()).toBe(true), {timeout:3000, interval:5});
}
const active: VideoTransfer[] = [];
async function pair() {
  const key = await deriveRoomKey(generateRoomSecret());
  const packets: PeerVideoPacket[] = [];
  let transform: ((packet:PeerVideoPacket)=>Promise<PeerVideoPacket>) | undefined;
  const aContext = {peerId:"b",key,keyEpoch:1};
  const bContext = {peerId:"a",key,keyEpoch:1};
  let a!:VideoTransfer, b!:VideoTransfer;
  a = new VideoTransfer({scope:{roomId:"room",sessionId:"a"},context:()=>aContext,
    send:async(packet,peer,current)=> { if(!current()) return false; packets.push(packet); b.receive(transform ? await transform(packet) : packet,"a"); return true; },onState:()=>{}});
  b = new VideoTransfer({scope:{roomId:"room",sessionId:"b"},context:()=>bContext,
    send:async(packet,peer,current)=> { if(!current()) return false; packets.push(packet); a.receive(packet,"b"); return true; },onState:()=>{}});
  active.push(a,b);
  return {a,b,key,packets,aContext,bContext,setTransform:(value:typeof transform)=>{transform=value;}};
}
beforeEach(() => { vi.clearAllMocks(); storage.items.clear(); storage.reservations.clear(); storage.generation = 0; });
afterEach(() => { active.splice(0).forEach(controller=>controller.reset()); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("encrypted video batches", () => {
  it("supports up to twelve videos in a single batch", async () => {
    const { a, b } = await pair();
    const files = Array.from({length:13}, (_, i) => movie(100, `clip-${i}.mp4`));
    await expect(a.shareBatch(files)).rejects.toThrow("2–12");
    await a.shareBatch(files.slice(0,12));
    await waitFor(() => b.state.phase === "incoming");
    expect(b.state.batch?.total).toBe(12);
    await b.accept();
    await waitFor(() => a.state.phase === "complete" && b.state.phase === "complete");
    expect(storage.items.size).toBe(24);
    expect(storage.reservations.size).toBe(0);
  });

  it("requests consent once and sends every video sequentially", async () => {
    const { a, b, packets, key } = await pair();
    await a.shareBatch([movie(100, "first.mp4"), movie(120, "second.mp4")]);
    await waitFor(() => b.state.phase === "incoming");
    expect(b.state.batch).toEqual({ total: 2, index: 1, names: ["first.mp4", "second.mp4"] });
    expect(storage.items.size).toBe(0);
    await b.accept();
    await waitFor(() => a.state.phase === "complete" && b.state.phase === "complete");
    expect(storage.items.size).toBe(4);
    expect(storage.reservations.size).toBe(0);
    expect(a.state.batch).toBeUndefined();
    expect(b.state.batch).toBeUndefined();
    const bodies = await Promise.all(packets.map(async packet => JSON.parse(await decryptText(key, packet.ciphertext, packet.nonce))));
    expect(bodies.filter(body => body.kind === "batch_accept")).toHaveLength(1);
    expect(bodies.filter(body => body.kind === "offer")).toHaveLength(2);
    expect(JSON.stringify(packets)).not.toContain("first.mp4");
  });

  it("rejects an entire batch without sending video bytes", async () => {
    const { a, b } = await pair();
    await a.shareBatch([movie(100), movie(120)]);
    await waitFor(() => b.state.phase === "incoming");
    b.cancel();
    await waitFor(() => a.state.phase === "error");
    expect(vi.mocked(compressVideo)).not.toHaveBeenCalled();
    expect(storage.items.size).toBe(0);
    expect(storage.reservations.size).toBe(0);
  });

  it("snapshots every picker file before consent and never rereads an expired source", async () => {
    const { a, b } = await pair();
    const files = [movie(100, "one.mp4"), movie(120, "two.mp4")];
    let pickerAvailable = true;
    const reads = files.map(file => {
      const read = file.arrayBuffer.bind(file);
      return vi.spyOn(file, "arrayBuffer").mockImplementation(() => {
        if (!pickerAvailable) return Promise.reject(new DOMException("Picker permission expired", "NotReadableError"));
        return read();
      });
    });
    await a.shareBatch(files, { compress: true });
    await waitFor(() => b.state.phase === "incoming");
    pickerAvailable = false;
    await b.accept();
    await waitFor(() => a.state.phase === "complete" && b.state.phase === "complete");
    expect(reads.map(read => read.mock.calls.length)).toEqual([1, 1]);
    expect(storage.items.size).toBe(4);
    expect(storage.reservations.size).toBe(0);
  });

  it("cancels pending picker snapshots without reading later files or offering a batch", async () => {
    const { a, b, packets } = await pair();
    const first = movie(100), second = movie(120);
    const bytes = await first.arrayBuffer();
    let finish!: (value: ArrayBuffer) => void;
    const read = vi.spyOn(first, "arrayBuffer").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const laterRead = vi.spyOn(second, "arrayBuffer");
    const sharing = a.shareBatch([first, second], { compress: true });
    await waitFor(() => read.mock.calls.length === 1);
    a.cancel();
    finish(bytes);
    await sharing;
    expect(laterRead).not.toHaveBeenCalled();
    expect(vi.mocked(compressVideo)).not.toHaveBeenCalled();
    expect(b.state.phase).toBe("idle");
    expect(packets.length).toBeLessThanOrEqual(1); // Cancellation is allowed; an offer is not.
    expect(storage.items.size).toBe(0);
    expect(storage.reservations.size).toBe(0);
  });

  it("fails an unreadable selection before asking the receiver and releases all slots", async () => {
    const { a, b } = await pair();
    const unreadable = movie(120, "expired.mp4");
    vi.spyOn(unreadable, "arrayBuffer").mockRejectedValue(new DOMException("Cannot read provider", "NotReadableError"));
    await a.shareBatch([movie(100), unreadable], { compress: true });
    expect(a.state.phase).toBe("error");
    expect(a.state.error).toContain("无法读取所选视频");
    expect(a.state.batch).toBeUndefined();
    expect(b.state.phase).toBe("idle");
    expect(vi.mocked(compressVideo)).not.toHaveBeenCalled();
    expect(storage.items.size).toBe(0);
    expect(storage.reservations.size).toBe(0);
  });

  it("starts encoding after consent and delivers the first video before encoding the second", async () => {
    const { a, b } = await pair();
    let receivedBeforeSecond: string[] = [];
    vi.mocked(compressVideo).mockImplementationOnce(async file => ({ file, compressed: false }))
      .mockImplementationOnce(async file => {
        receivedBeforeSecond = [...storage.items.entries()]
          .filter(([key]) => key.startsWith("room/b/"))
          .map(([, item]) => item.video.name);
        return { file, compressed: false };
      });
    await a.shareBatch([movie(100, "one.mp4"), movie(120, "two.mp4")], { compress: true });
    await waitFor(() => b.state.phase === "incoming");
    expect(vi.mocked(compressVideo)).not.toHaveBeenCalled();
    expect(b.state.batch?.total).toBe(2);
    await b.accept();
    await waitFor(() => a.state.phase === "complete" && b.state.phase === "complete");
    expect(vi.mocked(compressVideo).mock.calls.map(([file]) => file.name)).toEqual(["one.mp4", "two.mp4"]);
    expect(receivedBeforeSecond).toEqual(["one.mp4"]);
  });

  it.each(["sender", "receiver"])("aborts compression if the %s cancels, without starting later files", async side => {
    const { a, b } = await pair();
    let finish!: () => void;
    let signal: AbortSignal | undefined;
    vi.mocked(compressVideo).mockImplementationOnce((file, options) => {
      signal = options?.signal;
      return new Promise(resolve => { finish = () => resolve({ file, compressed: false }); });
    });
    await a.shareBatch([movie(100), movie(120)], { compress: true });
    await waitFor(() => b.state.phase === "incoming");
    await b.accept();
    await waitFor(() => Boolean(signal));
    (side === "sender" ? a : b).cancel();
    await waitFor(() => signal?.aborted === true);
    finish();
    await waitFor(() => a.state.phase === "error" && b.state.phase === "error");
    expect(vi.mocked(compressVideo)).toHaveBeenCalledOnce();
    expect(a.state.phase).toBe("error");
    expect(a.state.batch).toBeUndefined();
    expect(storage.items.size).toBe(0);
    expect(storage.reservations.size).toBe(0);
  });

  it("ignores a stale manifest after a cancelled batch", async () => {
    const { a, b, packets } = await pair();
    await a.shareBatch([movie(100), movie(120)]);
    await waitFor(() => b.state.phase === "incoming");
    const manifest = packets[0];
    b.cancel();
    await waitFor(() => a.state.phase === "error");
    b.receive(manifest, "a");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(b.state.phase).toBe("error");
    expect(b.state.batch).toBeUndefined();
  });

  it("enforces the sender room capacity before reading files", async () => {
    const { a } = await pair();
    for (let i = 0; i < MAX_SAVED_VIDEOS - 1; i++) storage.items.set(`room/a/${i}`, { video: { id: String(i), name: "old.mp4", size: 12, sha256: "x", savedAt: 1 }, blob: movie(12) });
    const file = movie(100);
    const read = vi.spyOn(file, "arrayBuffer");
    await a.shareBatch([file, movie(120)]);
    expect(a.state.phase).toBe("error");
    expect(a.state.error).toContain(String(MAX_SAVED_VIDEOS));
    expect(read).not.toHaveBeenCalled();
  });

  it("releases all reserved receiver slots when reservation of a later item fails", async () => {
    const { a, b } = await pair();
    await a.shareBatch([movie(100), movie(120)]);
    await waitFor(() => b.state.phase === "incoming");
    const reserve = vi.mocked(reserveVideo);
    const original = reserve.getMockImplementation()!;
    let receiving = 0;
    reserve.mockImplementation(async (...args) => {
      if (args[0].sessionId === "b" && ++receiving === 2) throw new Error("容量不足");
      return original(...args);
    });
    await b.accept();
    await waitFor(() => a.state.phase === "error");
    expect(storage.reservations.size).toBe(0);
    expect(vi.mocked(compressVideo)).not.toHaveBeenCalled();
    expect(storage.items.size).toBe(0);
  });
});
