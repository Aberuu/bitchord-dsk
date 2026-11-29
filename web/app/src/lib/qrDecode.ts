import jsQR from 'jsqr';

const BITCHORD_PAIR_PREFIX = 'bitchord://pair';

/**
 * Decode a BitChord pairing QR URI (`bitchord://pair?...`) from raw RGBA pixel data.
 * Returns null if no valid BitChord QR code is present in the frame.
 */
export function decodePairingQrFromImageData(imageData: ImageData): string | null {
  const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: 'attemptBoth',
  });
  const candidate = decoded?.data.trim() ?? '';
  if (!candidate.toLowerCase().startsWith(BITCHORD_PAIR_PREFIX)) {
    return null;
  }
  return candidate;
}

/** Decode any QR payload string from an RGBA pixel buffer. */
export function decodeAnyQrFromImageData(imageData: ImageData): string | null {
  const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: 'attemptBoth',
  });
  const text = decoded?.data.trim() ?? '';
  return text || null;
}

/** Draw a canvas frame from a live video stream and scan for a BitChord pairing QR code. */
export function scanVideoFrameForPairingQr(video: HTMLVideoElement): string | null {
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return null;
  }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return decodePairingQrFromImageData(frame);
}

/** Decode a BitChord pairing QR code from an uploaded or pasted image File/Blob. */
export async function decodePairingQrFromFile(file: Blob): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('Could not read the selected image file.'));
      element.src = objectUrl;
    });

    const maxSide = 1280;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Image scanning canvas is unavailable.');
    }
    ctx.drawImage(img, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height);
    const rawQr = decodeAnyQrFromImageData(data);
    if (!rawQr) {
      throw new Error('No QR code found in this image.');
    }
    if (!rawQr.toLowerCase().startsWith(BITCHORD_PAIR_PREFIX)) {
      throw new Error('This image does not contain a BitChord pairing QR code.');
    }
    return rawQr;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
