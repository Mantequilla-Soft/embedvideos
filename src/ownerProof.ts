/**
 * The owner's proof for a change to one of their own videos: the Hive post link
 * (POST /video/:permlink/hive), the thumbnail (POST /video/:permlink/thumbnail) and
 * a media replacement (POST /video/:permlink/replaces); and for an upload in an
 * owner's name (action "upload", permlink "new": POST /uploads/token, and an
 * upload made with the key itself, whose tus metadata carries it as
 * `owner_proof: "<signature>:<timestamp>"`).
 *
 * A key that ships in a web page (OWNER_PROOF_APPS, by the key's app_name; default
 * "3speak") says nothing about who is asking. That site asks its own API for this
 * proof right before each change (3speak.tv POST /api/video-owner/signature),
 * which signs it as @threespeak only for an account the browser is verifiably
 * signed in as, over
 *   video-owner|<action>|<owner>|<permlink>|<ms>
 * and sends it in the body as `ownerProof: { signature, timestamp }`, good for 10
 * minutes. Keys of other apps (integrators' own servers) are not asked for one.
 *
 * OWNER_PROOF_ENFORCE lists the actions refused (403) without a valid proof, for
 * example "replaces"; every other action only logs. OWNER_PROOF_MODE=off skips
 * the check entirely.
 *
 * 🚨 Keep videoOwnerMessage() in lockstep with the website's
 * server/video-owner-proof.cjs and the checker's utils/videoOwnerProof.js.
 */
import { createHash } from 'crypto';
import type { Request, Response } from 'express';
import { secp256k1 } from '@noble/curves/secp256k1';

export type OwnerAction = 'hive' | 'thumbnail' | 'replaces' | 'upload';

/** The permlink an upload's proof names: the video has none yet. */
export const UPLOAD_PERMLINK = 'new';

const MAX_AGE_MS = 10 * 60 * 1000;
// An upload's proof is checked again when the last byte arrives (chunked and
// multipart uploads), so it holds for a long upload. It only lets that owner's
// uploads in.
const UPLOAD_MAX_AGE_MS = 6 * 3600 * 1000;
const MAX_FUTURE_MS = 60 * 1000;
const OWNER_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const PERMLINK_RE = /^[A-Za-z0-9._-]{1,255}$/;
const KEYS_TTL_MS = 10 * 60 * 1000;

const list = (v: string | undefined, fallback: string) =>
  String(v ?? fallback).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const proofApps = () => list(process.env.OWNER_PROOF_APPS, '3speak');
const enforced = () => list(process.env.OWNER_PROOF_ENFORCE, '');
const signers = () => list(process.env.OWNER_PROOF_SIGNERS, 'threespeak');
const hiveNodes = () => list(process.env.OWNER_PROOF_HIVE_NODES, 'https://api.hive.blog,https://techcoderx.com,https://api.deathwing.me');
const proofOff = () => String(process.env.OWNER_PROOF_MODE || '').trim().toLowerCase() === 'off';

export const videoOwnerMessage = (f: { action: string; owner: string; permlink: string; timestamp: number }) =>
  ['video-owner', f.action, f.owner, f.permlink, String(f.timestamp)].join('|');

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s: string): Buffer | null {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeros = 0;
  while (zeros < s.length && s[zeros] === '1') zeros += 1;
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

/** The 33 compressed key bytes of a Hive public key ("STM..."), or null. */
export function hivePublicKeyBytes(pub: string): Buffer | null {
  const m = /^[A-Z]{3}([1-9A-HJ-NP-Za-km-z]{40,60})$/.exec(String(pub || ''));
  if (!m) return null;
  const raw = base58Decode(m[1]);
  return raw && raw.length === 37 ? raw.subarray(0, 33) : null;
}

/** The compressed public key that made a Hive signature over `message`, or null. */
export function recoverSigner(signatureHex: string, message: string): Buffer | null {
  try {
    if (!/^[0-9a-f]{130}$/i.test(signatureHex)) return null;
    const b = Buffer.from(signatureHex, 'hex');
    const header = b[0];
    const recovery = header >= 31 ? header - 31 : header - 27;
    if (recovery < 0 || recovery > 3) return null;
    const hash = createHash('sha256').update(message, 'utf8').digest();
    const point = secp256k1.Signature.fromCompact(b.subarray(1)).addRecoveryBit(recovery).recoverPublicKey(hash);
    return Buffer.from(point.toRawBytes(true));
  } catch {
    return null;
  }
}

const keyCache = new Map<string, { keys: Buffer[]; until: number }>();
export function clearOwnerProofKeyCache() { keyCache.clear(); }

async function postingKeys(account: string): Promise<Buffer[]> {
  const hit = keyCache.get(account);
  if (hit && hit.until > Date.now()) return hit.keys;
  for (const node of hiveNodes()) {
    try {
      const r = await fetch(node, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'condenser_api.get_accounts', params: [[account]], id: 1 }),
        signal: AbortSignal.timeout(8000),
      });
      const d: any = await r.json();
      const acc = Array.isArray(d?.result) ? d.result[0] : null;
      if (!acc) continue;
      const keys = (acc.posting?.key_auths || [])
        .map((ka: unknown[]) => hivePublicKeyBytes(String(ka?.[0] ?? '')))
        .filter((k: Buffer | null): k is Buffer => !!k);
      keyCache.set(account, { keys, until: Date.now() + KEYS_TTL_MS });
      return keys;
    } catch {
      // next node
    }
  }
  return [];
}

/** Is `proof` our signer's word that `owner` asked for this change? */
export async function proveVideoOwner(
  proof: unknown,
  f: { action: OwnerAction; owner: string; permlink: string },
  now = Date.now(),
): Promise<boolean> {
  if (!proof || typeof proof !== 'object') return false;
  if (!OWNER_RE.test(f.owner) || !PERMLINK_RE.test(f.permlink)) return false;
  const { signature, timestamp } = proof as { signature?: unknown; timestamp?: unknown };
  const ts = Number(timestamp);
  if (typeof signature !== 'string' || !Number.isSafeInteger(ts)) return false;
  if (now - ts > (f.action === 'upload' ? UPLOAD_MAX_AGE_MS : MAX_AGE_MS) || ts - now > MAX_FUTURE_MS) return false;
  const signer = recoverSigner(signature, videoOwnerMessage({ ...f, timestamp: ts }));
  if (!signer) return false;
  for (const account of signers()) {
    if ((await postingKeys(account)).some((k) => k.equals(signer))) return true;
  }
  return false;
}

/** tus metadata `owner_proof` ("<signature>:<timestamp>") as a proof, or null. */
export function proofFromMetadata(value: unknown): { signature: string; timestamp: number } | null {
  const m = typeof value === 'string' ? /^([0-9a-fA-F]{130}):(\d{10,16})$/.exec(value.trim()) : null;
  return m ? { signature: m[1], timestamp: Number(m[2]) } : null;
}

/**
 * May a request made with the key of app `appName` change (or upload) `owner`'s
 * `permlink`? Only keys of OWNER_PROOF_APPS are asked for `proof`. False only
 * when the action is enforced and the proof does not hold; otherwise logged.
 */
export async function ownerProofAllows(
  appName: unknown,
  action: OwnerAction,
  owner: string,
  permlink: string,
  proof: unknown,
): Promise<boolean> {
  if (proofOff()) return true;
  const app = String(appName || '').toLowerCase();
  if (!proofApps().includes(app)) return true;
  const o = String(owner || '').toLowerCase();
  if (await proveVideoOwner(proof, { action, owner: o, permlink })) return true;
  const enforce = enforced().includes(action);
  const why = proof ? 'an invalid' : 'no';
  console.warn(`[owner-proof] ${action} on @${o.slice(0, 32)}/${String(permlink).slice(0, 64)} with ${why} proof (${enforce ? 'refused' : 'logged'})`);
  return !enforce;
}

/**
 * Checks the body's proof for a change `owner` makes to `permlink`. True to go
 * on; false when it has already answered (403).
 */
export async function ownerProofOk(
  req: Request,
  res: Response,
  action: OwnerAction,
  owner: string,
  permlink: string,
): Promise<boolean> {
  if (await ownerProofAllows((req as any).apiKey?.app_name, action, owner, permlink, req.body?.ownerProof)) return true;
  res.status(403).json({ error: 'Owner proof required', code: 'owner_proof_required' });
  return false;
}
