import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Track } from '@/data/music/types';

export interface CustomAlbum {
  id: string;
  title: string;
  artist: string;
  year: string;
  description: string;
  coverDataUrl: string | null;
  tracks: Track[];
  createdAtMs: number;
  updatedAtMs: number;
}

interface CustomAlbumsSchema extends DBSchema {
  albums: { key: string; value: CustomAlbum };
}

const DB_NAME = 'bitchord-custom-albums';
const LOCAL_FALLBACK_KEY = 'bitchord:custom-albums:v1';

let dbPromise: Promise<IDBPDatabase<CustomAlbumsSchema>> | null = null;

function canUseIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function getDb(): Promise<IDBPDatabase<CustomAlbumsSchema>> {
  dbPromise ??= openDB<CustomAlbumsSchema>(DB_NAME, 1, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('albums')) {
        db.createObjectStore('albums', { keyPath: 'id' });
      }
    },
  });
  return dbPromise;
}

function readLocalFallback(): CustomAlbum[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(LOCAL_FALLBACK_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as CustomAlbum[]) : [];
  } catch {
    return [];
  }
}

function writeLocalFallback(albums: CustomAlbum[]): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_FALLBACK_KEY, JSON.stringify(albums));
    }
  } catch {
    // Ignore storage quota errors in fallback mode.
  }
}

export async function loadAllCustomAlbums(): Promise<CustomAlbum[]> {
  if (!canUseIndexedDb()) {
    return readLocalFallback().sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }
  try {
    const rows = await (await getDb()).getAll('albums');
    return rows.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  } catch {
    return readLocalFallback().sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }
}

export async function putCustomAlbum(album: CustomAlbum): Promise<void> {
  if (!canUseIndexedDb()) {
    const existing = readLocalFallback().filter((a) => a.id !== album.id);
    existing.unshift(album);
    writeLocalFallback(existing);
    return;
  }
  try {
    await (await getDb()).put('albums', album);
  } catch {
    const existing = readLocalFallback().filter((a) => a.id !== album.id);
    existing.unshift(album);
    writeLocalFallback(existing);
  }
}

export async function deleteCustomAlbumRecord(id: string): Promise<void> {
  if (!canUseIndexedDb()) {
    writeLocalFallback(readLocalFallback().filter((a) => a.id !== id));
    return;
  }
  try {
    await (await getDb()).delete('albums', id);
  } catch {
    writeLocalFallback(readLocalFallback().filter((a) => a.id !== id));
  }
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Could not read selected image file'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read selected image file'));
    reader.readAsDataURL(file);
  });
}

/**
 * Resizes and center-crops an uploaded cover image to a square WebP/JPEG data URL
 * capped at [maxSize]px so stored album covers stay crisp without bloating memory.
 */
export async function resizeImageFileToDataUrl(file: File, maxSize = 512): Promise<string> {
  const rawUrl = await readFileAsDataUrl(file);
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return rawUrl;
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const crop = Math.min(w, h);
        if (crop <= 0) {
          resolve(rawUrl);
          return;
        }
        const side = Math.min(maxSize, crop);
        const sx = Math.floor((w - crop) / 2);
        const sy = Math.floor((h - crop) / 2);
        const canvas = document.createElement('canvas');
        canvas.width = side;
        canvas.height = side;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(rawUrl);
          return;
        }
        ctx.drawImage(img, sx, sy, crop, crop, 0, 0, side, side);
        const webp = canvas.toDataURL('image/webp', 0.86);
        resolve(webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.88));
      } catch {
        resolve(rawUrl);
      }
    };
    img.onerror = () => resolve(rawUrl);
    img.src = rawUrl;
  });
}
