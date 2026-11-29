import { detectPreview } from './previews.js';
import { drawPdfThumbnail } from './pdf-preview.js';

function drawMediaFrame(url, kind, canvas, signal) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const video = kind === 'video';
    const media = document.createElement(video ? 'video' : 'img');
    const finish = drawn => {
      signal.removeEventListener('abort', stop);
      media.onload = media.onloadeddata = media.onerror = null;
      media.removeAttribute('src');
      if (video) media.load();
      resolve(drawn);
    };
    const stop = () => finish(false);
    const draw = () => {
      const width = video ? media.videoWidth : media.naturalWidth;
      const height = video ? media.videoHeight : media.naturalHeight;
      if (!width || !height) { stop(); return; }
      const scale = Math.min(canvas.width / width, canvas.height / height);
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      try {
        canvas.getContext('2d').drawImage(media, 0, 0, canvas.width, canvas.height);
        finish(true);
      } catch { stop(); }
    };
    if (video) { media.preload = 'auto'; media.muted = true; media.playsInline = true; }
    media.onload = media.onloadeddata = draw;
    media.onerror = stop;
    signal.addEventListener('abort', stop, { once: true });
    media.src = url;
  });
}

async function drawThumbnail(file, canvas, signal, { openStream, loadBlob }) {
  if (file.streamType) {
    const url = await openStream(file, signal);
    return drawMediaFrame(url, 'video', canvas, signal);
  }
  const blob = await loadBlob(file, signal);
  if (!blob || signal.aborted) return false;
  const { kind, type } = await detectPreview(blob);
  if (signal.aborted) return false;
  if (kind === 'pdf') return drawPdfThumbnail(blob, canvas, signal);
  if (kind !== 'image' && kind !== 'video') return false;
  const url = URL.createObjectURL(blob.slice(0, blob.size, type));
  try { return await drawMediaFrame(url, kind, canvas, signal); }
  finally { URL.revokeObjectURL(url); }
}

export function observeThumbnails(list, files, sources) {
  if (!globalThis.IntersectionObserver) return () => {};
  const byId = new Map(files.map(file => [file.id, file]));
  const pending = new Set();
  let current;
  let closed = false;

  async function paint() {
    if (current || closed) return;
    for (const row of pending) {
      pending.delete(row);
      observer.unobserve(row);
      const canvas = document.createElement('canvas');
      canvas.width = 192; canvas.height = 144;
      const controller = new AbortController();
      current = controller;
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        if (await drawThumbnail(byId.get(row.dataset.key), canvas, controller.signal, sources) &&
            !controller.signal.aborted && row.isConnected) {
          canvas.setAttribute('aria-hidden', 'true');
          row.querySelector('.file-thumbnail').append(canvas);
        }
      } catch { /* Keep the file icon when the browser cannot make a thumbnail. */ }
      finally {
        clearTimeout(timer);
        controller.abort();
        current = undefined;
      }
      if (closed) return;
    }
  }

  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) pending.add(entry.target);
      else pending.delete(entry.target);
    }
    void paint();
  }, { root: list });
  for (const row of list.querySelectorAll('[data-key]')) {
    if (!row.querySelector('.file-thumbnail canvas')) observer.observe(row);
  }
  return () => {
    closed = true;
    observer.disconnect();
    pending.clear();
    current?.abort();
  };
}
