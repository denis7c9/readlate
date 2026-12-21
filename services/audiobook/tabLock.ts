const LOCK_NAME = 'readlate_audiobook_generation';
const LEASE_KEY = 'readlate_audiobook_lock';
const LEASE_TTL_MS = 30_000;
const HEARTBEAT_MS = 10_000;

interface LeaseRecord {
  owner: string;
  expiresAt: number;
}

const randomOwner = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

export interface AcquiredLock {
  /** Returns false if the lease expired or was taken over by another tab. */
  isStillOwned(): boolean;
  release(): void;
}

/**
 * Acquires a best-effort cross-tab exclusive lock so two tabs cannot issue
 * duplicate Gemini requests simultaneously. Uses the Web Locks API when
 * available, falling back to a localStorage lease with ownership checks.
 */
export const acquireGenerationLock = async (): Promise<AcquiredLock | null> => {
  if (typeof navigator !== 'undefined' && 'locks' in navigator && navigator.locks?.request) {
    let releaseLock: (() => void) | null = null;
    let released = false;
    let acquired = false;
    const lockPromise = new Promise<void>(resolve => {
      releaseLock = resolve;
    });

    const requestResult = new Promise<boolean>(resolve => {
      void navigator.locks.request(LOCK_NAME, { ifAvailable: true }, async lock => {
        if (!lock) {
          resolve(false);
          return;
        }
        acquired = true;
        resolve(true);
        await lockPromise;
      }).catch(() => resolve(false));
    });

    const ok = await requestResult;
    if (!ok || !acquired) return null;
    return {
      isStillOwned: () => !released,
      release: () => {
        if (released) return;
        released = true;
        releaseLock?.();
      },
    };
  }

  // Fallback: localStorage lease
  if (typeof localStorage === 'undefined') {
    let released = false;
    return {
      isStillOwned: () => !released,
      release: () => { released = true; },
    };
  }

  const owner = randomOwner();
  let released = false;
  const now = Date.now();
  try {
    const raw = localStorage.getItem(LEASE_KEY);
    if (raw) {
      const existing = JSON.parse(raw) as Partial<LeaseRecord>;
      if (typeof existing.expiresAt === 'number' && existing.expiresAt > now) {
        return null;
      }
    }
    const next: LeaseRecord = { owner, expiresAt: now + LEASE_TTL_MS };
    localStorage.setItem(LEASE_KEY, JSON.stringify(next));
    // Re-read to verify ownership in case two tabs raced.
    const check = JSON.parse(localStorage.getItem(LEASE_KEY) ?? '{}') as Partial<LeaseRecord>;
    if (check.owner !== owner) return null;
  } catch {
    return null;
  }

  const checkOwnership = (): boolean => {
    if (released) return false;
    try {
      const raw = localStorage.getItem(LEASE_KEY);
      if (!raw) return false;
      const current = JSON.parse(raw) as Partial<LeaseRecord>;
      return current.owner === owner
        && typeof current.expiresAt === 'number'
        && current.expiresAt > Date.now();
    } catch {
      return false;
    }
  };

  const timer = setInterval(() => {
    if (!checkOwnership()) {
      clearInterval(timer);
      return;
    }
    try {
      localStorage.setItem(LEASE_KEY, JSON.stringify({ owner, expiresAt: Date.now() + LEASE_TTL_MS }));
    } catch {
      // ignore heartbeat errors; checkOwnership will catch expiration
    }
  }, HEARTBEAT_MS);

  return {
    isStillOwned: checkOwnership,
    release: () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      try {
        const raw = localStorage.getItem(LEASE_KEY);
        const current = raw ? JSON.parse(raw) as Partial<LeaseRecord> : null;
        if (current?.owner === owner) {
          localStorage.removeItem(LEASE_KEY);
        }
      } catch {
        // ignore release errors
      }
    },
  };
};
