export type VideoCompressionResult = { file: File; compressed: boolean };

export function canCompressVideo(): boolean {
  return typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined';
}

/** Re-encode through WebCodecs, letting the browser choose hardware or software codecs. */
export async function compressVideo(file: File, options: {
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
} = {}): Promise<VideoCompressionResult> {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  if (!canCompressVideo()) throw new Error('此浏览器不支持高效视频压缩，请使用最新版 Chrome 或 Edge');
  const { ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input, Mp4OutputFormat, Output } = await import('mediabunny');
  signal?.throwIfAborted();
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new Error('无法识别视频轨道');
    const [width, height] = await Promise.all([videoTrack.getDisplayWidth(), videoTrack.getDisplayHeight()]);
    signal?.throwIfAborted();
    const scale = Math.min(1, 1280 / Math.max(width, height));
    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat(), target });
    const conversion = await Conversion.init({
      input, output,
      video: {
        codec: 'avc', width: Math.max(2, Math.floor(width * scale / 2) * 2),
        height: Math.max(2, Math.floor(height * scale / 2) * 2),
        fit: 'contain',
        bitrate: 1_500_000, hardwareAcceleration: 'no-preference', forceTranscode: true
      },
      audio: { codec: 'aac', bitrate: 96_000 }
    });
    signal?.throwIfAborted();
    if (!conversion.isValid) throw new Error('此视频格式无法压缩，请确认浏览器支持该视频编码');

    const abort = () => { void conversion.cancel().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    conversion.onProgress = progress => onProgress?.(Math.max(0, Math.min(0.99, progress)));
    try {
      await conversion.execute();
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    signal?.throwIfAborted();
    const buffer = target.buffer;
    if (!buffer?.byteLength) throw new Error('视频压缩没有产生有效文件');
    // Keep an existing MP4 when it is already smaller than the target encode.
    onProgress?.(1);
    if (buffer.byteLength >= file.size && (file.type === 'video/mp4' || file.name.toLowerCase().endsWith('.mp4'))) {
      return { file, compressed: false };
    }
    return { file: new File([buffer], file.name.replace(/\.[^.]+$/, '') + '.mp4', { type: 'video/mp4', lastModified: file.lastModified }), compressed: true };
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    input.dispose();
  }
}
