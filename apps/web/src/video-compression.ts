export type VideoCompressionResult = { file: File; compressed: boolean };

export function canCompressVideo(): boolean {
  return typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined';
}

/** Re-encode through WebCodecs (hardware accelerated where the browser supports it). */
export async function compressVideo(file: File, options: {
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
} = {}): Promise<VideoCompressionResult> {
  options.signal?.throwIfAborted();
  if (!canCompressVideo()) throw new Error('此浏览器不支持高效视频压缩，请使用最新版 Chrome 或 Edge');
  const { ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input, Mp4OutputFormat, Output, Quality } = await import('mediabunny');
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  const videoTrack = await input.getPrimaryVideoTrack();
  if (!videoTrack) throw new Error('无法识别视频轨道');
  const [width, height] = await Promise.all([videoTrack.getDisplayWidth(), videoTrack.getDisplayHeight()]);
  const scale = Math.min(1, 1280 / Math.max(width, height));
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const conversion = await Conversion.init({
    input, output,
    video: {
      codec: 'avc', width: Math.max(2, Math.floor(width * scale / 2) * 2),
      height: Math.max(2, Math.floor(height * scale / 2) * 2),
      quality: new Quality({ bitrate: 1_500_000 }), hardwareAcceleration: 'prefer-hardware', forceTranscode: true
    },
    audio: { codec: 'aac', quality: new Quality({ bitrate: 96_000 }) }
  });
  if (!conversion.isValid) throw new Error('此视频格式无法压缩，请确认浏览器支持该视频编码');
  const abort = () => conversion.cancel();
  options.signal?.addEventListener('abort', abort, { once: true });
  conversion.onProgress = progress => options.onProgress?.(Math.max(0, Math.min(0.99, progress)));
  try {
    await conversion.execute();
    options.signal?.throwIfAborted();
    const buffer = target.buffer;
    if (!buffer?.byteLength) throw new Error('视频压缩没有产生有效文件');
    const blob = new Blob([buffer], { type: 'video/mp4' });
    // Keep an existing MP4 when it is already smaller than the target encode.
    if (blob.size >= file.size && (file.type === 'video/mp4' || file.name.toLowerCase().endsWith('.mp4'))) {
      return { file, compressed: false };
    }
    options.onProgress?.(1);
    return { file: new File([blob], file.name.replace(/\.[^.]+$/, '') + '.mp4', { type: 'video/mp4', lastModified: file.lastModified }), compressed: true };
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('已取消压缩', 'AbortError');
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', abort);
    input.dispose();
  }
}
