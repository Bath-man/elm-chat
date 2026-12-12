import { afterEach, describe, expect, it, vi } from "vitest";
import { canCompressVideo, compressVideo, compressionDimensions } from "../apps/web/src/video-compression";

afterEach(() => vi.unstubAllGlobals());

describe("optional local video compression", () => {
  it("keeps the original on unsupported browsers", async () => {
    vi.stubGlobal("MediaRecorder", undefined);
    const file = new File([new Uint8Array(100)], "video.mp4");
    expect(canCompressVideo()).toBe(false);
    expect(await compressVideo(file)).toEqual({ file, compressed: false });
  });

  it("honors cancellation even before browser capability detection", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(compressVideo(new File([], "video.mp4"), { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("limits landscape and portrait resolution, preserves proportions and never upscales", () => {
    expect(compressionDimensions(1920, 1080)).toEqual({ width: 1280, height: 720 });
    expect(compressionDimensions(1080, 1920)).toEqual({ width: 720, height: 1280 });
    expect(compressionDimensions(320, 240)).toEqual({ width: 320, height: 240 });
  });

  function browser({ saving = true, invalid = false, frames = true } = {}) {
    const audio = { stop: vi.fn() }, videoTrack = { stop: vi.fn() };
    const added: unknown[] = [];
    const source = { getAudioTracks: () => [audio], getTracks: () => [audio, videoTrack] };
    const output = { addTrack: (track: unknown) => added.push(track), getTracks: () => [videoTrack, audio] };
    class Video {
      muted = false; playsInline = false; preload = "";
      duration = 1; currentTime = 0; videoWidth = 1920; videoHeight = 1080;
      onloadeddata?: () => void; onended?: () => void;
      frame?: FrameRequestCallback | VideoFrameRequestCallback;
      set src(_value: string) { queueMicrotask(() => this.onloadeddata?.()); }
      captureStream() { return source; }
      requestVideoFrameCallback(callback: VideoFrameRequestCallback) { this.frame = callback; return 1; }
      cancelVideoFrameCallback = vi.fn();
      play() {
        queueMicrotask(() => {
          if (frames) this.frame?.(0, { mediaTime: 0.95 } as VideoFrameCallbackMetadata);
          this.onended?.();
        });
        return Promise.resolve();
      }
      pause = vi.fn(); removeAttribute = vi.fn(); load = vi.fn();
    }
    class Canvas {
      width = 0; height = 0;
      getContext() { return { drawImage: vi.fn() }; }
      captureStream() { return output; }
    }
    class Recorder {
      static isTypeSupported = () => true;
      state = "inactive";
      ondataavailable?: (event: { data: Blob }) => void;
      onstop?: () => void;
      start() { this.state = "recording"; }
      stop() {
        this.state = "inactive";
        const bytes = new Uint8Array(saving ? 20 : 120);
        if (!invalid) bytes.set([102, 116, 121, 112], 4);
        this.ondataavailable?.({ data: new Blob([bytes]) });
        this.onstop?.();
      }
    }
    const instance = new Video();
    const revoke = vi.fn();
    vi.stubGlobal("HTMLVideoElement", Video);
    vi.stubGlobal("HTMLCanvasElement", Canvas);
    vi.stubGlobal("MediaRecorder", Recorder);
    vi.stubGlobal("document", { createElement: (tag: string) => tag === "video" ? instance : new Canvas() });
    vi.stubGlobal("URL", { createObjectURL: () => "blob:test", revokeObjectURL: revoke });
    return { audio, added, revoke, instance };
  }

  it("keeps audio, produces a smaller valid MP4 and releases media resources", async () => {
    const env = browser();
    const file = new File([new Uint8Array(100)], "movie.mp4");
    const progress = vi.fn();
    const result = await compressVideo(file, { onProgress: progress });
    expect(result.compressed).toBe(true);
    expect(result.file.size).toBe(20);
    expect(result.file.type).toBe("video/mp4");
    expect(env.added).toEqual([env.audio]);
    expect(env.audio.stop).toHaveBeenCalled();
    expect(env.revoke).toHaveBeenCalledWith("blob:test");
    expect(env.instance.pause).toHaveBeenCalled();
    expect(progress).toHaveBeenLastCalledWith(1);
  });

  it("keeps the original when encoding would increase file size", async () => {
    browser({ saving: false });
    const file = new File([new Uint8Array(100)], "movie.mp4");
    expect(await compressVideo(file)).toEqual({ file, compressed: false });
  });

  it("rejects invalid MP4 output and releases media resources", async () => {
    const env = browser({ invalid: true });
    await expect(compressVideo(new File([new Uint8Array(100)], "movie.mp4"))).rejects.toThrow("无法输出 MP4");
    expect(env.revoke).toHaveBeenCalled();
    expect(env.audio.stop).toHaveBeenCalled();
  });

  it("does not return a frozen video when the browser stops presenting frames", async () => {
    browser({ frames: false });
    const file = new File([new Uint8Array(100)], "movie.mp4");
    await expect(compressVideo(file)).rejects.toThrow("保持页面在前台");
  });

  it("stops encoding and releases resources when cancelled during playback", async () => {
    const env = browser();
    const controller = new AbortController();
    await expect(compressVideo(new File([new Uint8Array(100)], "movie.mp4"), {
      signal: controller.signal,
      onProgress: () => controller.abort()
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(env.revoke).toHaveBeenCalled();
    expect(env.audio.stop).toHaveBeenCalled();
    expect(env.instance.pause).toHaveBeenCalled();
  });
});
