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
import { readVideoStorageGeneration, reserveVideo } from "../apps/web/src/video-storage";
import { VideoTransfer, VIDEO_CHUNK_BYTES, VIDEO_EVENT_MAX_AGE_MS, VIDEO_MAX_BYTES } from "../apps/web/src/video-transfer";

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
  let afterSendFromB: (()=>Promise<void>) | undefined;
  const aContext = {peerId:"b",key,keyEpoch:1};
  const bContext = {peerId:"a",key,keyEpoch:1};
  let a!:VideoTransfer, b!:VideoTransfer;
  a = new VideoTransfer({scope:{roomId:"room",sessionId:"a"},context:()=>aContext,
    send:async(packet,peer,current)=> { if(!current()) return false; packets.push(packet); b.receive(transform ? await transform(packet) : packet,"a"); return true; },onState:()=>{}});
  b = new VideoTransfer({scope:{roomId:"room",sessionId:"b"},context:()=>bContext,
    send:async(packet,peer,current)=> { if(!current()) return false; packets.push(packet); a.receive(packet,"b"); if(afterSendFromB) await afterSendFromB(); return true; },onState:()=>{}});
  active.push(a,b);
  return {a,b,key,packets,aContext,bContext,setTransform:(value:typeof transform)=>{transform=value;},
    setAfterSendFromB:(value:typeof afterSendFromB)=>{afterSendFromB=value;}};
}
beforeEach(() => { vi.clearAllMocks(); storage.items.clear(); storage.reservations.clear(); storage.generation = 0; });
afterEach(() => { active.splice(0).forEach(controller=>controller.reset()); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("encrypted video transfer", () => {
  it("waits for acceptance, hides metadata, transfers bounded acknowledged chunks and saves both copies", async () => {
    const {a,b,key,packets} = await pair();
    await a.share(movie());
    await waitFor(()=>b.state.phase === "incoming");
    expect(storage.items.size).toBe(1);
    expect(JSON.stringify(packets)).not.toContain("secret-film");
    const offer = JSON.parse(await decryptText(key,packets[0].ciphertext,packets[0].nonce));
    expect(offer.kind).toBe("offer");
    expect(offer.video.name).toBe("secret-film.mp4");
    await b.accept();
    await waitFor(()=>a.state.phase === "complete" && b.state.phase === "complete");
    expect(storage.items.size).toBe(2);
    expect(storage.reservations.size).toBe(0);
    for (const packet of packets) expect(JSON.stringify(packet).length).toBeLessThan(256*1024);
    const records = [...storage.items.values()];
    expect(await sha256Base64Url(new Uint8Array(await records[0].blob.arrayBuffer())))
      .toBe(await sha256Base64Url(new Uint8Array(await records[1].blob.arrayBuffer())));
    expect(VIDEO_EVENT_MAX_AGE_MS).toBeLessThanOrEqual(120000);
  });

  it("keeps the sender's saved copy on refusal", async () => {
    const {a,b} = await pair();
    await a.share(movie(100));
    await waitFor(()=>b.state.phase === "incoming");
    b.cancel();
    await waitFor(()=>a.state.phase === "error");
    expect(storage.items.size).toBe(1);
  });

  it("snapshots a picker file once before storage and never retains its transient backing file", async () => {
    const {a,b} = await pair();
    const file = movie();
    const originalBytes = await file.arrayBuffer();
    const read = vi.spyOn(file, "arrayBuffer").mockResolvedValueOnce(originalBytes)
      .mockRejectedValue(new DOMException("The requested file could not be read", "NotReadableError"));
    const slice = vi.spyOn(file, "slice").mockImplementation(() => {
      throw new DOMException("File permission expired", "NotReadableError");
    });
    vi.mocked(readVideoStorageGeneration).mockImplementationOnce(async () => {
      expect(read).toHaveBeenCalledOnce();
      return storage.generation;
    });
    await a.share(file);
    await waitFor(()=>b.state.phase === "incoming");
    const senderCopy = [...storage.items.values()][0].blob;
    expect(senderCopy).not.toBe(file);
    expect(senderCopy).not.toBeInstanceOf(File);
    expect(await senderCopy.arrayBuffer()).toEqual(originalBytes);
    await b.accept();
    await waitFor(()=>a.state.phase === "complete" && b.state.phase === "complete");
    expect(read).toHaveBeenCalledOnce();
    expect(slice).not.toHaveBeenCalled();
    expect(storage.items.size).toBe(2);
    expect(await [...storage.items.values()][1].blob.arrayBuffer()).toEqual(originalBytes);
  });

  it("reports an actionable file access error without saving or sending a broken copy", async () => {
    const {a,b,packets} = await pair();
    const file = movie(100);
    vi.spyOn(file, "arrayBuffer").mockRejectedValue(new DOMException(
      "The requested file could not be read, typically due to permission problems", "NotReadableError"
    ));
    await a.share(file);
    expect(a.state.phase).toBe("error");
    expect(a.state.error).toContain("重新选择");
    expect(a.state.error).toContain("下载到本机");
    expect(a.state.error).not.toContain("The requested file");
    expect(storage.items.size).toBe(0);
    expect(storage.reservations.size).toBe(0);
    expect(packets).toHaveLength(0);
    expect(b.state.phase).toBe("idle");
  });

  it("checks the size limit before reading source file bytes", async () => {
    const {a} = await pair();
    const file = movie(100);
    Object.defineProperty(file, "size", { value: VIDEO_MAX_BYTES + 1 });
    const read = vi.spyOn(file, "arrayBuffer");
    await a.share(file);
    expect(a.state.error).toContain(`${VIDEO_MAX_BYTES / (1024 * 1024)} MiB`);
    expect(read).not.toHaveBeenCalled();
    expect(storage.items.size).toBe(0);
  });

  it("does not save a file snapshot that finishes after cancellation", async () => {
    const {a,b,packets} = await pair();
    const file = movie(100);
    const bytes = await file.arrayBuffer();
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(file, "arrayBuffer").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = a.share(file);
    a.cancel();
    finish(bytes);
    await pending;
    expect(a.state.phase).toBe("error");
    expect(storage.items.size).toBe(0);
    expect(storage.reservations.size).toBe(0);
    expect(packets).toHaveLength(0);
    expect(b.state.phase).toBe("idle");
  });

  it("rejects invalid files and ignores packets from another peer or key epoch", async () => {
    const {a,b,key} = await pair();
    const invalid = new File(["not a video, even if long enough"], "x.mp4", {type:"video/mp4"});
    await a.share(invalid);
    expect(a.state.phase).toBe("error");
    expect(a.state.error).toContain("视频格式无效");
    expect(storage.items.size).toBe(0);
    const encrypted = await encryptText(key, JSON.stringify({kind:"offer",attemptId:crypto.randomUUID(),video:{id:crypto.randomUUID(),name:"x.mp4",size:100,sha256:"a".repeat(43)}}));
    b.receive({type:"video_packet",keyEpoch:1,...encrypted},"stranger");
    b.receive({type:"video_packet",keyEpoch:2,...encrypted},"a");
    await new Promise(resolve=>setTimeout(resolve,30));
    expect(b.state.phase).toBe("idle");
  });

  it("releases receiver reservations on reset without deleting existing saved copies", async () => {
    const {a,b} = await pair();
    await a.share(movie());
    await waitFor(()=>b.state.phase === "incoming");
    // Reset before sender can deliver data; delayed incoming data must not resurrect a task.
    await b.accept();
    b.reset();
    await waitFor(()=>storage.reservations.size === 0);
    expect(b.state.phase).toBe("idle");
    expect(storage.items.size).toBe(1);
  });

  it("requires final hash integrity and does not save a corrupted receiver copy", async () => {
    const {a,b,key,setTransform} = await pair();
    await a.share(movie(100));
    await waitFor(()=>b.state.phase === "incoming");
    setTransform(async packet => {
      const body = JSON.parse(await decryptText(key,packet.ciphertext,packet.nonce));
      if (body.kind !== "chunk") return packet;
      const bytes = base64UrlToBytes(body.data);
      bytes[bytes.length-1] = 42;
      body.data = bytesToBase64Url(bytes);
      const encrypted = await encryptText(key,JSON.stringify(body));
      return {...packet,ciphertext:encrypted.ciphertext,nonce:encrypted.nonce};
    });
    await b.accept();
    await waitFor(()=>b.state.phase === "error");
    expect(b.state.error).toContain("完整性");
    expect(storage.items.size).toBe(1);
    await waitFor(()=>storage.reservations.size === 0);
  });

  it("always fills a four-chunk window without sending past the acknowledgements", async () => {
    const key = await deriveRoomKey(generateRoomSecret());
    const sent: PeerVideoPacket[] = [];
    const context = {peerId:"b",key,keyEpoch:1};
    const a = new VideoTransfer({scope:{roomId:"room",sessionId:"a"},context:()=>context,
      send:async packet=>{sent.push(packet);return true;},onState:()=>{}});
    active.push(a);
    await a.share(movie(VIDEO_CHUNK_BYTES * 5 + 1));
    const decode = async (packet: PeerVideoPacket) => JSON.parse(await decryptText(key,packet.ciphertext,packet.nonce));
    const offer = await decode(sent[0]);
    async function receive(body: object) {
      const encrypted = await encryptText(key,JSON.stringify({attemptId:offer.attemptId,id:offer.video.id,...body}));
      a.receive({type:"video_packet",keyEpoch:1,...encrypted},"b");
    }
    await receive({kind:"accept"});
    await waitFor(()=>sent.length >= 5);
    expect((await Promise.all(sent.slice(1).map(decode))).map(body=>body.index)).toEqual([0,1,2,3]);
    await receive({kind:"ack",next:1});
    await waitFor(()=>sent.length >= 6);
    expect(await decode(sent[5])).toMatchObject({kind:"chunk",index:4});
    expect(a.state.progress).toBeCloseTo(1/5);
    for (let next=2; next<=6; next++) await receive({kind:"ack",next});
    await waitFor(()=>sent.length >= 8);
    expect(await decode(sent[6])).toMatchObject({kind:"chunk",index:5});
    expect(await decode(sent[7])).toMatchObject({kind:"done"});
  });

  it("a clear-all invalidated reservation cannot be recreated by late completion", async () => {
    const {a,b,key,setTransform} = await pair();
    await a.share(movie(100));
    await waitFor(()=>b.state.phase === "incoming");
    setTransform(async packet => {
      const body = JSON.parse(await decryptText(key,packet.ciphertext,packet.nonce));
      if (body.kind === "done") {
        storage.items.clear();
        storage.reservations.clear();
      }
      return packet;
    });
    await b.accept();
    await waitFor(()=>b.state.phase === "error");
    expect(b.state.error).toContain("已取消");
    expect(storage.items.size).toBe(0);
  });

  it("fences preparation that crosses a clear-all before obtaining its reservation", async () => {
    const {a,b} = await pair();
    const file = movie(100);
    const read = file.arrayBuffer.bind(file);
    let resume!:()=>void;
    const gate = new Promise<void>(resolve=>{resume=resolve;});
    vi.spyOn(file,"arrayBuffer").mockImplementation(async()=>{await gate; return read();});
    const pending = a.share(file);
    await waitFor(()=>vi.mocked(readVideoStorageGeneration).mock.calls.length > 0);
    await new Promise(resolve=>setTimeout(resolve,10));
    storage.generation++;
    storage.items.clear(); storage.reservations.clear();
    resume();
    await pending;
    expect(a.state.phase).toBe("error");
    expect(storage.items.size).toBe(0);
    expect(b.state.phase).toBe("idle");
  });

  it("ignores stale cleanup notifications for a new post-cleanup action", async () => {
    const {a,b} = await pair();
    storage.generation = 2;
    let resume!:()=>void;
    const gate = new Promise<void>(resolve=>{resume=resolve;});
    vi.mocked(readVideoStorageGeneration).mockImplementationOnce(async()=>{
      await gate;
      return storage.generation;
    });
    const pending = a.share(movie(100));
    // Broadcasts can arrive even before the new action's generation read resolves.
    a.onStorageCleared(1);
    a.onStorageCleared(2);
    resume();
    await pending;
    await waitFor(()=>b.state.phase === "incoming");
    a.onStorageCleared(1);
    a.onStorageCleared(2);
    expect(a.state.phase).toBe("offered");
    storage.generation = 3;
    a.onStorageCleared(3);
    expect(a.state.phase).toBe("idle");
  });

  it("does not cancel a winning transfer when another local receiver loses its reservation", async () => {
    const {a,b,key,packets} = await pair();
    await a.share(movie());
    await waitFor(()=>b.state.phase === "incoming");
    const loserSent: PeerVideoPacket[] = [];
    const loser = new VideoTransfer({scope:{roomId:"room",sessionId:"b"},context:()=>({peerId:"a",key,keyEpoch:1}),
      send:async packet=>{loserSent.push(packet);return true;},onState:()=>{}});
    active.push(loser);
    loser.receive(packets[0],"a");
    await waitFor(()=>loser.state.phase === "incoming");
    await Promise.all([b.accept(),loser.accept()]);
    await waitFor(()=>a.state.phase === "complete");
    expect(loser.state.phase).toBe("error");
    expect(loserSent).toHaveLength(0);
    expect(storage.items.size).toBe(2);
    const reservationOwners = vi.mocked(reserveVideo).mock.calls.filter(call=>call[0].sessionId === "b").map(call=>call[2]);
    expect(new Set(reservationOwners).size).toBe(2);
  });

  it("times out pending offers without removing the persisted sender copy", async () => {
    const context = {peerId:"b",key:await deriveRoomKey(generateRoomSecret()),keyEpoch:1};
    vi.useFakeTimers();
    const controller = new VideoTransfer({scope:{roomId:"room",sessionId:"a"},context:()=>context,send:async()=>true,onState:()=>{}});
    active.push(controller);
    await controller.share(movie(100));
    await vi.advanceTimersByTimeAsync(60000);
    expect(controller.state.phase).toBe("error");
    expect(controller.state.error).toContain("超时");
    expect(storage.items.size).toBe(1);
  });
});


describe("encrypted video synchronization", () => {
  const playback = () => ({ kind: "playback" as const, video: { id: crypto.randomUUID(), name: "private.mp4", sha256: "a".repeat(43) }, currentTime: 23.5, paused: false });

  it("encrypts playback details and applies only after explicit acceptance", async () => {
    const {a,b,packets} = await pair();
    const request = playback();
    await a.requestSync(request);
    await waitFor(() => b.state.sync?.phase === "incoming");
    expect(JSON.stringify(packets)).not.toContain("private.mp4");
    expect(a.state.sync?.phase).toBe("offered");
    expect(storage.items.size).toBe(0);
    const apply = vi.fn(async (received, current) => {
      expect(received).toEqual(request);
      expect(current()).toBe(true);
    });
    await b.acceptSync(apply);
    await waitFor(() => a.state.sync?.phase === "complete");
    expect(apply).toHaveBeenCalledOnce();
    expect(b.state.sync?.phase).toBe("complete");
    await b.acceptSync(apply);
    expect(apply).toHaveBeenCalledOnce();
  });

  it("supports an explicitly empty list and rejection without applying", async () => {
    const {a,b} = await pair();
    await a.requestSync({ kind: "list", videos: [] });
    await waitFor(() => b.state.sync?.phase === "incoming");
    expect(b.state.sync?.request).toEqual({ kind: "list", videos: [] });
    await b.rejectSync();
    await waitFor(() => a.state.sync?.phase === "error");
    const apply = vi.fn();
    await b.acceptSync(apply);
    expect(apply).not.toHaveBeenCalled();
  });

  it("reports receiver application failures to both participants", async () => {
    const {a,b} = await pair();
    await a.requestSync(playback());
    await waitFor(() => b.state.sync?.phase === "incoming");
    await b.acceptSync(async () => { throw new Error("本机没有这个视频，请先接收视频"); });
    await waitFor(() => a.state.sync?.phase === "error");
    expect(a.state.sync?.error).toContain("请先接收视频");
    expect(b.state.sync?.error).toContain("请先接收视频");
  });

  it("rejects sync while transferring and prevents uploads during a pending sync", async () => {
    const {a,b} = await pair();
    await a.share(movie(100));
    await waitFor(() => b.state.phase === "incoming");
    await expect(b.requestSync(playback())).rejects.toThrow("完成当前视频操作");
    a.reset(); b.reset();
    await a.requestSync(playback());
    await waitFor(() => b.state.sync?.phase === "incoming");
    const count = storage.items.size;
    await b.share(movie(100));
    expect(storage.items.size).toBe(count);
    expect(b.state.phase).toBe("idle");
  });

  it("invalidates an accepted async action on reset and ignores replayed requests", async () => {
    const {a,b,packets} = await pair();
    await a.requestSync(playback());
    await waitFor(() => b.state.sync?.phase === "incoming");
    let release!: () => void;
    let stillCurrent!: () => boolean;
    const applying = b.acceptSync(async (_, current) => {
      stillCurrent = current;
      await new Promise<void>(resolve => { release = resolve; });
    });
    b.reset();
    expect(stillCurrent()).toBe(false);
    release();
    await applying;
    expect(b.state.sync).toBeUndefined();
    // Replays of completed/rejected attempts must not redisplay a prompt.
    a.reset();
    await a.requestSync(playback());
    await waitFor(() => b.state.sync?.phase === "incoming");
    const replay = packets[packets.length - 1];
    await b.rejectSync();
    await waitFor(() => a.state.sync?.phase === "error");
    b.receive(replay, "a");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(b.state.sync?.phase).toBe("error");
  });

  it("rejects malformed sync data and a changed encryption context", async () => {
    const {a,b,key,bContext} = await pair();
    await expect(a.requestSync({ ...playback(), currentTime: -1 })).rejects.toThrow("无效");
    const encrypted = await encryptText(key, JSON.stringify({kind:"sync_offer", attemptId:crypto.randomUUID(), request:{kind:"list",videos:Array(13).fill({id:crypto.randomUUID(),sha256:"a".repeat(43)})}}));
    b.receive({type:"video_packet",keyEpoch:1,...encrypted}, "a");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(b.state.sync).toBeUndefined();
    await a.requestSync(playback());
    await waitFor(() => b.state.sync?.phase === "incoming");
    bContext.keyEpoch++;
    const apply = vi.fn();
    await b.acceptSync(apply);
    expect(apply).not.toHaveBeenCalled();
    expect(b.state.sync?.error).toContain("连接已变更");
  });

  it("expires pending requests and unlocks later video operations", async () => {
    const context = {peerId:"b",key:await deriveRoomKey(generateRoomSecret()),keyEpoch:1};
    vi.useFakeTimers();
    const controller = new VideoTransfer({scope:{roomId:"room",sessionId:"a"},context:()=>context,send:async()=>true,onState:()=>{}});
    active.push(controller);
    await controller.requestSync(playback());
    await vi.advanceTimersByTimeAsync(60000);
    expect(controller.state.sync?.phase).toBe("error");
    expect(controller.state.sync?.error).toContain("超时");
    await controller.share(movie(100));
    expect(controller.state.phase).toBe("offered");
  });
});

describe("continuous encrypted playback", () => {
  const snapshot = (time = 5) => ({ kind: "playback" as const, video: { id: crypto.randomUUID(), name: "follow.mp4", sha256: "a".repeat(43) }, currentTime: time, paused: false });
  async function following() {
    const peers = await pair();
    const initial = snapshot();
    await peers.a.requestSync(initial);
    await waitFor(() => peers.b.state.sync?.phase === "incoming");
    await peers.b.acceptSync(async () => {});
    await waitFor(() => peers.a.state.playback?.role === "host");
    expect(peers.b.state.playback?.role).toBe("follower");
    expect(peers.b.state.playback?.remote).toEqual(initial);
    return { ...peers, initial };
  }

  it("establishes a consented host/follower session and follows encrypted video, seek and pause changes", async () => {
    const {a,b,packets,initial} = await following();
    const update = { ...initial, currentTime: 18.5, paused: true };
    await a.publishPlayback(update);
    await waitFor(() => b.state.playback?.remote?.currentTime === 18.5);
    expect(b.state.playback?.remote?.paused).toBe(true);
    const next = snapshot(2);
    await a.publishPlayback(next);
    await waitFor(() => b.state.playback?.remote?.video.id === next.video.id);
    expect(JSON.stringify(packets)).not.toContain("follow.mp4");
    // Followers cannot publish changes back into the host stream.
    const count = packets.length;
    await b.publishPlayback(snapshot(42));
    expect(packets.length).toBe(count);
  });

  it("keeps play state received before the accept send has finished locally", async () => {
    const {a,b,setAfterSendFromB} = await pair();
    const initial = {...snapshot(),paused:true};
    const playing = {...initial,paused:false,currentTime:9};
    await a.requestSync(initial);
    await waitFor(() => b.state.sync?.phase === "incoming");
    setAfterSendFromB(async () => {
      await waitFor(() => a.state.playback?.role === "host");
      await a.publishPlayback(playing);
      // Let the receiver drain its ordered inbound queue before finishing the ACK.
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    await b.acceptSync(async () => {});
    expect(b.state.playback?.remote).toEqual(playing);
    expect(a.state.playback).toMatchObject({role:"host"});
  });

  it("ignores out-of-order updates and stops on either participant's request", async () => {
    const {a,b,key,initial} = await following();
    const id = a.state.playback!.id;
    async function update(sequence: number, currentTime: number) {
      const encrypted = await encryptText(key, JSON.stringify({kind:"playback_update",attemptId:id,sequence,request:{...initial,currentTime}}));
      b.receive({type:"video_packet",keyEpoch:1,...encrypted}, "a");
    }
    await update(4, 20);
    await waitFor(() => b.state.playback?.remote?.currentTime === 20);
    await update(3, 10);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(b.state.playback?.remote?.currentTime).toBe(20);
    await b.stopPlayback();
    await waitFor(() => !a.state.playback && !b.state.playback);
    await update(5, 30);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(b.state.playback).toBeUndefined();
  });

  it("allows list synchronization and uploads while following remains active", async () => {
    const {a,b,initial} = await following();
    const id = a.state.playback!.id;
    await a.requestSync({kind:"list",videos:[]});
    await waitFor(() => b.state.sync?.phase === "incoming");
    await a.publishPlayback({...initial,currentTime:12});
    await waitFor(() => b.state.playback?.remote?.currentTime === 12);
    await b.acceptSync(async () => {});
    await waitFor(() => a.state.sync?.phase === "complete");
    expect(a.state.playback?.id).toBe(id);
    await a.share(movie(100));
    await waitFor(() => b.state.phase === "incoming");
    b.cancel();
    await waitFor(() => a.state.phase === "error");
    await a.publishPlayback({...initial,currentTime:14});
    await waitFor(() => b.state.playback?.remote?.currentTime === 14);
    await a.share(movie(100));
    await waitFor(() => b.state.phase === "incoming");
    await b.accept();
    await waitFor(() => a.state.phase === "complete" && b.state.phase === "complete");
    expect(a.state.playback?.id).toBe(id);
    expect(b.state.playback?.id).toBe(id);
  });

  it("clears on reset and ignores updates from the prior session or key epoch", async () => {
    const {a,b,packets,initial,bContext} = await following();
    await a.publishPlayback({...initial,currentTime:12});
    await waitFor(() => b.state.playback?.remote?.currentTime === 12);
    const update = packets[packets.length - 1];
    b.reset();
    b.receive(update,"a");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(b.state.playback).toBeUndefined();
    a.reset();
    await a.requestSync(initial);
    await waitFor(() => b.state.sync?.phase === "incoming");
    await b.acceptSync(async () => {});
    await waitFor(() => a.state.playback?.role === "host");
    bContext.keyEpoch++;
    await a.publishPlayback({...initial,currentTime:99});
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(b.state.playback?.remote?.currentTime).toBe(initial.currentTime);
  });

  it("starts following after the existing missing-video consent and resend flow", async () => {
    const {a,b} = await pair();
    await a.share(movie(100));
    await waitFor(() => b.state.phase === "incoming");
    b.cancel();
    await waitFor(() => a.state.phase === "error");
    const video = [...storage.items.values()][0].video;
    await a.requestSync({kind:"playback",video:{id:video.id,name:video.name,sha256:video.sha256},currentTime:3,paused:true});
    await waitFor(() => b.state.sync?.phase === "incoming");
    const apply = vi.fn().mockResolvedValueOnce("missing").mockResolvedValueOnce(undefined);
    await b.acceptSync(apply);
    await waitFor(() => b.state.phase === "incoming");
    expect(b.state.playback).toBeUndefined();
    await b.accept();
    await waitFor(() => a.state.playback?.role === "host" && b.state.playback?.role === "follower");
    expect(apply).toHaveBeenCalledTimes(2);
  });
});
