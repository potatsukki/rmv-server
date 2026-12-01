/**
 * Safety guard for real-database tests that create and delete data (QA 2026-12-01).
 *
 * A real-DB test may only delete data in an explicitly disposable, LOCAL database:
 * - the URI is checked BEFORE connecting: `mongodb://` (no `+srv`), every host on this machine
 *   (127.0.0.1 / localhost / ::1), and a database named `rmv_repro_<x>` or `rmv_test_<x>`;
 * - after connecting, the connected database must be exactly the validated one;
 * - only then does the `safe` flag turn on, and every destructive step (drop, clearing
 *   collections, index sync) refuses to run unless it is on;
 * - if anything fails, or the target is unsafe, the connection is closed WITHOUT deleting anything.
 */

/** e.g. rmv_repro_gcash_ref_1201, rmv_test_payments. A loose "contains test" is not enough. */
export const DISPOSABLE_DB_NAME = /^rmv_(?:repro|test)_[a-z0-9_]+$/i;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export class UnsafeTestDatabaseError extends Error {
  constructor(reason: string) {
    super(`Refusing to run destructive real-database tests: ${reason}. Use a local disposable database such as mongodb://127.0.0.1:27018/rmv_repro_<name>.`);
    this.name = 'UnsafeTestDatabaseError';
  }
}

function hostName(host: string) {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[')) return trimmed.slice(1, trimmed.indexOf(']'));
  return trimmed.replace(/:\d+$/, '');
}

/** Returns the database name when the URI is a local disposable test database; throws otherwise. */
export function assertDisposableTestUri(uri: string | undefined): string {
  if (!uri) throw new UnsafeTestDatabaseError('no database URI was given');
  const match = /^mongodb:\/\/(?:[^@/]*@)?([^/?#]+)\/([^?#]*)(?:[?#].*)?$/i.exec(uri.trim());
  if (!match) throw new UnsafeTestDatabaseError('the URI must be mongodb://<local host>/<database> (mongodb+srv and URIs without a database are not allowed)');
  const hosts = match[1]!.split(',').map(hostName);
  const remote = hosts.filter((host) => !LOCAL_HOSTS.has(host));
  if (remote.length) throw new UnsafeTestDatabaseError(`host "${remote[0]}" is not on this machine`);
  let name: string;
  try {
    name = decodeURIComponent(match[2]!);
  } catch {
    throw new UnsafeTestDatabaseError('the database name is not valid');
  }
  if (!DISPOSABLE_DB_NAME.test(name)) throw new UnsafeTestDatabaseError(`database "${name || '(none)'}" is not named rmv_repro_<name> or rmv_test_<name>`);
  return name;
}

export interface DisposableDatabaseDriver {
  connect: (uri: string) => Promise<unknown>;
  /** Name of the database the open connection actually uses. */
  connectedName: () => string | undefined;
  dropDatabase: () => Promise<unknown>;
  clearCollections: () => Promise<unknown>;
  disconnect: () => Promise<unknown>;
}

export interface DisposableDatabase {
  /** True only after the validated database is connected; every destructive step requires it. */
  readonly safe: boolean;
  setup: () => Promise<void>;
  clearCollections: () => Promise<void>;
  /** Runs a destructive step (e.g. index sync) only when the database is the validated disposable one. */
  whenSafe: <T>(step: () => Promise<T>) => Promise<T>;
  teardown: () => Promise<void>;
}

export function createDisposableDatabase(uri: string | undefined, driver: DisposableDatabaseDriver): DisposableDatabase {
  let safe = false;
  let connected = false;

  const requireSafe = () => {
    if (!safe) throw new UnsafeTestDatabaseError('the database was not validated as disposable');
  };
  const closeWithoutDeleting = async () => {
    safe = false;
    if (!connected) return;
    connected = false;
    await driver.disconnect().catch(() => undefined);
  };

  return {
    get safe() { return safe; },
    async setup() {
      safe = false;
      const expected = assertDisposableTestUri(uri); // throws before any connection is made
      try {
        connected = true;
        await driver.connect(uri!);
        const actual = driver.connectedName();
        if (actual !== expected) throw new UnsafeTestDatabaseError(`connected to "${actual ?? '(unknown)'}" instead of "${expected}"`);
        safe = true;
        await driver.dropDatabase();
      } catch (error) {
        await closeWithoutDeleting();
        throw error;
      }
    },
    async clearCollections() {
      requireSafe();
      await driver.clearCollections();
    },
    async whenSafe(step) {
      requireSafe();
      return step();
    },
    async teardown() {
      try {
        if (safe) await driver.dropDatabase();
      } finally {
        await closeWithoutDeleting();
      }
    },
  };
}

interface MongooseLike {
  connect: (uri: string, options?: Record<string, unknown>) => Promise<unknown>;
  disconnect: () => Promise<unknown>;
  connection: {
    name?: string;
    dropDatabase: () => Promise<unknown>;
    collections: Record<string, { deleteMany: (filter: Record<string, never>) => Promise<unknown> }>;
  };
}

/** The Mongoose driver for createDisposableDatabase. */
export function mongooseDisposableDriver(mongoose: MongooseLike): DisposableDatabaseDriver {
  return {
    connect: (uri) => mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000 }),
    connectedName: () => mongoose.connection.name,
    dropDatabase: () => mongoose.connection.dropDatabase(),
    clearCollections: () => Promise.all(Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({}))),
    disconnect: () => mongoose.disconnect(),
  };
}
