import type { Hub } from './hub';
import { download, fileName } from './files';

/** The formats to try. Safari before 18.4 only writes MP4. */
const FORMATS = [
  ['video/webm;codecs=vp9', 'webm'],
  ['video/webm', 'webm'],
  ['video/mp4', 'mp4']
] as const;
const BITS = 12_000_000;

/** Films the view of whatever page is open, until it is pressed again or the page closes. */
export function mountRecorder(hub: Hub, button: HTMLButtonElement) {
  const label = button.querySelector('span')!;
  let recorder: MediaRecorder | null = null;
  let clock = 0;

  const start = async () => {
    const page = hub.page;
    const canvas = page?.canvas?.();
    const format = typeof MediaRecorder === 'undefined' ? undefined : FORMATS.find(([type]) => MediaRecorder.isTypeSupported(type));
    if (!canvas || !format) return;
    const [mimeType, extension] = format;
    const name = fileName(hub.splat, hub.route, extension);
    const parts: Blob[] = [];
    const stream = canvas.captureStream(60);
    const mine = (recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: BITS }));
    recorder.ondataavailable = (e) => e.data.size && parts.push(e.data);
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      clearInterval(clock);
      recorder = null;
      button.classList.remove('on');
      label.textContent = 'Record';
      page?.recording?.(false);
      if (parts.length) download(new File(parts, name, { type: mimeType }));
    };
    // Another page takes the view away: keep what was filmed.
    stream.getVideoTracks()[0]?.addEventListener('ended', stop);
    button.classList.add('on');
    label.textContent = 'Stop 0:00';
    await page?.recording?.(true);
    // Someone may have pressed Stop or gone to another page while the page got ready.
    if (recorder !== mine) return;
    if (hub.page !== page) return stop();
    recorder.start(1000);
    const from = performance.now();
    const tick = () => {
      const seconds = Math.floor((performance.now() - from) / 1000);
      label.textContent = `Stop ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      if (hub.page !== page) stop();
    };
    tick();
    clock = window.setInterval(tick, 250);
  };
  const stop = () => {
    if (recorder?.state === 'recording') recorder.stop();
    // Nothing was filmed yet.
    else recorder?.onstop?.(new Event('stop'));
  };
  return {
    get on() {
      return recorder !== null;
    },
    toggle: () => (recorder ? stop() : start())
  };
}
