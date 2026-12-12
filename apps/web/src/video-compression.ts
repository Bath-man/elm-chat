/** Optional local re-encoding. No media leaves the browser during this step. */
const MP4_TYPES = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4"];
type CapturableVideo = HTMLVideoElement & { captureStream(): MediaStream };
export type VideoCompressionResult = { file: File; compressed: boolean };

export function canCompressVideo(): boolean {
  return typeof MediaRecorder !== "undefined" && typeof HTMLVideoElement !== "undefined" &&
    "captureStream" in HTMLVideoElement.prototype && "requestVideoFrameCallback" in HTMLVideoElement.prototype &&
    typeof HTMLCanvasElement !== "undefined" &&
    "captureStream" in HTMLCanvasElement.prototype && MP4_TYPES.some(type => MediaRecorder.isTypeSupported(type));
}

/** Preserve aspect ratio and avoid enlarging already small sources. */
export function compressionDimensions(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, 1280 / Math.max(width, height));
  return { width: Math.max(2, Math.floor(width * scale / 2) * 2), height: Math.max(2, Math.floor(height * scale / 2) * 2) };
}

/**
 * Browser encoding takes about the video's duration, and reduces quality to 720p / 1.5 Mbps.
 * Unsupported browsers and outputs that do not save space keep the original file.
 * The caller must expose cancellation and must not automatically retry after an encoding error.
 */
export async function compressVideo(file: File, options: {
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
} = {}): Promise<VideoCompressionResult> {
  options.signal?.throwIfAborted();
  if (!canCompressVideo()) return { file, compressed: false };
  const video = document.createElement("video") as CapturableVideo;
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const url = URL.createObjectURL(file);
  let source: MediaStream | undefined;
  let output: MediaStream | undefined;
  let recorder: MediaRecorder | undefined;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<VideoCompressionResult>((resolve, reject) => {
      let settled = false;
      const finish = (result?: VideoCompressionResult, error?: unknown) => {
        if (settled) return;
        settled = true;
        error ? reject(error) : resolve(result!);
      };
      abort = () => finish(undefined, options.signal?.reason ?? new DOMException("已取消压缩", "AbortError"));
      options.signal?.addEventListener("abort", abort, { once: true });
      video.onerror = () => finish(undefined, new Error("无法解码视频，请使用原视频分享"));
      timer = setTimeout(() => finish(undefined, new Error("读取视频超时，请使用原视频分享")), 15_000);
      video.onloadeddata = () => {
        video.onloadeddata = null;
        if (settled) return;
        if (!Number.isFinite(video.duration) || video.duration <= 0 || !video.videoWidth || !video.videoHeight) {
          finish(undefined, new Error("无法读取视频时长，请使用原视频分享"));
          return;
        }
        try {
          const canvas = document.createElement("canvas");
          Object.assign(canvas, compressionDimensions(video.videoWidth, video.videoHeight));
          const context = canvas.getContext("2d");
          if (!context) throw new Error("浏览器不支持视频压缩，请使用原视频分享");
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          source = video.captureStream();
          output = canvas.captureStream(30);
          for (const track of source.getAudioTracks()) output.addTrack(track);
          recorder = new MediaRecorder(output, {
            mimeType: MP4_TYPES.find(type => MediaRecorder.isTypeSupported(type))!,
            videoBitsPerSecond: 1_500_000,
            audioBitsPerSecond: 96_000
          });
          const parts: Blob[] = [];
          let size = 0;
          recorder.ondataavailable = event => {
            if (settled) return;
            size += event.data.size;
            if (size >= file.size) {
              finish({ file, compressed: false });
              return;
            }
            parts.push(event.data);
          };
          recorder.onerror = () => finish(undefined, new Error("视频压缩失败，请使用原视频分享"));
          recorder.onstop = () => {
            if (settled) return;
            const blob = new Blob(parts, { type: "video/mp4" });
            if (!blob.size || blob.size >= file.size) {
              finish({ file, compressed: false });
              return;
            }
            // Keep the MP4-only transfer contract even when a recorder misreports support.
            void blob.slice(0, 12).arrayBuffer().then(header => {
              if (settled) return;
              if (header.byteLength < 12 || String.fromCharCode(...new Uint8Array(header, 4, 4)) !== "ftyp") {
                finish(undefined, new Error("浏览器无法输出 MP4，请使用原视频分享"));
                return;
              }
              options.onProgress?.(1);
              finish({ file: new File([blob], file.name.replace(/\.[^.]+$/, "") + ".mp4", { type: "video/mp4", lastModified: file.lastModified }), compressed: true });
            }, error => finish(undefined, error));
          };
          let lastFrameTime = 0;
          video.onended = () => {
            if (lastFrameTime < video.duration - 0.5) {
              finish(undefined, new Error("浏览器暂停了视频画面的处理，请保持页面在前台并重试"));
              return;
            }
            if (recorder?.state === "recording") recorder.stop();
          };
          const draw: VideoFrameRequestCallback = (_, metadata) => {
            if (settled) return;
            lastFrameTime = metadata.mediaTime;
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            options.onProgress?.(Math.min(0.99, metadata.mediaTime / video.duration));
            frame = video.requestVideoFrameCallback(draw);
          };
          clearTimeout(timer);
          timer = setTimeout(() => finish(undefined, new Error("视频压缩超时，请使用原视频分享")), video.duration * 1500 + 30_000);
          recorder.start(1000);
          frame = video.requestVideoFrameCallback(draw);
          void video.play().catch(error => finish(undefined, error));
        } catch (error) { finish(undefined, error); }
      };
      video.src = url;
    });
  } finally {
    if (abort) options.signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
    if (frame) video.cancelVideoFrameCallback(frame);
    if (recorder && recorder.state !== "inactive") recorder.stop();
    source?.getTracks().forEach(track => track.stop());
    output?.getTracks().forEach(track => track.stop());
    video.pause();
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}
