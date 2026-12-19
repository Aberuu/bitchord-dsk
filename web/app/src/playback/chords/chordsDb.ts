import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { TrackChords, WebChordSheet } from './types';

const MAX_CACHED_TRACKS = 200;
const SHEET_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface ChordsDB extends DBSchema {
  tracks: { key: string; value: TrackChords };
  sheets: { key: string; value: WebChordSheet };
}

let dbPromise: Promise<IDBPDatabase<ChordsDB>> | null = null;

function getDb(): Promise<IDBPDatabase<ChordsDB>> {
  dbPromise ??= openDB<ChordsDB>('bitchord-chords', 2, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('tracks')) {
        db.createObjectStore('tracks');
      }
      if (!db.objectStoreNames.contains('sheets')) {
        db.createObjectStore('sheets');
      }
    },
  });
  return dbPromise;
}

export async function getTrackChords(videoId: string): Promise<TrackChords | undefined> {
  try {
    return await (await getDb()).get('tracks', videoId);
  } catch {
    return undefined;
  }
}

export async function putTrackChords(chords: TrackChords): Promise<void> {
  try {
    const db = await getDb();
    await db.put('tracks', chords, chords.videoId);
    const allKeys = await db.getAllKeys('tracks');
    if (allKeys.length <= MAX_CACHED_TRACKS) return;
    const allEntries = await db.getAll('tracks');
    allEntries.sort((a, b) => a.analyzedAt - b.analyzedAt);
    const overflow = allEntries.length - MAX_CACHED_TRACKS;
    const tx = db.transaction('tracks', 'readwrite');
    for (let i = 0; i < overflow; i++) {
      await tx.store.delete(allEntries[i]!.videoId);
    }
    await tx.done;
  } catch {
    // IndexedDB unavailable (private mode or tests); keep in-memory cache only.
  }
}

export async function getWebChordSheet(videoId: string): Promise<WebChordSheet | undefined> {
  try {
    const sheet = await (await getDb()).get('sheets', videoId);
    if (!sheet) return undefined;
    if (Date.now() - sheet.fetchedAt > SHEET_TTL_MS) return undefined;
    return sheet;
  } catch {
    return undefined;
  }
}

export async function putWebChordSheet(sheet: WebChordSheet): Promise<void> {
  try {
    const db = await getDb();
    await db.put('sheets', sheet, sheet.videoId);
    const allKeys = await db.getAllKeys('sheets');
    if (allKeys.length <= MAX_CACHED_TRACKS) return;
    const allEntries = await db.getAll('sheets');
    allEntries.sort((a, b) => a.fetchedAt - b.fetchedAt);
    const overflow = allEntries.length - MAX_CACHED_TRACKS;
    const tx = db.transaction('sheets', 'readwrite');
    for (let i = 0; i < overflow; i++) {
      await tx.store.delete(allEntries[i]!.videoId);
    }
    await tx.done;
  } catch {
    // IndexedDB unavailable (private mode or tests); keep in-memory cache only.
  }
}
