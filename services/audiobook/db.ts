import { onBookDeleted } from '../storage';
import type {
  AudiobookJobState,
  BookAudioProgressRecord,
  PartAudioRecord,
  PartTranslationRecord,
} from './types';

export class StorageQuotaError extends Error {
  constructor() {
    super('Browser storage is full. Saved parts were kept; free space or delete older audio.');
    this.name = 'StorageQuotaError';
  }
}

export const isQuotaError = (error: unknown): boolean => {
  if (error instanceof StorageQuotaError) return true;
  if (typeof error === 'object' && error !== null) {
    const e = error as { name?: string; code?: number };
    if (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22) {
      return true;
    }
  }
  return false;
};

export interface AudiobookStore {
  getTranslation(key: string): Promise<PartTranslationRecord | undefined>;
  putTranslation(record: PartTranslationRecord): Promise<void>;
  getAudio(key: string): Promise<PartAudioRecord | undefined>;
  putAudio(record: PartAudioRecord): Promise<void>;
  getJob(id: string): Promise<AudiobookJobState | undefined>;
  putJob(job: AudiobookJobState): Promise<void>;
  listJobsByBook(bookId: string): Promise<AudiobookJobState[]>;
  getBookProgress(bookId: string): Promise<BookAudioProgressRecord | undefined>;
  putBookProgress(record: BookAudioProgressRecord): Promise<void>;
  hasBookData(bookId: string): Promise<boolean>;
  deleteByBook(bookId: string): Promise<void>;
}

const DB_NAME = 'readlate_audiobooks';
const DB_VERSION = 1;
const STORE_TRANSLATIONS = 'translations';
const STORE_AUDIO = 'audio';
const STORE_JOBS = 'jobs';
const STORE_PROGRESS = 'progress';

const requestToPromise = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });

const txDone = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });

class IndexedDbAudiobookStore implements AudiobookStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('IndexedDB is unavailable in this browser.'));
    }
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_TRANSLATIONS)) {
          const store = db.createObjectStore(STORE_TRANSLATIONS, { keyPath: 'key' });
          store.createIndex('by_book', 'bookId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_AUDIO)) {
          const store = db.createObjectStore(STORE_AUDIO, { keyPath: 'key' });
          store.createIndex('by_book', 'bookId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_JOBS)) {
          const store = db.createObjectStore(STORE_JOBS, { keyPath: 'id' });
          store.createIndex('by_book', 'bookId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_PROGRESS)) {
          db.createObjectStore(STORE_PROGRESS, { keyPath: 'bookId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error('Failed to open IndexedDB.'));
      };
    });
    return this.dbPromise;
  }

  private async wrapWrite(fn: (db: IDBDatabase) => Promise<void>): Promise<void> {
    const db = await this.open();
    try {
      await fn(db);
    } catch (error) {
      if (isQuotaError(error)) throw new StorageQuotaError();
      throw error;
    }
  }

  async getTranslation(key: string): Promise<PartTranslationRecord | undefined> {
    const db = await this.open();
    const tx = db.transaction(STORE_TRANSLATIONS, 'readonly');
    return requestToPromise(tx.objectStore(STORE_TRANSLATIONS).get(key) as IDBRequest<PartTranslationRecord | undefined>);
  }

  async putTranslation(record: PartTranslationRecord): Promise<void> {
    await this.wrapWrite(async db => {
      const tx = db.transaction(STORE_TRANSLATIONS, 'readwrite');
      tx.objectStore(STORE_TRANSLATIONS).put(record);
      await txDone(tx);
    });
  }

  async getAudio(key: string): Promise<PartAudioRecord | undefined> {
    const db = await this.open();
    const tx = db.transaction(STORE_AUDIO, 'readonly');
    return requestToPromise(tx.objectStore(STORE_AUDIO).get(key) as IDBRequest<PartAudioRecord | undefined>);
  }

  async putAudio(record: PartAudioRecord): Promise<void> {
    await this.wrapWrite(async db => {
      const tx = db.transaction(STORE_AUDIO, 'readwrite');
      tx.objectStore(STORE_AUDIO).put(record);
      await txDone(tx);
    });
  }

  async getJob(id: string): Promise<AudiobookJobState | undefined> {
    const db = await this.open();
    const tx = db.transaction(STORE_JOBS, 'readonly');
    return requestToPromise(tx.objectStore(STORE_JOBS).get(id) as IDBRequest<AudiobookJobState | undefined>);
  }

  async putJob(job: AudiobookJobState): Promise<void> {
    await this.wrapWrite(async db => {
      const tx = db.transaction(STORE_JOBS, 'readwrite');
      tx.objectStore(STORE_JOBS).put(job);
      await txDone(tx);
    });
  }

  async listJobsByBook(bookId: string): Promise<AudiobookJobState[]> {
    const db = await this.open();
    const tx = db.transaction(STORE_JOBS, 'readonly');
    const index = tx.objectStore(STORE_JOBS).index('by_book');
    const jobs = await requestToPromise(index.getAll(bookId) as IDBRequest<AudiobookJobState[]>);
    return jobs.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getBookProgress(bookId: string): Promise<BookAudioProgressRecord | undefined> {
    const db = await this.open();
    const tx = db.transaction(STORE_PROGRESS, 'readonly');
    return requestToPromise(tx.objectStore(STORE_PROGRESS).get(bookId) as IDBRequest<BookAudioProgressRecord | undefined>);
  }

  async putBookProgress(record: BookAudioProgressRecord): Promise<void> {
    await this.wrapWrite(async db => {
      const tx = db.transaction(STORE_PROGRESS, 'readwrite');
      tx.objectStore(STORE_PROGRESS).put(record);
      await txDone(tx);
    });
  }

  async hasBookData(bookId: string): Promise<boolean> {
    const db = await this.open();
    const tx = db.transaction([STORE_TRANSLATIONS, STORE_AUDIO, STORE_JOBS, STORE_PROGRESS], 'readonly');
    const [trCount, auCount, jobCount, prog] = await Promise.all([
      requestToPromise(tx.objectStore(STORE_TRANSLATIONS).index('by_book').count(bookId)),
      requestToPromise(tx.objectStore(STORE_AUDIO).index('by_book').count(bookId)),
      requestToPromise(tx.objectStore(STORE_JOBS).index('by_book').count(bookId)),
      requestToPromise(tx.objectStore(STORE_PROGRESS).get(bookId) as IDBRequest<BookAudioProgressRecord | undefined>),
    ]);
    return trCount > 0 || auCount > 0 || jobCount > 0 || prog !== undefined;
  }

  async deleteByBook(bookId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([STORE_TRANSLATIONS, STORE_AUDIO, STORE_JOBS, STORE_PROGRESS], 'readwrite');
    const deleteIndexed = (storeName: string) => {
      const index = tx.objectStore(storeName).index('by_book');
      const req = index.openKeyCursor(IDBKeyRange.only(bookId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          tx.objectStore(storeName).delete(cursor.primaryKey);
          cursor.continue();
        }
      };
    };
    deleteIndexed(STORE_TRANSLATIONS);
    deleteIndexed(STORE_AUDIO);
    deleteIndexed(STORE_JOBS);
    tx.objectStore(STORE_PROGRESS).delete(bookId);
    await txDone(tx);
  }
}

/** In-memory store implementation for unit tests and fallback environments. */
export class MemoryAudiobookStore implements AudiobookStore {
  translations = new Map<string, PartTranslationRecord>();
  audio = new Map<string, PartAudioRecord>();
  jobs = new Map<string, AudiobookJobState>();
  progress = new Map<string, BookAudioProgressRecord>();

  async getTranslation(key: string): Promise<PartTranslationRecord | undefined> {
    return this.translations.get(key);
  }

  async putTranslation(record: PartTranslationRecord): Promise<void> {
    this.translations.set(record.key, record);
  }

  async getAudio(key: string): Promise<PartAudioRecord | undefined> {
    return this.audio.get(key);
  }

  async putAudio(record: PartAudioRecord): Promise<void> {
    this.audio.set(record.key, record);
  }

  async getJob(id: string): Promise<AudiobookJobState | undefined> {
    return this.jobs.get(id);
  }

  async putJob(job: AudiobookJobState): Promise<void> {
    this.jobs.set(job.id, job);
  }

  async listJobsByBook(bookId: string): Promise<AudiobookJobState[]> {
    return [...this.jobs.values()]
      .filter(j => j.bookId === bookId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getBookProgress(bookId: string): Promise<BookAudioProgressRecord | undefined> {
    return this.progress.get(bookId);
  }

  async putBookProgress(record: BookAudioProgressRecord): Promise<void> {
    this.progress.set(record.bookId, record);
  }

  async hasBookData(bookId: string): Promise<boolean> {
    for (const v of this.translations.values()) if (v.bookId === bookId) return true;
    for (const v of this.audio.values()) if (v.bookId === bookId) return true;
    for (const v of this.jobs.values()) if (v.bookId === bookId) return true;
    return this.progress.has(bookId);
  }

  async deleteByBook(bookId: string): Promise<void> {
    for (const [k, v] of this.translations) if (v.bookId === bookId) this.translations.delete(k);
    for (const [k, v] of this.audio) if (v.bookId === bookId) this.audio.delete(k);
    for (const [k, v] of this.jobs) if (v.bookId === bookId) this.jobs.delete(k);
    this.progress.delete(bookId);
  }
}

let defaultStore: AudiobookStore | null = null;

export const getDefaultAudiobookStore = (): AudiobookStore => {
  if (!defaultStore) {
    defaultStore = new IndexedDbAudiobookStore();
  }
  return defaultStore;
};

export const deleteBookAudioCache = async (bookId: string): Promise<void> => {
  if (typeof indexedDB === 'undefined') return;
  try {
    await getDefaultAudiobookStore().deleteByBook(bookId);
  } catch {
    // Do not break book deletion if IndexedDB is unavailable or blocked.
  }
};

// Automatically clean up IndexedDB audiobook data whenever a book is deleted.
onBookDeleted((bookId: string) => {
  void deleteBookAudioCache(bookId);
});
