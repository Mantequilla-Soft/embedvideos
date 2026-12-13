import { promises as fsp } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { clientIpFrom, ipHashes } from './ipHash';

/**
 * What the tus upload folder holds, read straight from disk.
 *
 * tusd's file store keeps each upload as `<id>` (the bytes received so far) and
 * `<id>.info` (JSON: Size, SizeIsDeferred, IsPartial, IsFinal, MetaData). The
 * offset is not written into the .info file: it is the size of `<id>`. Once
 * post-finish has pinned an upload it deletes `<id>`, so only the .info is left.
 *
 * The pre-create hook writes who started each upload into its MetaData
 * (`upload_by`), which is how unfinished uploads are counted per uploader, and
 * the stale-upload sweep removes uploads that stopped moving.
 */

/** MetaData key the pre-create hook stores the uploader tag under. */
export const UPLOAD_BY_KEY = 'upload_by';

export interface StoredUpload {
  id: string;
  /** Declared length (0 while deferred). */
  size: number;
  sizeIsDeferred: boolean;
  isPartial: boolean;
  isFinal: boolean;
  uploadBy: string | null;
  /** Bytes on disk, or null when the data file is gone (already processed). */
  received: number | null;
  /** Last time the upload moved: newest mtime of its data and .info files. */
  lastActivity: number;
  /** mtime of a tusd lock file for this upload, or null when there is none. */
  lockedAt: number | null;
}

/** Still waiting for bytes: a deferred length, or fewer bytes than declared. */
export function isUnfinished(u: StoredUpload): boolean {
  if (u.received === null) return false;
  return u.sizeIsDeferred || u.received < u.size;
}

/**
 * Every tus upload in `dir`. Entries that are not regular files, or whose .info
 * cannot be read or parsed (tusd may be writing it), are skipped.
 */
export async function listTusUploads(dir: string): Promise<StoredUpload[]> {
  const names = await fsp.readdir(dir);
  const present = new Set(names);
  const uploads: StoredUpload[] = [];
  await Promise.all(names.filter((n) => n.endsWith('.info') && n.length > 5).map(async (name) => {
    const id = name.slice(0, -5);
    try {
      const infoStat = await fsp.lstat(path.join(dir, name));
      if (!infoStat.isFile()) return;
      const info = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'));
      if (!info || typeof info !== 'object') return;
      let received: number | null = null;
      let lastActivity = infoStat.mtimeMs;
      if (present.has(id)) {
        const dataStat = await fsp.lstat(path.join(dir, id));
        if (!dataStat.isFile()) return;
        received = dataStat.size;
        lastActivity = Math.max(lastActivity, dataStat.mtimeMs);
      }
      let lockedAt: number | null = null;
      if (present.has(`${id}.lock`)) {
        try { lockedAt = (await fsp.lstat(path.join(dir, `${id}.lock`))).mtimeMs; } catch { /* released meanwhile */ }
      }
      const tag = info.MetaData?.[UPLOAD_BY_KEY];
      uploads.push({
        id,
        size: typeof info.Size === 'number' && info.Size > 0 ? info.Size : 0,
        sizeIsDeferred: info.SizeIsDeferred === true,
        isPartial: info.IsPartial === true,
        isFinal: info.IsFinal === true,
        uploadBy: typeof tag === 'string' && tag ? tag : null,
        received,
        lastActivity,
        lockedAt,
      });
    } catch {
      /* gone or half-written: skip */
    }
  }));
  return uploads;
}

/** Unfinished uploads by `tag` that moved within the last `windowMs`. */
export function countActiveUnfinished(uploads: StoredUpload[], tag: string, windowMs: number, now = Date.now()): number {
  return uploads.filter((u) => u.uploadBy === tag && isUnfinished(u) && now - u.lastActivity < windowMs).length;
}

export interface StaleSweepResult {
  removed: number;
  bytesFreed: number;
  errors: number;
}

/**
 * Removes tus uploads that stopped moving at least `staleMs` ago:
 *  - unfinished uploads (no bytes for that long; the client starts a new one),
 *  - finished parts of a parallel upload, unless the same uploader still has
 *    an upload moving (a part waits for its siblings before the final upload
 *    joins them; once joined, the parts are not read again),
 *  - .info files whose data was already processed and removed.
 * A finished whole upload whose data is still there (being pinned, or its pin
 * failed) is left to the retention cleanup. So is anything with a fresh lock.
 */
export async function sweepStaleUploads(dir: string, staleMs: number, now = Date.now()): Promise<StaleSweepResult> {
  const result: StaleSweepResult = { removed: 0, bytesFreed: 0, errors: 0 };
  if (!(staleMs > 0)) return result;
  const uploads = await listTusUploads(dir);
  const idle = (u: StoredUpload) => now - u.lastActivity >= staleMs;
  const moving = new Set(uploads.filter((u) => isUnfinished(u) && !idle(u)).map((u) => u.uploadBy ?? ''));

  for (const u of uploads) {
    if (!idle(u)) continue;
    if (u.lockedAt !== null && now - u.lockedAt < staleMs) continue;
    const remove = u.received === null
      || isUnfinished(u)
      || (u.isPartial && !moving.has(u.uploadBy ?? ''));
    if (!remove) continue;
    try {
      // Data first: a .info left behind is still found (and removed) next time.
      if (u.received !== null) await unlinkIfPresent(path.join(dir, u.id));
      await unlinkIfPresent(path.join(dir, `${u.id}.info`));
      if (u.lockedAt !== null) await unlinkIfPresent(path.join(dir, `${u.id}.lock`));
      result.removed += 1;
      result.bytesFreed += u.received ?? 0;
    } catch {
      result.errors += 1;
    }
  }
  return result;
}

async function unlinkIfPresent(p: string): Promise<void> {
  try {
    await fsp.unlink(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
}

/** Bytes available to this process on the volume holding `dir`, or null when unknown. */
export async function freeDiskBytes(dir: string): Promise<number | null> {
  try {
    const st = await fsp.statfs(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

/**
 * Who an upload counts against for the unfinished-upload cap.
 *
 * The owner, when it is vouched for: a signed upload token names it, and a
 * whole upload through an API key has passed the owner checks. The parts of a
 * parallel upload through an API key name no verified owner (they are checked
 * with the final upload), so they count against the client address instead;
 * otherwise anyone holding the key could use up another account's allowance.
 * Null when neither is known (the cap is then not applied).
 */
export function uploadTag(
  owner: string | null | undefined,
  viaToken: boolean,
  isPartial: boolean,
  headers: Record<string, string | string[] | undefined> | null | undefined,
): string | null {
  if (owner && owner !== 'unknown' && (viaToken || !isPartial)) return `owner:${owner}`;
  const { uploader_ip_hash: ipHash } = ipHashes(clientIpFrom(headers));
  if (!ipHash) return null;
  // Not the stored uploader_ip_hash itself: this tag is readable in the
  // upload's metadata, and must not match the database field.
  return `ip:${crypto.createHash('sha256').update(`upload-by:${ipHash}`).digest('hex').slice(0, 24)}`;
}
