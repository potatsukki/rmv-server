/**
 * Regression for QA finding 2026-12-01 (HIGH): the GCash real-DB test refused an unsafe database in
 * beforeAll, but afterAll still dropped whatever database was connected. Everything here uses a fake
 * driver: no MongoDB is contacted and nothing can be deleted.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { assertDisposableTestUri, createDisposableDatabase, UnsafeTestDatabaseError, type DisposableDatabaseDriver } from './disposableTestDatabase.js';

function fakeDriver(connectedName: string | undefined, { connectFails = false } = {}) {
  const calls: string[] = [];
  const driver: DisposableDatabaseDriver = {
    connect: vi.fn(async () => { calls.push('connect'); if (connectFails) throw new Error('connect ECONNREFUSED 127.0.0.1:27018'); }),
    connectedName: () => connectedName,
    dropDatabase: vi.fn(async () => { calls.push('dropDatabase'); }),
    clearCollections: vi.fn(async () => { calls.push('deleteMany'); }),
    disconnect: vi.fn(async () => { calls.push('disconnect'); }),
  };
  return { driver, calls, destructive: () => calls.filter((call) => call === 'dropDatabase' || call === 'deleteMany') };
}

/** Runs the same lifecycle Vitest runs: beforeAll (may fail), beforeEach only if it passed, afterAll always. */
async function runLifecycle(uri: string | undefined, driver: DisposableDatabaseDriver) {
  const database = createDisposableDatabase(uri, driver);
  let setupError: unknown = null;
  try {
    await database.setup();
    await database.clearCollections();
  } catch (error) {
    setupError = error;
  }
  // A beforeEach that still runs after a failed beforeAll must not delete anything either.
  const clearAfterFailure = setupError ? await database.clearCollections().then(() => 'ran', (error) => error) : null;
  await database.teardown();
  return { setupError, clearAfterFailure, safeAfterTeardown: database.safe };
}

describe('assertDisposableTestUri (checked before connecting)', () => {
  it.each([
    'mongodb://127.0.0.1:27018/rmv_repro_gcash_ref_1201?directConnection=true',
    'mongodb://localhost:27017/rmv_test_payments',
    'mongodb://[::1]:27018/rmv_repro_x',
    'mongodb://127.0.0.1:27018,localhost:27019/rmv_repro_rs?replicaSet=rs0',
  ])('accepts the local disposable database %s', (uri) => {
    expect(assertDisposableTestUri(uri)).toMatch(/^rmv_(repro|test)_/);
  });

  it.each([
    ['mongodb://127.0.0.1:27017/rmv_production', 'not named'],
    ['mongodb://127.0.0.1:27017/rmv', 'not named'],
    ['mongodb://127.0.0.1:27017/latest_customers', 'not named'], // contains "test" but is not disposable
    ['mongodb://127.0.0.1:27017/production_test_backup', 'not named'],
    ['mongodb://127.0.0.1:27017/rmv_repro_', 'not named'],
    ['mongodb://127.0.0.1:27017/', 'not named'],
    ['mongodb://127.0.0.1:27017', 'mongodb://<local host>'],
    ['mongodb+srv://user:pw@cluster0.abcd.mongodb.net/rmv_repro_x', 'mongodb://<local host>'],
    ['mongodb://user:pw@rmv-db.example.com:27017/rmv_repro_x', 'not on this machine'],
    ['mongodb://127.0.0.1:27017,10.0.0.5:27017/rmv_repro_x', 'not on this machine'],
    ['postgres://127.0.0.1/rmv_repro_x', 'mongodb://<local host>'],
  ])('refuses %s', (uri, reason) => {
    expect(() => assertDisposableTestUri(uri)).toThrow(UnsafeTestDatabaseError);
    expect(() => assertDisposableTestUri(uri)).toThrow(reason);
  });

  it('refuses a missing URI', () => {
    expect(() => assertDisposableTestUri(undefined)).toThrow('no database URI');
  });
});

describe('createDisposableDatabase lifecycle', () => {
  it('unsafe target: setup fails before connecting, and NOTHING is dropped or cleared (also not in cleanup)', async () => {
    const { driver, calls, destructive } = fakeDriver('rmv_production');
    const result = await runLifecycle('mongodb://127.0.0.1:27017/rmv_production', driver);
    expect(result.setupError).toBeInstanceOf(UnsafeTestDatabaseError);
    expect(result.clearAfterFailure).toBeInstanceOf(UnsafeTestDatabaseError);
    expect(destructive()).toEqual([]);
    expect(calls).toEqual([]); // never even connected
    expect(result.safeAfterTeardown).toBe(false);
  });

  it('remote/Atlas target: refused, zero destructive calls', async () => {
    const { driver, calls } = fakeDriver('rmv_repro_x');
    const result = await runLifecycle('mongodb+srv://u:p@cluster0.abcd.mongodb.net/rmv_repro_x', driver);
    expect(result.setupError).toBeInstanceOf(UnsafeTestDatabaseError);
    expect(calls).toEqual([]);
  });

  it('connection failure: setup fails, the connection is closed, nothing is dropped or cleared', async () => {
    const { driver, calls, destructive } = fakeDriver(undefined, { connectFails: true });
    const result = await runLifecycle('mongodb://127.0.0.1:27018/rmv_repro_gcash_ref', driver);
    expect(String(result.setupError)).toContain('ECONNREFUSED');
    expect(destructive()).toEqual([]);
    expect(calls).toEqual(['connect', 'disconnect']);
  });

  it('connected to a different database than validated: closed without deleting anything', async () => {
    const { driver, calls, destructive } = fakeDriver('rmv'); // e.g. a URI option redirected the database
    const result = await runLifecycle('mongodb://127.0.0.1:27018/rmv_repro_gcash_ref', driver);
    expect(String(result.setupError)).toContain('connected to "rmv" instead of "rmv_repro_gcash_ref"');
    expect(destructive()).toEqual([]);
    expect(calls).toEqual(['connect', 'disconnect']);
  });

  it('valid disposable target: drops before, clears per test, drops after, then disconnects', async () => {
    const { driver, calls } = fakeDriver('rmv_repro_gcash_ref');
    const result = await runLifecycle('mongodb://127.0.0.1:27018/rmv_repro_gcash_ref?directConnection=true', driver);
    expect(result.setupError).toBeNull();
    expect(calls).toEqual(['connect', 'dropDatabase', 'deleteMany', 'dropDatabase', 'disconnect']);
    expect(result.safeAfterTeardown).toBe(false);
  });

  it('a failing drop during setup leaves the database unsafe for every later step', async () => {
    const { driver, calls } = fakeDriver('rmv_repro_gcash_ref');
    vi.mocked(driver.dropDatabase).mockImplementationOnce(async () => { calls.push('dropDatabase'); throw new Error('not primary'); });
    const result = await runLifecycle('mongodb://127.0.0.1:27018/rmv_repro_gcash_ref', driver);
    expect(String(result.setupError)).toContain('not primary');
    expect(calls).toEqual(['connect', 'dropDatabase', 'disconnect']); // no second drop, no clear
  });

  it('whenSafe runs index sync only on the validated database', async () => {
    const unsafe = createDisposableDatabase('mongodb://127.0.0.1:27017/rmv_production', fakeDriver('rmv_production').driver);
    const step = vi.fn(async () => 'synced');
    await expect(unsafe.whenSafe(step)).rejects.toBeInstanceOf(UnsafeTestDatabaseError);
    expect(step).not.toHaveBeenCalled();
    const safe = createDisposableDatabase('mongodb://127.0.0.1:27018/rmv_repro_ok', fakeDriver('rmv_repro_ok').driver);
    await safe.setup();
    await expect(safe.whenSafe(step)).resolves.toBe('synced');
  });
});

describe('the GCash real-DB test uses the guard for every destructive step', () => {
  it('has no direct connect/drop/clear calls of its own', () => {
    const source = readFileSync(fileURLToPath(new URL('../modules/payments/gcash-reference-check.integration.test.ts', import.meta.url)), 'utf8');
    expect(source).toContain('createDisposableDatabase(MONGO_URI, mongooseDisposableDriver(mongoose))');
    expect(source).toContain('await database.setup()');
    expect(source).toContain('database.teardown()');
    expect(source).toContain('await database.clearCollections()');
    expect(source).toMatch(/database\.whenSafe\([\s\S]*syncIndexes/);
    expect(source).not.toMatch(/dropDatabase\(|deleteMany\(|mongoose\.connect\(|mongoose\.disconnect\(/);
  });
});
