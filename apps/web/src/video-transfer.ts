import { base64UrlToBytes, bytesToBase64Url, decryptText, encryptText, generateMessageId, sha256Base64Url } from "@elm-chat/crypto";
import { type PeerVideoPacket } from "@elm-chat/shared";
import { compressVideo } from "./video-compression";
import { MAX_SAVED_VIDEOS, listVideos, readVideo, readVideoStorageGeneration, releaseVideo, reserveVideo, saveVideo, VideoReservationConflict, type SavedVideo, type VideoScope } from "./video-storage";

export const VIDEO_CHUNK_BYTES = 64 * 1024;
export const VIDEO_MAX_BYTES = 50 * 1024 * 1024;
const VIDEO_MAX_COMPRESSION_INPUT_BYTES = 500 * 1024 * 1024;
/** App checks signed event timestamps and gives video events a separate expiring replay guard. */
export const VIDEO_EVENT_MAX_AGE_MS = 120_000;
const TRANSFER_TIMEOUT_MS = 60_000;
const MAX_PACKET_CHARS = 128 * 1024;
const MAX_QUEUED_PACKETS = 8;
const VIDEO_CHUNK_WINDOW = 4;

export type VideoSyncRequest =
  | { kind: "playback"; video: { id: string; name: string; sha256: string }; currentTime: number; paused: boolean }
  | { kind: "list"; videos: { id: string; sha256: string }[] };
export type VideoPlaybackSnapshot = Extract<VideoSyncRequest, { kind: "playback" }>;
export type VideoPlaybackState = { id: string; role: "host" | "follower"; remote?: VideoPlaybackSnapshot };
export type VideoSyncState = {
  phase: "offered" | "incoming" | "applying" | "waiting-video" | "complete" | "error";
  request: VideoSyncRequest;
  error?: string;
};
export type VideoTransferState = {
  phase: "idle" | "compressing" | "preparing" | "offered" | "incoming" | "transferring" | "complete" | "error";
  direction?: "sending" | "receiving";
  name?: string;
  progress: number;
  error?: string;
  sync?: VideoSyncState;
  playback?: VideoPlaybackState;
  batch?: { total: number; index: number; names: string[] };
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
  sent?: number;
  accepted: boolean;
  generation: number;
  storageGeneration: number;
  reservationOwner: string;
  sync?: SyncTask;
  batch?: BatchTask;
};
type BatchTask = {
  attemptId: string;
  context: Context;
  generation: number;
  storageGeneration?: number;
  direction: "sending" | "receiving";
  names: string[];
  videos: Video[];
  files?: (File | undefined)[];
  index: number;
  accepted: boolean;
  abort: AbortController;
};
type PlaybackSession = {
  id: string;
  role: "host" | "follower";
  context: Context;
  sequence: number;
  sending?: boolean;
  latest?: VideoPlaybackSnapshot;
};
type ApplySync = (request: VideoSyncRequest, current: () => boolean) => Promise<void | "missing">;
type SyncTask = {
  attemptId: string;
  request: VideoSyncRequest;
  context: Context;
  generation: number;
  direction: "sending" | "receiving";
  apply?: ApplySync;
  resending?: boolean;
  // Defined only after local consent and preparation. Null means the host already stopped.
  pendingPlayback?: { remote: VideoPlaybackSnapshot; sequence: number } | null;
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
  request?: VideoSyncRequest;
  syncAttemptId?: string;
  batchAttemptId?: string;
  videos?: Video[];
  sequence?: number;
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
function validSyncRequest(value: unknown): value is VideoSyncRequest {
  if (!value || typeof value !== "object") return false;
  const request = value as VideoSyncRequest;
  const identity = (video: { id: string; sha256: string }) => video && validId(video.id) &&
    typeof video.sha256 === "string" && /^[A-Za-z0-9_-]{43}$/.test(video.sha256);
  if (request.kind === "list") return Array.isArray(request.videos) && request.videos.length <= MAX_SAVED_VIDEOS && request.videos.every(identity);
  return request.kind === "playback" && identity(request.video) && typeof request.video.name === "string" &&
    request.video.name.length > 0 && request.video.name.length <= 512 && Number.isFinite(request.currentTime) &&
    request.currentTime >= 0 && request.currentTime <= 7 * 24 * 60 * 60 && typeof request.paused === "boolean";
}
async function snapshotVideo(file: File, maxBytes = VIDEO_MAX_BYTES): Promise<ArrayBuffer> {
  if (!file.name || file.name.length > 512) throw new Error("视频文件名过长");
  if (file.size < 12 || file.size > maxBytes) throw new Error(`请选择不超过 ${maxBytes / (1024 * 1024)} MiB 的视频`);
  if (!file.type.startsWith("video/") && !file.name.toLowerCase().endsWith(".mp4")) throw new Error("请选择视频文件");
  let buffer: ArrayBuffer;
  try { buffer = await file.arrayBuffer(); }
  catch { throw new Error("无法读取所选视频，请重新选择；如果文件在云盘或相册中，请先下载到本机再上传。"); }
  if (buffer.byteLength !== file.size) throw new Error("视频文件已变更，请重新选择后上传。");
  return buffer;
}
function createLocalVideoFile(file: File, buffer: ArrayBuffer) {
  return new File([buffer], file.name, { type: file.type, lastModified: file.lastModified });
}
async function snapshotMp4(file: File): Promise<ArrayBuffer> {
  const buffer = await snapshotVideo(file);
  checkMp4Header(buffer);
  return buffer;
}
function checkMp4Header(buffer: ArrayBuffer) {
  if (String.fromCharCode(...new Uint8Array(buffer, 4, 4)) !== "ftyp") throw new Error("视频格式无效，请选择 MP4 文件");
}
async function checkMp4(blob: Blob) {
  if (blob.size < 12 || blob.size > VIDEO_MAX_BYTES) throw new Error("视频压缩后仍超过 50 MiB，请重新选择或裁剪视频");
  checkMp4Header(await blob.slice(0, 12).arrayBuffer());
}

/**
 * One realtime transfer, independent of playback and the persisted video list.
 * An acknowledged window keeps the connection busy with bounded queues.
 */
export class VideoTransfer {
  state: VideoTransferState = { phase: "idle", progress: 0 };
  private task: Task | null = null;
  private syncTask: SyncTask | null = null;
  private playback: PlaybackSession | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private seen = new Map<string, number>();
  private preparing: { id: string; attemptId: string; storageGeneration?: number; abort?: AbortController } | null = null;
  private observedStorageGeneration = -1;
  private batch: BatchTask | null = null;
  private batchTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private options: Options) {}

  private emit(state: VideoTransferState) {
    this.state = { ...state, sync: state.sync ?? this.state.sync, playback: this.state.playback, batch: this.batch ? {
      total: this.batch.names.length, index: this.batch.index + 1, names: this.batch.names
    } : undefined };
    this.options.onState(this.state);
  }

  private playbackCurrent(session: PlaybackSession) {
    const live = this.options.context();
    return this.playback === session && live?.key === session.context.key &&
      live.peerId === session.context.peerId && live.keyEpoch === session.context.keyEpoch;
  }

  private clearPlayback() {
    this.playback = null;
    this.state = { ...this.state, playback: undefined };
  }

  /** Host changes are independent of video transfer and list-sync operations. */
  async publishPlayback(snapshot: VideoPlaybackSnapshot): Promise<void> {
    const session = this.playback;
    if (!session || session.role !== "host") return;
    if (!this.playbackCurrent(session)) { this.clearPlayback(); this.options.onState(this.state); return; }
    if (!validSyncRequest(snapshot) || snapshot.kind !== "playback") throw new Error("播放同步数据无效");
    session.latest = snapshot;
    if (session.sending) return;
    session.sending = true;
    try {
      // Keep only the latest unsent state when the connection is backlogged.
      while (session.latest && this.playbackCurrent(session)) {
        const request = session.latest;
        session.latest = undefined;
        const encrypted = await encryptText(session.context.key, JSON.stringify({ kind: "playback_update",
          attemptId: session.id, sequence: ++session.sequence, request }));
        if (!this.playbackCurrent(session)) return;
        const delivered = await this.options.send({ type: "video_packet", keyEpoch: session.context.keyEpoch, ...encrypted },
          session.context.peerId, () => this.playbackCurrent(session));
        if (!delivered && this.playbackCurrent(session)) throw new Error("对方已离线，播放同步已停止");
      }
    } catch (cause) {
      if (!this.playbackCurrent(session)) return;
      this.clearPlayback();
      this.options.onState(this.state);
      throw cause;
    } finally {
      session.sending = false;
    }
  }

  async stopPlayback(): Promise<void> {
    const session = this.playback;
    if (!session) return;
    this.clearPlayback();
    this.options.onState(this.state);
    const { context } = session;
    const current = () => {
      const live = this.options.context();
      return !this.playback && live?.key === context.key &&
        live.peerId === context.peerId && live.keyEpoch === context.keyEpoch;
    };
    if (!current()) return;
    const encrypted = await encryptText(context.key, JSON.stringify({ kind: "playback_stop", attemptId: session.id }));
    if (current()) await this.options.send({ type: "video_packet", keyEpoch: context.keyEpoch, ...encrypted }, context.peerId, current);
  }

  private handlePlayback(body: Body): boolean {
    if (body.kind !== "playback_update" && body.kind !== "playback_stop") return false;
    const session = this.playback;
    if (!session || !this.playbackCurrent(session) || body.attemptId !== session.id) {
      // The host can send an update as soon as it receives our acknowledgement,
      // before the local send promise has resumed. Do not revert to the offer.
      const task = this.syncTask;
      if (!task?.pendingPlayback || task.attemptId !== body.attemptId || !this.syncCurrent(task)) return true;
      if (body.kind === "playback_stop") task.pendingPlayback = null;
      else if (this.isNewPlaybackUpdate(body, task.pendingPlayback.sequence)) {
        task.pendingPlayback = { sequence: body.sequence, remote: body.request };
      }
      return true;
    }
    if (body.kind === "playback_stop") {
      this.clearPlayback();
      this.options.onState(this.state);
      return true;
    }
    if (session.role !== "follower" || !this.isNewPlaybackUpdate(body, session.sequence)) return true;
    session.sequence = body.sequence;
    this.state = { ...this.state, playback: { id: session.id, role: "follower", remote: body.request } };
    this.options.onState(this.state);
    return true;
  }

  private isNewPlaybackUpdate(body: Body, sequence: number): body is Body & { sequence: number; request: VideoPlaybackSnapshot } {
    return typeof body.sequence === "number" && Number.isSafeInteger(body.sequence) && body.sequence > sequence &&
      validSyncRequest(body.request) && body.request.kind === "playback";
  }

  private syncCurrent(task: SyncTask) {
    const live = this.options.context();
    return this.syncTask === task && task.generation === this.generation && live?.key === task.context.key &&
      live.peerId === task.context.peerId && live.keyEpoch === task.context.keyEpoch;
  }

  private emitSync(sync: VideoSyncState | undefined) {
    this.state = { ...this.state, sync };
    this.options.onState(this.state);
  }

  private finishSync(task: SyncTask, error?: string) {
    if (this.syncTask !== task) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
    this.syncTask = null;
    if (!error && task.request.kind === "playback" && task.pendingPlayback !== null) {
      this.playback = { id: task.attemptId, role: task.direction === "sending" ? "host" : "follower",
        context: { ...task.context }, sequence: task.pendingPlayback?.sequence ?? 0 };
      this.state = { ...this.state, playback: { id: task.attemptId, role: this.playback.role,
        remote: task.pendingPlayback?.remote } };
    }
    this.remember(task.attemptId);
    this.emitSync({ phase: error ? "error" : "complete", request: task.request, error });
  }

  private async sendSync(task: SyncTask, kind: string, reason?: string) {
    if (!this.syncCurrent(task)) throw new Error("连接已变更，请重新同步");
    const encrypted = await encryptText(task.context.key, JSON.stringify({ kind, attemptId: task.attemptId,
      ...(kind === "sync_offer" ? { request: task.request } : {}), ...(reason ? { reason } : {}) }));
    if (!this.syncCurrent(task)) throw new Error("连接已变更，请重新同步");
    const delivered = await this.options.send({ type: "video_packet", keyEpoch: task.context.keyEpoch, ...encrypted },
      task.context.peerId, () => this.syncCurrent(task));
    if (!delivered) throw new Error("对方已离线，请稍后重新同步");
  }

  private startSync(task: SyncTask) {
    this.syncTask = task;
    this.emitSync({ phase: task.direction === "sending" ? "offered" : "incoming", request: task.request });
    this.armSync(task);
  }

  private armSync(task: SyncTask) {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      if (this.syncTask !== task) return;
      const error = "同步请求已超时，请重新发起";
      if (this.task?.sync === task) this.fail(error, true);
      else this.finishSync(task, error);
    }, TRANSFER_TIMEOUT_MS);
  }

  async requestSync(request: VideoSyncRequest): Promise<void> {
    if (this.busy()) throw new Error("请先完成当前视频操作");
    if (!validSyncRequest(request)) throw new Error("同步请求无效");
    const context = this.options.context();
    if (!context) throw new Error("请等待对方上线并建立加密连接");
    // Capture the values at the user's explicit sync action.
    const task: SyncTask = { attemptId: generateMessageId(), request: JSON.parse(JSON.stringify(request)),
      context: { ...context }, generation: this.generation, direction: "sending" };
    this.startSync(task);
    try { await this.sendSync(task, "sync_offer"); }
    catch (cause) { this.finishSync(task, message(cause)); }
  }

  async acceptSync(apply: ApplySync): Promise<void> {
    const task = this.syncTask;
    if (!task || task.direction !== "receiving" || this.state.sync?.phase !== "incoming") return;
    if (!this.syncCurrent(task)) { this.finishSync(task, "连接已变更，请重新同步"); return; }
    task.apply = apply;
    await this.applySync(task, true);
  }

  private async applySync(task: SyncTask, canRequestCopy: boolean) {
    if (!this.syncCurrent(task) || !task.apply) return;
    this.emitSync({ phase: "applying", request: task.request });
    try {
      const result = await task.apply(task.request, () => this.syncCurrent(task));
      if (!this.syncCurrent(task)) return;
      if (result === "missing") {
        if (!canRequestCopy || task.request.kind !== "playback") throw new Error("无法读取同步视频");
        this.emitSync({ phase: "waiting-video", request: task.request });
        this.armSync(task);
        await this.sendSync(task, "sync_need_video");
        return;
      }
      if (task.request.kind === "playback") task.pendingPlayback = { sequence: 0, remote: task.request };
      await this.sendSync(task, "sync_accepted");
      this.finishSync(task);
    } catch (cause) {
      const error = message(cause);
      try { await this.sendSync(task, "sync_rejected", error.slice(0, 160)); } catch { /* Locally report the original failure. */ }
      this.finishSync(task, error);
    }
  }

  async rejectSync(): Promise<void> {
    const task = this.syncTask;
    if (!task || this.state.sync?.phase === "applying") return;
    try { await this.sendSync(task, "sync_rejected", "对方拒绝或取消了同步请求"); }
    catch { /* The local dismissal still takes effect after disconnection. */ }
    if (this.task?.sync === task) { this.fail("同步请求已取消", true); return; }
    this.finishSync(task, "同步请求已取消");
  }

  private async resendSyncVideo(sync: SyncTask) {
    if (sync.request.kind !== "playback" || sync.resending) return;
    sync.resending = true;
    try {
      const { id, sha256 } = sync.request.video;
      const storageGeneration = await this.captureStorageGeneration(sync.generation);
      if (storageGeneration === undefined || !this.syncCurrent(sync)) return;
      const items = await listVideos(this.options.scope);
      const video = items.find(item => item.id === id && item.sha256 === sha256);
      const blob = video ? await readVideo(this.options.scope, id) : undefined;
      if (!this.syncCurrent(sync)) return;
      if (!video || !blob) throw new Error("发起方的本地视频已移除");
      if (!await this.checkStorageGeneration(storageGeneration, sync.generation) || !this.syncCurrent(sync)) return;
      const attemptId = generateMessageId();
      const { name, size } = video;
      const metadata = { id, sha256, name, size };
      const task = this.startOffer(metadata, blob, attemptId, sync.context, storageGeneration, sync);
      await this.send(task, { kind: "offer", attemptId, video: metadata, syncAttemptId: sync.attemptId });
    } catch (cause) {
      const error = message(cause);
      try { await this.sendSync(sync, "sync_rejected", error.slice(0, 160)); } catch { /* The other side will time out. */ }
      if (this.task?.sync === sync) this.fail(error, true);
      else this.finishSync(sync, error);
    }
  }

  private current(task: Task): boolean {
    const context = this.options.context();
    return this.task === task && task.generation === this.generation && context?.peerId === task.context.peerId &&
      context.key === task.context.key && context.keyEpoch === task.context.keyEpoch;
  }

  private arm(task: Task) {
    if (task.batch) this.armBatch(task.batch);
    if (task.sync && this.syncTask === task.sync) this.armSync(task.sync);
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
    this.releaseBatch(notify ? error : undefined);
    if (this.syncTask) this.finishSync(this.syncTask, error);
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
      this.preparing.abort?.abort();
      void releaseVideo(this.options.scope, this.preparing.id, this.preparing.attemptId).catch(() => {});
      this.preparing = null;
    }
  }

  reset() {
    this.clearPlayback();
    this.releaseBatch();
    if (this.syncTask) this.remember(this.syncTask.attemptId);
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
    this.syncTask = null;
    this.state = { ...this.state, sync: undefined };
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
    const activeGeneration = this.task?.storageGeneration ?? this.preparing?.storageGeneration ?? this.batch?.storageGeneration;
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
    return Boolean(this.batch || this.syncTask || this.task || this.preparing || this.state.phase === "preparing");
  }

  private batchCurrent(batch: BatchTask) {
    const context = this.options.context();
    return this.batch === batch && batch.generation === this.generation && context?.peerId === batch.context.peerId &&
      context.key === batch.context.key && context.keyEpoch === batch.context.keyEpoch;
  }

  private armBatch(batch: BatchTask) {
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = setTimeout(() => {
      if (this.batchCurrent(batch)) this.fail("批量视频传输超时，请重新上传", true);
    }, TRANSFER_TIMEOUT_MS);
  }

  private async sendBatch(batch: BatchTask, body: Body) {
    if (!this.batchCurrent(batch)) return;
    const encrypted = await encryptText(batch.context.key, JSON.stringify(body));
    if (!this.batchCurrent(batch)) return;
    const delivered = await this.options.send({ type: "video_packet", keyEpoch: batch.context.keyEpoch, ...encrypted },
      batch.context.peerId, () => this.batchCurrent(batch));
    if (!delivered && this.batchCurrent(batch)) throw new Error("对方已离线，请稍后重新上传");
  }

  private releaseBatch(notify?: string) {
    const batch = this.batch;
    if (!batch) return;
    if (notify && this.batchCurrent(batch)) {
      const { context } = batch;
      void encryptText(context.key, JSON.stringify({ kind: "batch_cancel", attemptId: batch.attemptId, reason: notify }))
        .then(encrypted => this.options.send({ type: "video_packet", keyEpoch: context.keyEpoch, ...encrypted }, context.peerId, () => {
          const live = this.options.context();
          return live?.key === context.key && live.peerId === context.peerId && live.keyEpoch === context.keyEpoch;
        })).catch(() => {});
    }
    this.batch = null;
    batch.abort.abort();
    batch.files = undefined;
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    this.remember(batch.attemptId);
    for (const video of batch.videos) {
      void releaseVideo(this.options.scope, video.id, batch.attemptId).catch(() => {});
    }
  }

  /** Offer one manifest, then encode and transfer each item before encoding the next. */
  async shareBatch(files: readonly File[], { compress = false } = {}): Promise<void> {
    if (files.length === 1) return this.share(files[0], { compress });
    if (this.busy()) throw new Error("请先完成当前视频操作");
    if (files.length < 2 || files.length > MAX_SAVED_VIDEOS) throw new Error(`每次请选择 2–${MAX_SAVED_VIDEOS} 个视频`);
    const context = this.options.context();
    if (!context) throw new Error("请等待对方上线并建立加密连接");
    const videos = files.map(file => ({ id: generateMessageId(), name: file.name, size: 0, sha256: "" }));
    const batch: BatchTask = { attemptId: generateMessageId(), context: { ...context }, generation: this.generation,
      direction: "sending", names: files.map(file => file.name), videos, files: [], index: 0, accepted: false, abort: new AbortController() };
    this.batch = batch;
    this.emit({ phase: "preparing", direction: "sending", name: files[0].name, progress: 0 });
    try {
      const storageGeneration = await this.captureStorageGeneration(batch.generation);
      if (storageGeneration === undefined || !this.batchCurrent(batch)) return;
      batch.storageGeneration = storageGeneration;
      const existing = await listVideos(this.options.scope);
      if (!this.batchCurrent(batch)) return;
      if (existing.length + files.length > MAX_SAVED_VIDEOS) throw new Error(`本房间最多保存 ${MAX_SAVED_VIDEOS} 个视频，请减少选择或先移除本机视频`);
      for (const video of batch.videos) {
        await reserveVideo(this.options.scope, video.id, batch.attemptId, storageGeneration);
        if (!this.batchCurrent(batch)) { await releaseVideo(this.options.scope, video.id, batch.attemptId); return; }
      }
      // Android pickers may revoke provider-backed files after the picker is
      // cleared or while waiting for consent. Snapshot all selected sources
      // before offering, but still encode and deliver only one video at a time.
      // File/Blob snapshots let the browser manage backing storage instead of
      // retaining an ArrayBuffer for every selected video.
      for (const file of files) {
        const buffer = await snapshotVideo(file, VIDEO_MAX_COMPRESSION_INPUT_BYTES);
        if (!this.batchCurrent(batch) || !batch.files) return;
        batch.files.push(createLocalVideoFile(file, buffer));
      }
      if (!this.batchCurrent(batch) || !await this.checkStorageGeneration(storageGeneration, batch.generation)) return;
      this.armBatch(batch);
      this.emit({ phase: "offered", direction: "sending", name: files[0].name, progress: 0 });
      await this.sendBatch(batch, { kind: "batch_offer", attemptId: batch.attemptId, videos: batch.videos });
    } catch (cause) {
      if (this.batch === batch) this.fail(message(cause), true);
    }
  }

  private async sendBatchVideo(batch: BatchTask) {
    if (!this.batchCurrent(batch) || batch.storageGeneration === undefined) return;
    let video = batch.videos[batch.index];
    if (!video.size) {
      const file = batch.files?.[batch.index];
      if (!batch.files || !file) throw new Error("无法读取待压缩的视频");
      this.emit({ phase: "compressing", direction: "sending", name: file.name, progress: 0 });
      // No longer retain raw snapshots for videos already being processed.
      batch.files[batch.index] = undefined;
      const result = await compressVideo(file, {
        signal: batch.abort.signal,
        onProgress: progress => { if (this.batchCurrent(batch)) this.emit({ phase: "compressing", direction: "sending", name: file.name, progress }); }
      });
      if (!this.batchCurrent(batch)) return;
      if (result.file.size > VIDEO_MAX_BYTES) throw new Error("压缩后仍超过 50 MiB，请先裁剪视频再上传");
      const buffer = await snapshotMp4(result.file);
      const blob = new Blob([buffer], { type: "video/mp4" });
      video = { id: video.id, name: video.name, size: blob.size, sha256: await sha256Base64Url(new Uint8Array(buffer)) };
      if (!this.batchCurrent(batch)) return;
      batch.videos[batch.index] = video;
      await saveVideo(this.options.scope, video, blob, batch.attemptId);
    }
    const blob = await readVideo(this.options.scope, video.id);
    if (!this.batchCurrent(batch)) return;
    if (!blob) throw new Error("待发送的视频已从本机移除");
    if (!await this.checkStorageGeneration(batch.storageGeneration, batch.generation)) return;
    const attemptId = generateMessageId();
    const task = this.startOffer(video, blob, attemptId, batch.context, batch.storageGeneration);
    task.batch = batch;
    this.armBatch(batch);
    await this.send(task, { kind: "offer", attemptId, video, batchAttemptId: batch.attemptId });
  }

  private async acceptBatch(batch: BatchTask) {
    if (!this.batchCurrent(batch) || batch.direction !== "receiving" || batch.accepted) return;
    batch.accepted = true;
    try {
      const generation = await this.captureStorageGeneration(batch.generation);
      if (generation === undefined || !this.batchCurrent(batch)) return;
      batch.storageGeneration = generation;
      for (const video of batch.videos) {
        await reserveVideo(this.options.scope, video.id, batch.attemptId, generation);
        if (!this.batchCurrent(batch)) { await releaseVideo(this.options.scope, video.id, batch.attemptId); return; }
      }
      this.armBatch(batch);
      this.emit({ phase: "transferring", direction: "receiving", name: batch.names[0], progress: 0 });
      await this.sendBatch(batch, { kind: "batch_accept", attemptId: batch.attemptId });
    } catch (cause) {
      if (this.batch === batch) this.fail(message(cause), true);
    }
  }

  async share(file: File, { compress = false } = {}): Promise<void> {
    if (this.busy()) return;
    const generation = this.generation;
    const context = this.options.context();
    if (!context) { this.emit({ phase: "error", progress: 0, error: "请等待对方上线并建立加密连接" }); return; }
    const id = generateMessageId(), attemptId = generateMessageId();
    const abort = compress ? new AbortController() : undefined;
    this.preparing = { id, attemptId, abort };
    this.emit({ phase: compress ? "compressing" : "preparing", direction: "sending", name: file.name, progress: 0 });
    try {
      // Read the picker-backed file immediately, once. Saving or later slicing the
      // original File can lose access after picker reset, cloud eviction or edits.
      let [buffer, storageGeneration] = await Promise.all([
        snapshotVideo(file, compress ? VIDEO_MAX_COMPRESSION_INPUT_BYTES : VIDEO_MAX_BYTES),
        this.captureStorageGeneration(generation)
      ]);
      if (storageGeneration === undefined) return;
      if (generation !== this.generation) return;
      this.preparing!.storageGeneration = storageGeneration;
      if (abort) {
        const snapshot = createLocalVideoFile(file, buffer);
        const result = await compressVideo(snapshot, {
          signal: abort.signal,
          onProgress: progress => {
            if (generation === this.generation) this.emit({ phase: "compressing", direction: "sending", name: file.name, progress });
          }
        });
        if (generation !== this.generation) return;
        if (result.file.size > VIDEO_MAX_BYTES) throw new Error("压缩后仍超过 50 MiB，请先裁剪视频再上传");
        if (result.compressed) buffer = await snapshotMp4(result.file);
        if (generation !== this.generation) return;
        this.emit({ phase: "preparing", direction: "sending", name: file.name, progress: 0 });
      }
      checkMp4Header(buffer);
      const blob = new Blob([buffer], { type: "video/mp4" });
      await reserveVideo(this.options.scope, id, attemptId, storageGeneration);
      if (generation !== this.generation) { await releaseVideo(this.options.scope, id, attemptId); return; }
      const sha256 = await sha256Base64Url(new Uint8Array(buffer));
      if (generation !== this.generation) return;
      const video = { id, name: file.name, size: blob.size, sha256 };
      await saveVideo(this.options.scope, video, blob, attemptId);
      if (generation !== this.generation) return;
      if (!await this.checkStorageGeneration(storageGeneration, generation)) return;
      this.preparing = null;
      const task = this.startOffer(video, blob, attemptId, context, storageGeneration);
      await this.send(task, { kind: "offer", attemptId, video });
    } catch (cause) {
      if (generation === this.generation) this.fail(message(cause), true);
    } finally {
      if (this.preparing?.attemptId === attemptId) this.releasePreparing();
    }
  }

  private startOffer(video: Video, blob: Blob, attemptId: string, context: Context, storageGeneration: number, sync?: SyncTask) {
    const live = this.options.context();
    if (live?.key !== context.key || live.peerId !== context.peerId || live.keyEpoch !== context.keyEpoch) throw new Error("连接已变更，视频已保存在本机");
    const task: Task = { video, blob, attemptId, context, direction: "sending", chunks: [], next: 0, accepted: false, generation: this.generation, storageGeneration, reservationOwner: generateMessageId(), sync };
    this.task = task;
    this.arm(task);
    this.emit({ phase: "offered", direction: "sending", name: video.name, progress: 0 });
    return task;
  }

  async accept(): Promise<void> {
    if (!this.task && this.batch?.direction === "receiving" && !this.batch.accepted) return this.acceptBatch(this.batch);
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

  private async sendChunks(task: Task) {
    const { blob } = task;
    if (task.sent === undefined || !blob || !this.current(task)) return;
    const total = Math.ceil(task.video.size / VIDEO_CHUNK_BYTES);
    if (task.next === total) {
      await this.send(task, { kind: "done", id: task.video.id, attemptId: task.attemptId });
      return;
    }
    // This runs on the ordered receive queue, so accept/ack cannot interleave writes.
    while (this.current(task) && task.sent < Math.min(total, task.next + VIDEO_CHUNK_WINDOW)) {
      const index = task.sent;
      const start = index * VIDEO_CHUNK_BYTES;
      const bytes = new Uint8Array(await blob.slice(start, start + VIDEO_CHUNK_BYTES).arrayBuffer());
      if (!this.current(task)) return;
      await this.send(task, { kind: "chunk", id: task.video.id, attemptId: task.attemptId, index, data: bytesToBase64Url(bytes) });
      task.sent++;
    }
  }

  private async handleBatch(body: Body, context: Context): Promise<boolean> {
    if (body.kind === "batch_offer") {
      if (!Array.isArray(body.videos) || body.videos.length < 2 || body.videos.length > MAX_SAVED_VIDEOS ||
        !body.videos.every(video => typeof video.id === "string" && typeof video.name === "string" && video.name.length > 0) ||
        new Set(body.videos.map(video => video.id)).size !== body.videos.length) {
        throw new Error("批量视频列表无效");
      }
      if ((this.seen.get(body.attemptId) ?? 0) > Date.now() || this.batch?.attemptId === body.attemptId) return true;
      if (this.busy()) {
        const generation = this.generation;
        const encrypted = await encryptText(context.key, JSON.stringify({ kind: "batch_cancel", attemptId: body.attemptId, reason: "对方正在进行视频操作，请稍后重试" }));
        await this.options.send({ type: "video_packet", keyEpoch: context.keyEpoch, ...encrypted }, context.peerId, () => {
          const live = this.options.context();
          return this.generation === generation && live?.key === context.key && live.peerId === context.peerId && live.keyEpoch === context.keyEpoch;
        });
        this.remember(body.attemptId);
        return true;
      }
      const batch: BatchTask = { attemptId: body.attemptId, context: { ...context }, generation: this.generation,
        direction: "receiving", videos: body.videos.map(({ id, name, size, sha256 }) => ({ id, name, size, sha256 })),
        names: body.videos.map(video => video.name), index: 0, accepted: false, abort: new AbortController() };
      this.batch = batch;
      this.armBatch(batch);
      this.emit({ phase: "incoming", direction: "receiving", name: batch.names[0], progress: 0 });
      return true;
    }
    if (body.kind !== "batch_accept" && body.kind !== "batch_cancel") return false;
    const batch = this.batch;
    if (!batch || !this.batchCurrent(batch) || body.attemptId !== batch.attemptId) return true;
    if (body.kind === "batch_cancel") {
      this.fail(typeof body.reason === "string" ? body.reason.slice(0, 160) : "对方取消了批量视频传输");
    } else if (batch.direction === "sending" && !batch.accepted) {
      batch.accepted = true;
      this.startBatchVideo(batch);
    }
    return true;
  }

  private startBatchVideo(batch: BatchTask) {
    // Encoding can take a while; keep the receive queue available for cancellation.
    void this.sendBatchVideo(batch).catch(cause => {
      if (this.batch === batch) this.fail(message(cause), true);
    });
  }

  private async handle(body: Body, context: Context) {
    if (this.handlePlayback(body)) return;
    if (await this.handleBatch(body, context)) return;
    if (body.kind === "sync_offer") {
      if (!validSyncRequest(body.request)) return;
      if ((this.seen.get(body.attemptId) ?? 0) > Date.now() || this.syncTask?.attemptId === body.attemptId) return;
      if (this.busy()) {
        const encrypted = await encryptText(context.key, JSON.stringify({ kind: "sync_rejected", attemptId: body.attemptId, reason: "对方正在进行视频操作，请稍后重试" }));
        const generation = this.generation;
        await this.options.send({ type: "video_packet", keyEpoch: context.keyEpoch, ...encrypted }, context.peerId, () => {
          const live = this.options.context();
          return generation === this.generation && live?.key === context.key && live.peerId === context.peerId && live.keyEpoch === context.keyEpoch;
        });
        this.remember(body.attemptId);
        return;
      }
      this.startSync({ attemptId: body.attemptId, request: body.request, context: { ...context }, generation: this.generation, direction: "receiving" });
      return;
    }
    if (body.kind === "sync_need_video" || body.kind === "sync_accepted" || body.kind === "sync_rejected") {
      const sync = this.syncTask;
      if (!sync || !this.syncCurrent(sync) || sync.attemptId !== body.attemptId) return;
      if (body.kind === "sync_rejected") {
        const error = typeof body.reason === "string" ? body.reason.slice(0, 160) : "对方拒绝了同步请求";
        if (this.task?.sync === sync) this.fail(error);
        else this.finishSync(sync, error);
      } else if (sync.direction === "sending") {
        if (body.kind === "sync_accepted") this.finishSync(sync);
        else await this.resendSyncVideo(sync);
      }
      return;
    }
    if (body.kind === "offer") {
      if (!validVideo(body.video)) throw new Error("视频文件详情无效");
      if ((this.seen.get(body.attemptId) ?? 0) > Date.now()) return;
      if (this.task?.attemptId === body.attemptId) return;
      const sync = this.syncTask;
      const batch = this.batch;
      const expectedBatchVideo = batch?.videos[batch.index];
      const batchMatch = batch && this.batchCurrent(batch) && batch.direction === "receiving" && batch.accepted && !this.task &&
        body.batchAttemptId === batch.attemptId && body.video.id === expectedBatchVideo?.id &&
        body.video.name === expectedBatchVideo.name;
      const syncMatch = sync && this.syncCurrent(sync) && sync.direction === "receiving" &&
        this.state.sync?.phase === "waiting-video" && !this.task && body.syncAttemptId === sync.attemptId &&
        sync.request.kind === "playback" && body.video.id === sync.request.video.id && body.video.sha256 === sync.request.video.sha256;
      if (!batchMatch && !syncMatch && (this.busy() || body.syncAttemptId !== undefined || body.batchAttemptId !== undefined)) {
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
      if (storageGeneration === undefined || (batchMatch ? !this.batchCurrent(batch) : syncMatch ? !this.syncCurrent(sync) : this.busy())) return;
      const { id, name, size, sha256 } = body.video;
      const task: Task = { video: { id, name, size, sha256 }, attemptId: body.attemptId, context, direction: "receiving", chunks: [], next: 0, accepted: false, generation: this.generation, storageGeneration, reservationOwner: batchMatch ? batch.attemptId : generateMessageId(), sync: syncMatch ? sync : undefined, batch: batchMatch ? batch : undefined };
      this.task = task;
      this.arm(task);
      this.emit({phase:"incoming",direction:"receiving",name:task.video.name,progress:0});
      if (batchMatch) await this.accept();
      return;
    }
    const task = this.task;
    if (!task || !this.current(task) || body.attemptId !== task.attemptId || body.id !== task.video.id) return;
    this.arm(task);
    if (body.kind === "cancel") { this.fail(typeof body.reason === "string" ? body.reason.slice(0,160) : "对方取消了视频分享"); return; }
    if (body.kind === "accept" && task.direction === "sending" && !task.accepted) {
      task.accepted = true;
      task.sent = 0;
      this.emit({phase:"transferring",direction:"sending",name:task.video.name,progress:0});
      await this.sendChunks(task);
    } else if (body.kind === "ack" && task.sent !== undefined) {
      if (!Number.isSafeInteger(body.next) || body.next !== task.next + 1 ||
        body.next > task.sent) return;
      task.next = body.next;
      this.emit({phase:"transferring",direction:"sending",name:task.video.name,progress:Math.min(1,task.next * VIDEO_CHUNK_BYTES/task.video.size)});
      await this.sendChunks(task);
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
    if (task.batch && this.batchCurrent(task.batch)) {
      const batch = task.batch;
      batch.index++;
      if (batch.index < batch.videos.length) {
        this.emit({ phase: "transferring", direction: task.direction, name: batch.names[batch.index], progress: 0 });
        if (task.direction === "sending") this.startBatchVideo(batch);
        else this.armBatch(batch);
        return;
      }
      this.releaseBatch();
    }
    this.emit({phase:"complete",direction:task.direction,name:task.video.name,progress:1});
    if (task.sync) {
      this.armSync(task.sync);
      if (task.direction === "receiving") void this.applySync(task.sync, false);
    }
  }
}
