import { useEffect, useState } from 'react';
import { readVideo, type VideoScope } from './video-storage';

export function VideoCover({ scope, id }: { scope: VideoScope; id: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let active = true;
    let source: string | undefined;
    let releaseDecoder: (() => void) | undefined;
    void readVideo(scope, id).then(blob => {
      if (!active || !blob) return;
      const video = document.createElement('video');
      const videoUrl = URL.createObjectURL(blob);
      const release = releaseDecoder = () => {
        releaseDecoder = undefined;
        video.onloadeddata = video.onerror = null;
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(videoUrl);
      };
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.onloadeddata = () => {
        try {
          if (!active || !video.videoWidth || !video.videoHeight) return;
          const canvas = document.createElement('canvas');
          const scale = Math.min(1, 480 / video.videoWidth);
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          const context = canvas.getContext('2d');
          if (!context) return;
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          canvas.toBlob(image => {
            if (active && image) setUrl(source = URL.createObjectURL(image));
          }, 'image/jpeg', 0.82);
        } catch { /* Keep the placeholder if this browser cannot draw the frame. */ }
        finally {
          release();
        }
      };
      video.onerror = release;
      video.src = videoUrl;
    }).catch(() => { /* Keep the placeholder for unreadable videos. */ });
    return () => {
      active = false;
      if (source) URL.revokeObjectURL(source);
      releaseDecoder?.();
    };
  }, [scope.roomId, scope.sessionId, id]);
  return <span className="video-cover" aria-hidden="true">
    {!url && <span>▶</span>}
    {url && <img src={url} alt="" />}
  </span>;
}
