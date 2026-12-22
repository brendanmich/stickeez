// Scans the Mac's QR code with the camera, inside the app (plan §5.1): the Camera app would open
// the code in Safari, which on iOS has separate storage from the Home Screen app.
import jsQR from 'jsqr';
import { useEffect, useRef, useState } from 'react';
import { PAIRING_QR_PREFIX } from '@stickeez/crypto';

export function Scanner({ onCode }: { onCode: (text: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string>();
  const report = useRef(onCode);
  report.current = onCode;

  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let done = false;
    let cancelled = false;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    navigator.mediaDevices
      ?.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      .then((s) => {
        // Unmounted while the camera prompt was up: turn the camera straight off again.
        if (cancelled || !video.current) return s.getTracks().forEach((t) => t.stop());
        stream = s;
        video.current.srcObject = s;
        void video.current.play();
        timer = setInterval(() => {
          const v = video.current;
          if (done || !v || !ctx || v.readyState < 2 || !v.videoWidth) return;
          canvas.width = v.videoWidth;
          canvas.height = v.videoHeight;
          ctx.drawImage(v, 0, 0);
          const found = jsQR(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
          if (found?.data.startsWith(PAIRING_QR_PREFIX)) {
            done = true;
            report.current(found.data);
          }
        }, 250);
      })
      .catch(() => setError('The camera isn’t available. Allow camera access for Stickeez, or type the code instead.'));
    if (!navigator.mediaDevices) setError('This browser can’t use the camera here. Type the code instead.');
    return () => {
      cancelled = true;
      clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return error ? <p className="error">{error}</p> : <video ref={video} className="scanner" playsInline muted />;
}
