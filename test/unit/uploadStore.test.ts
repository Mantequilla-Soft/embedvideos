import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, utimesSync, existsSync, rmSync, mkdirSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import {
  listTusUploads, isUnfinished, countActiveUnfinished, sweepStaleUploads, freeDiskBytes, uploadTag, UPLOAD_BY_KEY,
} from '../../src/utils/uploadStore';
import { tusdArgs } from '../../src/utils/tusd';
import { loadConfig } from '../../src/config/config';

// The tus upload folder as tusd's file store leaves it: <id> holds the bytes
// received, <id>.info the upload's JSON description.

const HOUR = 60 * 60 * 1000;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'upload-store-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.IP_HASH_SECRET;
});

function age(p: string, hoursAgo: number) {
  const t = new Date(Date.now() - hoursAgo * HOUR);
  utimesSync(p, t, t);
}

/** Writes an upload: `received` bytes of data (null = no data file) and its .info, both `hoursAgo` old. */
function upload(id: string, o: {
  size?: number; deferred?: boolean; partial?: boolean; final?: boolean; by?: string | null;
  received?: number | null; hoursAgo?: number; lockHoursAgo?: number;
} = {}) {
  const info = {
    ID: id, Size: o.deferred ? 0 : (o.size ?? 100), SizeIsDeferred: !!o.deferred, Offset: 0,
    MetaData: o.by ? { [UPLOAD_BY_KEY]: o.by } : {}, IsPartial: !!o.partial, IsFinal: !!o.final,
  };
  writeFileSync(path.join(dir, `${id}.info`), JSON.stringify(info));
  age(path.join(dir, `${id}.info`), o.hoursAgo ?? 0);
  const received = o.received === undefined ? 0 : o.received;
  if (received !== null) {
    writeFileSync(path.join(dir, id), Buffer.alloc(received));
    age(path.join(dir, id), o.hoursAgo ?? 0);
  }
  if (o.lockHoursAgo !== undefined) {
    writeFileSync(path.join(dir, `${id}.lock`), '');
    age(path.join(dir, `${id}.lock`), o.lockHoursAgo);
  }
}
const has = (name: string) => existsSync(path.join(dir, name));

describe('listTusUploads', () => {
  it('reads each upload, its bytes on disk, its tag and when it last moved', async () => {
    upload('a', { size: 100, received: 40, by: 'owner:alice', partial: true, hoursAgo: 2 });
    upload('b', { deferred: true, received: 10 });
    upload('c', { size: 50, received: null, final: true });
    const byId = Object.fromEntries((await listTusUploads(dir)).map((u) => [u.id, u]));
    expect(byId.a).toMatchObject({ size: 100, received: 40, uploadBy: 'owner:alice', isPartial: true, isFinal: false, sizeIsDeferred: false, lockedAt: null });
    expect(Date.now() - byId.a.lastActivity).toBeGreaterThan(1.9 * HOUR);
    expect(byId.b).toMatchObject({ size: 0, sizeIsDeferred: true, received: 10, uploadBy: null });
    expect(byId.c).toMatchObject({ received: null, isFinal: true });
  });

  it('takes the newest of the data and .info times as the last move', async () => {
    upload('a', { size: 100, received: 40, hoursAgo: 5 });
    age(path.join(dir, 'a'), 1);
    const [u] = await listTusUploads(dir);
    expect(Date.now() - u.lastActivity).toBeLessThan(1.1 * HOUR);
  });

  it('skips unreadable .info files, folders and links, and other files', async () => {
    writeFileSync(path.join(dir, 'broken.info'), '{"Size": 1');
    mkdirSync(path.join(dir, 'folder.info'));
    upload('target', { size: 10, received: 1 });
    symlinkSync(path.join(dir, 'target'), path.join(dir, 'linked'));
    writeFileSync(path.join(dir, 'linked.info'), JSON.stringify({ Size: 10 }));
    writeFileSync(path.join(dir, 'chunked-abc'), 'x');
    writeFileSync(path.join(dir, '.info'), '{}');
    expect((await listTusUploads(dir)).map((u) => u.id)).toEqual(['target']);
  });
});

describe('isUnfinished and countActiveUnfinished', () => {
  it('counts only unfinished uploads by the tag that moved within the window', async () => {
    upload('open1', { size: 100, received: 10, by: 'owner:alice' });
    upload('open2', { deferred: true, received: 5, by: 'owner:alice', partial: true });
    upload('done', { size: 100, received: 100, by: 'owner:alice' });
    upload('processed', { size: 100, received: null, by: 'owner:alice' });
    upload('idle', { size: 100, received: 10, by: 'owner:alice', hoursAgo: 13 });
    upload('other', { size: 100, received: 10, by: 'owner:bob' });
    const uploads = await listTusUploads(dir);
    const byId = Object.fromEntries(uploads.map((u) => [u.id, u]));
    expect(isUnfinished(byId.open1)).toBe(true);
    expect(isUnfinished(byId.open2)).toBe(true);
    expect(isUnfinished(byId.done)).toBe(false);
    expect(isUnfinished(byId.processed)).toBe(false);
    expect(countActiveUnfinished(uploads, 'owner:alice', 12 * HOUR)).toBe(2);
    expect(countActiveUnfinished(uploads, 'owner:alice', 14 * HOUR)).toBe(3);
    expect(countActiveUnfinished(uploads, 'owner:bob', 12 * HOUR)).toBe(1);
    expect(countActiveUnfinished(uploads, 'owner:carol', 12 * HOUR)).toBe(0);
  });
});

describe('sweepStaleUploads', () => {
  it('removes unfinished uploads that stopped moving, keeps the ones still moving', async () => {
    upload('stale', { size: 1000, received: 300, hoursAgo: 13, by: 'owner:a' });
    upload('staledeferred', { deferred: true, received: 200, hoursAgo: 13 });
    upload('fresh', { size: 1000, received: 300, hoursAgo: 1, by: 'owner:a' });
    const r = await sweepStaleUploads(dir, 12 * HOUR);
    expect(r).toEqual({ removed: 2, bytesFreed: 500, errors: 0 });
    expect(has('stale')).toBe(false);
    expect(has('stale.info')).toBe(false);
    expect(has('staledeferred')).toBe(false);
    expect(has('fresh')).toBe(true);
    expect(has('fresh.info')).toBe(true);
  });

  it('removes finished parts nobody is joining, but keeps them while the uploader has an upload moving', async () => {
    upload('partdone', { size: 100, received: 100, partial: true, hoursAgo: 13, by: 'owner:a' });
    upload('partwaiting', { size: 100, received: 100, partial: true, hoursAgo: 13, by: 'owner:b' });
    upload('sibling', { size: 100, received: 40, partial: true, hoursAgo: 1, by: 'owner:b' });
    await sweepStaleUploads(dir, 12 * HOUR);
    expect(has('partdone')).toBe(false);
    expect(has('partwaiting')).toBe(true);
    expect(has('sibling')).toBe(true);
  });

  it('removes .info files left after processing, keeps finished whole uploads for the retention cleanup', async () => {
    upload('processed', { size: 100, received: null, hoursAgo: 13 });
    upload('processedfresh', { size: 100, received: null, hoursAgo: 1 });
    upload('pinfailed', { size: 100, received: 100, hoursAgo: 13 });
    upload('final', { size: 100, received: 100, final: true, hoursAgo: 13 });
    await sweepStaleUploads(dir, 12 * HOUR);
    expect(has('processed.info')).toBe(false);
    expect(has('processedfresh.info')).toBe(true);
    expect(has('pinfailed')).toBe(true);
    expect(has('final')).toBe(true);
  });

  it('leaves an upload with a fresh lock alone, and clears a stale lock with its upload', async () => {
    upload('busy', { size: 100, received: 1, hoursAgo: 13, lockHoursAgo: 0 });
    upload('crashed', { size: 100, received: 1, hoursAgo: 13, lockHoursAgo: 13 });
    await sweepStaleUploads(dir, 12 * HOUR);
    expect(has('busy')).toBe(true);
    expect(has('crashed')).toBe(false);
    expect(has('crashed.lock')).toBe(false);
  });

  it('never touches files that are not tus uploads', async () => {
    writeFileSync(path.join(dir, 'chunked-abc'), 'x');
    writeFileSync(path.join(dir, 'simple-abc'), 'x');
    age(path.join(dir, 'chunked-abc'), 100);
    age(path.join(dir, 'simple-abc'), 100);
    await sweepStaleUploads(dir, 12 * HOUR);
    expect(has('chunked-abc')).toBe(true);
    expect(has('simple-abc')).toBe(true);
  });

  it('does nothing when switched off', async () => {
    upload('stale', { size: 100, received: 1, hoursAgo: 100 });
    expect(await sweepStaleUploads(dir, 0)).toEqual({ removed: 0, bytesFreed: 0, errors: 0 });
    expect(has('stale')).toBe(true);
  });

  it('throws for a missing folder (the caller logs it)', async () => {
    await expect(sweepStaleUploads(path.join(dir, 'nope'), HOUR)).rejects.toThrow();
  });
});

describe('freeDiskBytes', () => {
  it('reports the free space of the volume, or null when it cannot be read', async () => {
    const free = await freeDiskBytes(dir);
    expect(typeof free).toBe('number');
    expect(free!).toBeGreaterThan(0);
    expect(await freeDiskBytes(path.join(dir, 'nope'))).toBeNull();
  });
});

describe('uploadTag', () => {
  const ip = { 'X-Real-IP': '203.0.113.9' };

  it('is the owner for token uploads and whole API-key uploads', () => {
    expect(uploadTag('alice', true, true, ip)).toBe('owner:alice');
    expect(uploadTag('alice', true, false, ip)).toBe('owner:alice');
    expect(uploadTag('alice', false, false, ip)).toBe('owner:alice');
  });

  it('is the client address for API-key parts and unknown owners, never the stored address hash', () => {
    process.env.IP_HASH_SECRET = 'unit-secret';
    const tag = uploadTag('alice', false, true, ip);
    expect(tag).toMatch(/^ip:[0-9a-f]{24}$/);
    expect(uploadTag('unknown', true, false, ip)).toBe(tag);
    expect(uploadTag(null, false, false, ip)).toBe(tag);
    expect(uploadTag('bob', false, true, { 'X-Real-IP': '203.0.113.10' })).not.toBe(tag);
  });

  it('is null when neither is known', () => {
    delete process.env.IP_HASH_SECRET;
    expect(uploadTag('alice', false, true, ip)).toBeNull(); // no IP_HASH_SECRET
    process.env.IP_HASH_SECRET = 'unit-secret';
    expect(uploadTag('unknown', false, true, {})).toBeNull();
  });
});

describe('tusdArgs', () => {
  it('holds every upload to MAX_UPLOAD_SIZE through --max-size', () => {
    const config = { ...loadConfig(), maxUploadSize: 5 * 1024 * 1024 * 1024 };
    const args = tusdArgs(config, 4321);
    expect(args[args.indexOf('--max-size') + 1]).toBe(String(5 * 1024 * 1024 * 1024));
    expect(args[args.indexOf('--hooks-http') + 1]).toBe('http://127.0.0.1:4321/tusd-hooks');
    expect(args[args.indexOf('--host') + 1]).toBe('127.0.0.1');
  });

  it('passes 0 (no limit) only for a missing or invalid cap', () => {
    const args = tusdArgs({ ...loadConfig(), maxUploadSize: NaN }, 1);
    expect(args[args.indexOf('--max-size') + 1]).toBe('0');
  });
});
