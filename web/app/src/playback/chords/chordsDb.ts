import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { TrackChords } from './types';

const MAX_CACHED_TRACKS = 200;

interface ChordsDB extends DBSchema {
  tracks: { key: string; value: TrackChords };
}

let dbPromise: Promise<IDBPDatabase<ChordsDB>> | null = null;

function getDb(): Promise<IDBPDatabase<ChordsDB>> {
  dbPromise ??= openDB<ChordsDB>('bitchord-chords', 1, {
    upgrade(db) {
      db.createObjectStore('tracks');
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
