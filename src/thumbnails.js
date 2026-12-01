/**
 * Generate a compact JPEG thumbnail DataURL for image or video files.
 * Returns null gracefully on unsupported formats.
 * @param {File | Blob} file
 * @param {number} [maxSize=240]
 * @returns {Promise<string | null>}
 */
export async function generateThumbnail(file, maxSize = 240) {
  const mime = file?.type || '';
  if (!mime.startsWith('image/') && !mime.startsWith('video/')) {
    return null;
  }
  if (mime === 'image/svg+xml') {
    return null;
  }

  try {
    if (mime.startsWith('image/')) {
      return await renderImageThumbnail(file, maxSize);
    }
    return await renderVideoThumbnail(file, maxSize);
  } catch {
    return null;
  }
}

async function renderImageThumbnail(blob, maxSize) {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    try {
      return drawScaledToDataUrl(bitmap, bitmap.width, bitmap.height, maxSize);
    } finally {
      bitmap.close?.();
    }
  }

  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        resolve(drawScaledToDataUrl(img, img.naturalWidth, img.naturalHeight, maxSize));
      } catch {
        resolve(null);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function renderVideoThumbnail(blob, maxSize) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    const cleanup = () => {
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
      video.load();
    };

    const timer = setTimeout(() => {
      cleanup();
      resolve(null);
    }, 4000);

    video.onloadeddata = () => {
      video.currentTime = Math.min(0.5, (video.duration || 1) / 2);
    };
    video.onseeked = () => {
      clearTimeout(timer);
      try {
        const result = drawScaledToDataUrl(video, video.videoWidth, video.videoHeight, maxSize);
        cleanup();
        resolve(result);
      } catch {
        cleanup();
        resolve(null);
      }
    };
    video.onerror = () => {
      clearTimeout(timer);
      cleanup();
      resolve(null);
    };

    video.src = url;
  });
}

function drawScaledToDataUrl(source, width, height, maxSize) {
  if (!width || !height) return null;
  const scale = Math.min(1, maxSize / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', 0.72);
}
