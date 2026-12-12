import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canCompressVideo, compressVideo } from "../apps/web/src/video-compression";

const media = vi.hoisted(() => ({
  init: vi.fn<typeof import("mediabunny").Conversion.init>(),
  dispose: vi.fn(),
  getPrimaryVideoTrack: vi.fn(),
  buffer: null as ArrayBuffer | null
}));

vi.mock("mediabunny", () => ({
  ALL_FORMATS: [],
  Input: class {
    getPrimaryVideoTrack = media.getPrimaryVideoTrack;
    dispose = media.dispose;
  },
  BlobSource: class {},
  BufferTarget: class { get buffer() { return media.buffer; } },
  Output: class {},
  Mp4OutputFormat: class {},
  Conversion: { init: media.init }
}));

function track(width: number, height: number) {
  return { getDisplayWidth: async () => width, getDisplayHeight: async () => height };
}

function fakeConversion(outputBytes: number | null = 20) {
  const conversion = {
    isValid: true,
    onProgress: undefined as ((progress: number) => void) | undefined,
    cancel: vi.fn(async () => {}),
    execute: vi.fn(async () => {
      conversion.onProgress?.(0.5);
      media.buffer = outputBytes === null ? null : new ArrayBuffer(outputBytes);
    })
  };
  media.init.mockResolvedValue(conversion as unknown as Awaited<ReturnType<typeof media.init>>);
  return conversion;
}

const movie = () => new File([new Uint8Array(100)], "movie.mp4", { type: "video/mp4", lastModified: 10 });

beforeEach(() => {
  vi.resetAllMocks();
  media.buffer = null;
  media.getPrimaryVideoTrack.mockResolvedValue(track(1920, 1080));
  vi.stubGlobal("VideoDecoder", class {});
  vi.stubGlobal("VideoEncoder", class {});
});
afterEach(() => vi.unstubAllGlobals());

describe("WebCodecs video compression", () => {
  it("reports unsupported browsers instead of silently uploading without compression", async () => {
    vi.stubGlobal("VideoEncoder", undefined);
    expect(canCompressVideo()).toBe(false);
    await expect(compressVideo(movie())).rejects.toThrow("不支持高效视频压缩");
    expect(media.init).not.toHaveBeenCalled();
  });

  it("honors cancellation before checking browser capability", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(compressVideo(movie(), { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(media.init).not.toHaveBeenCalled();
  });

  it.each([
    [1920, 1080, 1280, 720],
    [1080, 1920, 720, 1280],
    [320, 240, 320, 240]
  ])("encodes %ix%i at %ix%i without requiring hardware codecs", async (width, height, outWidth, outHeight) => {
    media.getPrimaryVideoTrack.mockResolvedValue(track(width, height));
    fakeConversion();
    const onProgress = vi.fn();
    const { file, compressed } = await compressVideo(movie(), { onProgress });
    expect(media.init).toHaveBeenCalledWith(expect.objectContaining({
      video: {
        codec: "avc", width: outWidth, height: outHeight, fit: "contain", bitrate: 1_500_000,
        hardwareAcceleration: "no-preference", forceTranscode: true
      },
      audio: { codec: "aac", bitrate: 96_000 }
    }));
    expect(compressed).toBe(true);
    expect(file).toMatchObject({ name: "movie.mp4", type: "video/mp4", size: 20, lastModified: 10 });
    expect(onProgress).toHaveBeenNthCalledWith(1, 0.5);
    expect(onProgress).toHaveBeenLastCalledWith(1);
    expect(media.dispose).toHaveBeenCalledOnce();
  });

  it("keeps a smaller MP4 but uses the converted MP4 for other input formats", async () => {
    fakeConversion(120);
    const mp4 = movie();
    expect(await compressVideo(mp4)).toEqual({ file: mp4, compressed: false });
    const webm = new File([new Uint8Array(100)], "clip.webm", { type: "video/webm" });
    expect(await compressVideo(webm)).toMatchObject({
      compressed: true, file: { name: "clip.mp4", type: "video/mp4", size: 120 }
    });
  });

  it("rejects empty output and disposes the media input", async () => {
    fakeConversion(null);
    await expect(compressVideo(movie())).rejects.toThrow("没有产生有效文件");
    expect(media.dispose).toHaveBeenCalledOnce();
  });

  it("disposes the input when no video track is available", async () => {
    media.getPrimaryVideoTrack.mockResolvedValue(null);
    await expect(compressVideo(movie())).rejects.toThrow("无法识别视频轨道");
    expect(media.init).not.toHaveBeenCalled();
    expect(media.dispose).toHaveBeenCalledOnce();
  });

  it("does not start encoding if cancelled during conversion initialization", async () => {
    const controller = new AbortController();
    const conversion = fakeConversion();
    media.init.mockImplementationOnce(async () => {
      controller.abort();
      return conversion as unknown as Awaited<ReturnType<typeof media.init>>;
    });
    await expect(compressVideo(movie(), { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(conversion.execute).not.toHaveBeenCalled();
    expect(media.dispose).toHaveBeenCalledOnce();
  });

  it("cancels conversion and disposes the input when interrupted during encoding", async () => {
    const controller = new AbortController();
    const conversion = fakeConversion();
    await expect(compressVideo(movie(), {
      signal: controller.signal,
      onProgress: () => controller.abort()
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(conversion.cancel).toHaveBeenCalledOnce();
    expect(media.dispose).toHaveBeenCalledOnce();
  });
});
