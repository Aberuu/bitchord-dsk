import QRCode from 'qrcode';
import { describe, expect, it } from 'vitest';
import { decodeAnyQrFromImageData, decodePairingQrFromImageData } from './qrDecode';

function renderQrToRgbaBuffer(text: string): ImageData {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const modules = qr.modules;
  const count = modules.size;
  const scale = 6;
  const margin = 4;
  const size = (count + margin * 2) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);

  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (!modules.get(row, col)) continue;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const px = (col + margin) * scale + dx;
          const py = (row + margin) * scale + dy;
          const offset = (py * size + px) * 4;
          data[offset] = 0;
          data[offset + 1] = 0;
          data[offset + 2] = 0;
          data[offset + 3] = 255;
        }
      }
    }
  }

  return { data, width: size, height: size } as unknown as ImageData;
}

describe('qrDecode', () => {
  it('decodes valid BitChord pairing QR payloads from RGBA image buffers', () => {
    const uri =
      'bitchord://pair?v=1&h=192.168.1.42&p=48221&id=offer123&k=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&c=7K49MP';
    const imageData = renderQrToRgbaBuffer(uri);
    expect(decodePairingQrFromImageData(imageData)).toBe(uri);
  });

  it('rejects unrelated QR codes in pairing filter while decodeAnyQrFromImageData reads them', () => {
    const url = 'https://music.youtube.com/';
    const imageData = renderQrToRgbaBuffer(url);
    expect(decodeAnyQrFromImageData(imageData)).toBe(url);
    expect(decodePairingQrFromImageData(imageData)).toBeNull();
  });
});
