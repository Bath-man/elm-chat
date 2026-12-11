import { base64UrlToBytes, bytesToBase64Url, decryptText, encryptText, generateMessageId, sha256Base64Url } from "@elm-chat/crypto";
import { type PeerVideoPacket } from "@elm-chat/shared";
import { listVideos, readVideo, readVideoStorageGeneration, releaseVideo, reserveVideo, saveVideo, VideoReservationConflict, type SavedVideo, type VideoScope } from "./video-storage";

export const VIDEO_CHUNK_BYTES = 64 * 1024;
export const VIDEO_MAX_BYTES = 25 * 1024 * 1024;
/** App checks signed event timestamps and gives video events a separate expiring replay guard. */
export const VIDEO_EVENT_MAX_AGE_MS = 120_000;
const TRANSFER_TIMEOUT_MS = 60_000;
const MAX_PACKET_CHARS = 128 * 1024;
const MAX_QUEUED_PACKETS = 8;

export type VideoTransferState = {
  phase: "idle" | "preparing" | "offered" | "incoming" | "transferring" | "complete" | "error";
  direction?: "sending" | "receiving";
  name?: string;
  progress: number;
  error?: string;
};
type Video = Omit<SavedVideo, "savedAt">;
type Context = { peerId: string; key: CryptoKey; keyEpoch: number };
type Options = {
  scope: VideoScope;
  send: (packet: PeerVideoPacket, peerId: string, current: () => boolean) => Promise<boolean>;
  context: () => Context | null;
  onState: (state: VideoTransferState) => void;
};
type Task = {
  video: Video;
  attemptId: string;
  context: Context;
  direction: "sending" | "receiving";
  blob?: Blob;
  chunks: Uint8Array<ArrayBuffer>[];
  next: number;
  accepted: boolean;
  generation: number;
  storageGeneration: number;
  reservationOwner: string;
};
type Body = {
  kind: string;
  id?: string;
  attemptId: string;
  video?: Video;
  index?: number;
  next?: number;
  data?: string;
  reason?: string;
};

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : "视频传输失败，请重试";
}
function validId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value);
}
function validVideo(value: unknown): value is Video {
  if (!value || typeof value !== "object") return false;
  const video = value as Video;
  return validId(video.id) && typeof video.name === "string" && video.name.length > 0 && video.name.length <= 512 &&
    Number.isSafeInteger(video.size) && video.size >= 12 && video.size <= VIDEO_MAX_BYTES &&
    typeof video.sha256 === "string" && /^[A-Za-z0-9_-]{43}$/.test(video.sha256);
}
async function checkMp4(blob: Blob) {
  if (blob.size < 12 || blob.size > VIDEO_MAX_BYTES) throw new Error("请选择不超过 25 MiB 的 MP4 视频");
  const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  if (String.fromCharCode(...header.subarray(4, 8)) !== "ftyp") throw new Error("视频格式无效，请选择 MP4 文件");
}

/**
 * One realtime transfer, independent of playback and the persisted video list.
 * A single acknowledged chunk is outstanding, bounding both browser queues.
 */
export class VideoTransfer {
  state: VideoTransferState = { phase: "idle", progress: 0 };
  private task: Task | null = null;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private seen = new Map<string, number>();
  private preparing: { id: string; attemptId: string; storageGeneration?: number } | null = null;
  private observedStorageGeneration = -1;

  constructor(private options: Options) {}

  private emit(state: VideoTransferState) {
    this.state = state;
    this.options.onState(state);
  }

  private current(task: Task): boolean {
    const context = this.options.context();
    return this.task === task && task.generation === this.generation && context?.peerId === task.context.peerId &&
      context.key === task.context.key && context.keyEpoch === task.context.keyEpoch;
  }

  private arm(task: Task) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.task === task) this.fail("视频传输超时，请重新分享", true);
    }, TRANSFER_TIMEOUT_MS);
  }

  private async send(task: Task, body: Body): Promise<void> {
    if (!this.current(task)) return;
    const encrypted = await encryptText(task.context.key, JSON.stringify(body));
    if (!this.current(task)) return;
    const delivered = await this.options.send(
      { type: "video_packet", keyEpoch: task.context.keyEpoch, ciphertext: encrypted.ciphertext, nonce: encrypted.nonce },
      task.context.peerId, () => this.current(task)
    );
    if (!delivered && this.current(task)) throw new Error("对方已离线，请稍后重新分享");
  }

  private remember(attemptId: string) {
    const now = Date.now();
    for (const [id, expires] of this.seen) if (expires <= now) this.seen.delete(id);
    this.seen.set(attemptId, now + VIDEO_EVENT_MAX_AGE_MS);
    if (this.seen.size > 256) this.seen.delete(this.seen.keys().next().value!);
  }

  private release(task: Task | null) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (task?.direction === "receiving") void releaseVideo(this.options.scope, task.video.id, task.reservationOwner).catch(() => {});
    if (task) {
      this.remember(task.attemptId);
      task.chunks = [];
      task.blob = undefined;
    }
  }

  private fail(error: string, notify = false) {
    const task = this.task;
    // Capture the already-encrypted cancellation before invalidating the task.
    if (notify && task && this.current(task)) {
      const context = task.context;
      void encryptText(context.key, JSON.stringify({ kind: "cancel", id: task.video.id, attemptId: task.attemptId, reason: error }))
        .then(encrypted => this.options.send(
          { type: "video_packet", keyEpoch: context.keyEpoch, ciphertext: encrypted.ciphertext, nonce: encrypted.nonce },
          context.peerId, () => {
            const live = this.options.context();
            return live?.key === context.key && live.keyEpoch === context.keyEpoch && live.peerId === context.peerId;
          }
        )).catch(() => {});
    }
    this.task = null;
    this.generation++;
    this.release(task);
    this.releasePreparing();
    this.emit({ phase: "error", name: task?.video.name, progress: 0, error });
  }

  private releasePreparing() {
    if (this.preparing) {
      void releaseVideo(this.options.scope, this.preparing.id, this.preparing.attemptId).catch(() => {});
      this.preparing = null;
    }
  }

  reset() {
    const task = this.task;
    this.task = null;
    this.generation++;
    this.release(task);
    this.releasePreparing();
    this.emit({ phase: "idle", progress: 0 });
  }

  /**
   * Cleanup notifications may be delivered late; a new action already captured
   * in the current durable generation must not be cancelled by an old broadcast.
   */
  onStorageCleared(generation: number) {
    if (!Number.isSafeInteger(generation) || generation <= this.observedStorageGeneration) return;
    this.observedStorageGeneration = generation;
    const activeGeneration = this.task?.storageGeneration ?? this.preparing?.storageGeneration;
    if (activeGeneration !== undefined && activeGeneration < generation) this.reset();
  }

  private async captureStorageGeneration(operationGeneration: number): Promise<number | undefined> {
    const storageGeneration = await readVideoStorageGeneration();
    if (operationGeneration !== this.generation) return;
    if (storageGeneration < this.observedStorageGeneration) {
      this.reset();
      return;
    }
    this.observedStorageGeneration = storageGeneration;
    return storageGeneration;
  }

  private async checkStorageGeneration(storageGeneration: number, operationGeneration: number) {
    const liveGeneration = await readVideoStorageGeneration();
    if (operationGeneration !== this.generation) return false;
    if (liveGeneration !== storageGeneration) throw new Error("本地视频已被清理，请重新分享");
    return true;
  }

  cancel() { this.fail("本次视频分享已取消", true); }

  private busy(): boolean {
    return Boolean(this.task || this.preparing || this.state.phase === "preparing");
  }

  async share(file: File): Promise<void> {
    if (this.busy()) return;
    const generation = this.generation;
    const context = this.options.context();
    if (!context) { this.emit({ phase: "error", progress: 0, error: "请等待对方上线并建立加密连接" }); return; }
    this.emit({ phase: "preparing", direction: "sending", name: file.name, progress: 0 });
    const id = generateMessageId(), attemptId = generateMessageId();
    this.preparing = { id, attemptId };
    try {
      const storageGeneration = await this.captureStorageGeneration(generation);
      if (storageGeneration === undefined) return;
      this.preparing!.storageGeneration = storageGeneration;
      if (!file.name || file.name.length > 512) throw new Error("视频文件名过长");
      await checkMp4(file);
      if (generation !== this.generation) return;
      await reserveVideo(this.options.scope, id, attemptId, storageGeneration);
      if (generation !== this.generation) { await releaseVideo(this.options.scope, id, attemptId); return; }
      const sha256 = await sha256Base64Url(new Uint8Array(await file.arrayBuffer()));
      if (generation !== this.generation) return;
      const video = { id, name: file.name, size: file.size, sha256 };
      await saveVideo(this.options.scope, video, file, attemptId);
      if (generation !== this.generation) return;
      if (!await this.checkStorageGeneration(storageGeneration, generation)) return;
      this.preparing = null;
      this.startOffer(video, file, attemptId, context, storageGeneration);
      await this.send(this.task!, { kind: "offer", attemptId, video });
    } catch (cause) {
      if (generation === this.generation) this.fail(message(cause), true);
    } finally {
      if (this.preparing?.attemptId === attemptId) this.releasePreparing();
    }
  }

  async reshare(id: string): Promise<void> {
    if (this.busy()) return;
    const generation = this.generation;
    const context = this.options.context();
    if (!context) { this.emit({ phase: "error", progress: 0, error: "请等待对方上线并建立加密连接" }); return; }
    this.emit({ phase: "preparing", direction: "sending", progress: 0 });
    const attemptId = generateMessageId();
    this.preparing = { id, attemptId };
    try {
      const storageGeneration = await this.captureStorageGeneration(generation);
      if (storageGeneration === undefined) return;
      this.preparing!.storageGeneration = storageGeneration;
      const [videos, blob] = await Promise.all([listVideos(this.options.scope), readVideo(this.options.scope, id)]);
      if (generation !== this.generation) return;
      const video = videos.find(video => video.id === id);
      if (!video || !blob) throw new Error("本地视频已被清理");
      if (!await this.checkStorageGeneration(storageGeneration, generation)) return;
      this.preparing = null;
      this.startOffer(video, blob, attemptId, context, storageGeneration);
      await this.send(this.task!, { kind: "offer", attemptId, video: {id:video.id,name:video.name,size:video.size,sha256:video.sha256} });
    } catch (cause) {
      if (generation === this.generation) this.fail(message(cause), true);
    } finally {
      if (this.preparing?.attemptId === attemptId) this.releasePreparing();
    }
  }

  private startOffer(video: Video, blob: Blob, attemptId: string, context: Context, storageGeneration: number) {
    const live = this.options.context();
    if (live?.key !== context.key || live.peerId !== context.peerId || live.keyEpoch !== context.keyEpoch) throw new Error("连接已变更，视频已保存在本机，请重新分享");
    const task: Task = { video, blob, attemptId, context, direction: "sending", chunks: [], next: 0, accepted: false, generation: this.generation, storageGeneration, reservationOwner: generateMessageId() };
    this.task = task;
    this.arm(task);
    this.emit({ phase: "offered", direction: "sending", name: video.name, progress: 0 });
  }

  async accept(): Promise<void> {
    const task = this.task;
    if (!task || task.direction !== "receiving" || this.state.phase !== "incoming" || task.accepted) return;
    task.accepted = true;
    try {
      const storageGeneration = await this.captureStorageGeneration(task.generation);
      if (storageGeneration === undefined || !this.current(task)) return;
      task.storageGeneration = storageGeneration;
      await reserveVideo(this.options.scope, task.video.id, task.reservationOwner, storageGeneration);
      if (!this.current(task)) { await releaseVideo(this.options.scope, task.video.id, task.reservationOwner); return; }
      this.arm(task);
      this.emit({ phase: "transferring", direction: "receiving", name: task.video.name, progress: 0 });
      await this.send(task, { kind: "accept", id: task.video.id, attemptId: task.attemptId });
    } catch (cause) {
      if (this.task === task) this.fail(message(cause), !(cause instanceof VideoReservationConflict));
    }
  }

  receive(packet: PeerVideoPacket, peerId: string): void {
    const context = this.options.context();
    if (!context || context.peerId !== peerId || packet.keyEpoch !== context.keyEpoch ||
      typeof packet.ciphertext !== "string" || packet.ciphertext.length > MAX_PACKET_CHARS ||
      typeof packet.nonce !== "string" || !/^[A-Za-z0-9_-]{16}$/.test(packet.nonce)) return;
    if (this.queued >= MAX_QUEUED_PACKETS) { this.fail("视频接收队列已满，请重新分享", true); return; }
    const generation = this.generation;
    this.queued++;
    this.queue = this.queue.then(async () => {
      if (generation !== this.generation) return;
      const live = this.options.context();
      if (live?.key !== context.key || live.peerId !== peerId || live.keyEpoch !== packet.keyEpoch) return;
      const plain = await decryptText(context.key, packet.ciphertext, packet.nonce);
      if (generation !== this.generation) return;
      const body = JSON.parse(plain) as Body;
      if (!body || typeof body !== "object" || !validId(body.attemptId)) throw new Error("视频数据格式无效");
      await this.handle(body, context);
    }).catch(cause => {
      if (generation === this.generation) this.fail(message(cause), true);
    }).finally(() => { this.queued--; });
  }

  private async sendChunk(task: Task) {
    if (!this.current(task) || !task.blob) return;
    const index = task.next;
    const start = index * VIDEO_CHUNK_BYTES;
    if (start >= task.video.size) {
      await this.send(task, { kind: "done", id: task.video.id, attemptId: task.attemptId });
      return;
    }
    const bytes = new Uint8Array(await task.blob.slice(start, start + VIDEO_CHUNK_BYTES).arrayBuffer());
    if (!this.current(task)) return;
    await this.send(task, { kind: "chunk", id: task.video.id, attemptId: task.attemptId, index, data: bytesToBase64Url(bytes) });
  }

  private async handle(body: Body, context: Context) {
    if (body.kind === "offer") {
      if (!validVideo(body.video)) throw new Error("视频文件详情无效");
      if ((this.seen.get(body.attemptId) ?? 0) > Date.now()) return;
      if (this.task?.attemptId === body.attemptId) return;
      if (this.busy()) {
        const existing = this.task;
        // Explicitly reject the new offer without replacing an ongoing task.
        const encrypted = await encryptText(context.key, JSON.stringify({kind:"cancel",id:body.video.id,attemptId:body.attemptId,reason:"对方正在分享其他视频，请稍后重试"}));
        await this.options.send({type:"video_packet",keyEpoch:context.keyEpoch,ciphertext:encrypted.ciphertext,nonce:encrypted.nonce},context.peerId,() => this.options.context()?.key === context.key);
        if (existing && this.task === existing && !existing.accepted && existing.direction === "sending") this.fail("双方同时发起分享，请稍后重试", true);
        this.remember(body.attemptId);
        return;
      }
      const generation = this.generation;
      const storageGeneration = await this.captureStorageGeneration(generation);
      if (storageGeneration === undefined || this.busy()) return;
      const { id, name, size, sha256 } = body.video;
      const task: Task = { video: { id, name, size, sha256 }, attemptId: body.attemptId, context, direction: "receiving", chunks: [], next: 0, accepted: false, generation: this.generation, storageGeneration, reservationOwner: generateMessageId() };
      this.task = task;
      this.arm(task);
      this.emit({phase:"incoming",direction:"receiving",name:task.video.name,progress:0});
      return;
    }
    const task = this.task;
    if (!task || !this.current(task) || body.attemptId !== task.attemptId || body.id !== task.video.id) return;
    this.arm(task);
    if (body.kind === "cancel") { this.fail(typeof body.reason === "string" ? body.reason.slice(0,160) : "对方取消了视频分享"); return; }
    if (body.kind === "accept" && task.direction === "sending" && !task.accepted) {
      task.accepted = true;
      this.emit({phase:"transferring",direction:"sending",name:task.video.name,progress:0});
      await this.sendChunk(task);
    } else if (body.kind === "ack" && task.direction === "sending" && task.accepted) {
      if (!Number.isSafeInteger(body.next) || body.next !== task.next + 1 ||
        body.next > Math.ceil(task.video.size / VIDEO_CHUNK_BYTES)) return;
      task.next = body.next;
      this.emit({phase:"transferring",direction:"sending",name:task.video.name,progress:Math.min(1,task.next * VIDEO_CHUNK_BYTES/task.video.size)});
      await this.sendChunk(task);
    } else if (body.kind === "chunk" && task.direction === "receiving" && task.accepted) {
      if (body.index !== task.next || typeof body.data !== "string" || body.data.length > Math.ceil(VIDEO_CHUNK_BYTES/3)*4 ||
        !/^[A-Za-z0-9_-]+$/.test(body.data)) throw new Error("视频分块顺序或大小无效");
      const bytes = base64UrlToBytes(body.data);
      const expected = Math.min(VIDEO_CHUNK_BYTES, task.video.size - task.next * VIDEO_CHUNK_BYTES);
      if (expected <= 0 || bytes.byteLength !== expected) throw new Error("视频分块超出声明大小");
      task.chunks.push(new Uint8Array(bytes));
      task.next++;
      this.emit({phase:"transferring",direction:"receiving",name:task.video.name,progress:Math.min(1,task.next * VIDEO_CHUNK_BYTES/task.video.size)});
      await this.send(task,{kind:"ack",id:task.video.id,attemptId:task.attemptId,next:task.next});
    } else if (body.kind === "done" && task.direction === "receiving" && task.accepted) {
      if (task.next !== Math.ceil(task.video.size / VIDEO_CHUNK_BYTES)) throw new Error("视频数据不完整");
      const blob = new Blob(task.chunks, {type:"video/mp4"});
      if (blob.size !== task.video.size) throw new Error("视频大小校验失败");
      await checkMp4(blob);
      const hash = await sha256Base64Url(new Uint8Array(await blob.arrayBuffer()));
      if (!this.current(task)) return;
      if (hash !== task.video.sha256) throw new Error("视频完整性校验失败，请重新分享");
      await saveVideo(this.options.scope,task.video,blob,task.reservationOwner);
      if (!this.current(task)) return;
      await this.send(task,{kind:"saved",id:task.video.id,attemptId:task.attemptId});
      if (this.current(task)) this.complete(task);
    } else if (body.kind === "saved" && task.direction === "sending" && task.accepted &&
      task.next === Math.ceil(task.video.size / VIDEO_CHUNK_BYTES)) this.complete(task);
  }

  private complete(task: Task) {
    this.task = null;
    this.release(task);
    this.emit({phase:"complete",direction:task.direction,name:task.video.name,progress:1});
  }
}
