/**
 * src/ownerProof.ts: the owner's proof for the post link, thumbnail and media
 * replacement. Throwaway keys only; the Hive account read is faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  hivePublicKeyBytes, recoverSigner, proveVideoOwner, ownerProofOk, videoOwnerMessage, clearOwnerProofKeyCache,
  ownerProofAllows, proofFromMetadata, UPLOAD_PERMLINK,
} from '../../src/ownerProof';

// Made by @hiveio/dhive (what the website signs with), from the seed
// "owner-proof-test-vector": the same bytes must come out here.
const VECTOR = {
  pub: 'STM64njgNoRCN5ckyHqryjyZcB3EsjyQAbDPWd4k2NMoWUJghiKMM',
  msg: 'video-owner|replaces|alice|abc12345|1765497600000',
  sig: '1f05cfbf641f4413dbe91a0d4b7bcf85bb6dbecea2b80b89ef42a14b4fd125bf0f6c4a8b709aa8609ba159e73f5609e323b00846ed7e02f414d8eb5c3fd5659fc8',
  other: 'STM5a8BEhAv2155wXg3HsbVLr5o2KxeM12pfy3kKcPfZ6TBhHtbE8',
};
// dhive's PrivateKey.fromSeed(seed) is sha256(seed).
const PRIV = createHash('sha256').update('owner-proof-test-vector').digest();
const OTHER_PRIV = createHash('sha256').update('someone-else').digest();

function hiveSign(priv: Buffer, message: string): string {
  const hash = createHash('sha256').update(message, 'utf8').digest();
  const sig = secp256k1.sign(hash, priv);
  return Buffer.concat([Buffer.from([31 + sig.recovery]), Buffer.from(sig.toCompactRawBytes())]).toString('hex');
}
const proof = (f: { action: string; owner: string; permlink: string }, timestamp = Date.now(), priv = PRIV) => ({
  signature: hiveSign(priv, videoOwnerMessage({ ...f, timestamp })),
  timestamp,
});
const F = { action: 'replaces' as const, owner: 'alice', permlink: 'abc12345' };

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  clearOwnerProofKeyCache();
  fetchMock = vi.fn(async () => ({ json: async () => ({ result: [{ name: 'threespeak', posting: { key_auths: [[VECTOR.pub, 1]] } }] }) }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ['OWNER_PROOF_APPS', 'OWNER_PROOF_ENFORCE', 'OWNER_PROOF_MODE']) delete process.env[k];
  vi.restoreAllMocks();
});

describe('Hive signatures', () => {
  it('recovers the key that made a dhive signature', () => {
    expect(recoverSigner(VECTOR.sig, VECTOR.msg)!.equals(hivePublicKeyBytes(VECTOR.pub)!)).toBe(true);
    expect(recoverSigner(VECTOR.sig, `${VECTOR.msg}x`)!.equals(hivePublicKeyBytes(VECTOR.pub)!)).toBe(false);
    expect(hivePublicKeyBytes(VECTOR.other)!.equals(hivePublicKeyBytes(VECTOR.pub)!)).toBe(false);
  });

  it.each(['', 'zz', '00'.repeat(65), 'g'.repeat(130)])('no signer for %j', (sig) => {
    expect(recoverSigner(sig, VECTOR.msg)).toBeNull();
  });

  it('reads only well-formed public keys', () => {
    expect(hivePublicKeyBytes(VECTOR.pub)!.length).toBe(33);
    expect(hivePublicKeyBytes('STM0OIl')).toBeNull();
    expect(hivePublicKeyBytes('')).toBeNull();
  });
});

describe('proveVideoOwner', () => {
  it("our signer's proof for this action, owner and video holds", async () => {
    expect(await proveVideoOwner(proof(F), F)).toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).params).toEqual([['threespeak']]);
  });

  it.each([
    ['another action', { action: 'hive' as const }],
    ['another owner', { owner: 'mallory' }],
    ['another video', { permlink: 'zzz99999' }],
  ])('a proof for %s does not', async (_l, change) => {
    expect(await proveVideoOwner(proof(F), { ...F, ...change })).toBe(false);
  });

  it('any other key does not', async () => {
    expect(await proveVideoOwner(proof(F, Date.now(), OTHER_PRIV), F)).toBe(false);
  });

  it('older than 10 minutes, or from the future, does not', async () => {
    expect(await proveVideoOwner(proof(F, Date.now() - 11 * 60_000), F)).toBe(false);
    expect(await proveVideoOwner(proof(F, Date.now() + 5 * 60_000), F)).toBe(false);
    expect(await proveVideoOwner(proof(F, Date.now() - 9 * 60_000), F)).toBe(true);
  });

  it.each([
    ['nothing', undefined], ['a string', 'sig'], ['no signature', { timestamp: Date.now() }],
    ['a bad timestamp', { signature: 'ab', timestamp: 'now' }],
  ])('%s is no proof', async (_l, p) => {
    expect(await proveVideoOwner(p, F)).toBe(false);
  });

  it('no proof when the account cannot be read', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    expect(await proveVideoOwner(proof(F), F)).toBe(false);
  });

  it('reads the account once for many proofs', async () => {
    await proveVideoOwner(proof(F), F);
    await proveVideoOwner(proof(F), F);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('ownerProofOk', () => {
  const call = async (appName: string, body: Record<string, unknown>) => {
    const res: any = { statusCode: 200, body: null, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
    const ok = await ownerProofOk({ apiKey: { app_name: appName }, body } as any, res, 'replaces', 'Alice', 'abc12345');
    return { ok, res };
  };

  it("another app's key is not asked for a proof", async () => {
    process.env.OWNER_PROOF_ENFORCE = 'replaces';
    expect((await call('hivesuite', {})).ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the website key without a proof: logged, not refused, unless the action is enforced', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await call('3speak', {})).ok).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('replaces on @alice/abc12345 with no proof (logged)'));

    process.env.OWNER_PROOF_ENFORCE = 'replaces';
    const refused = await call('3speak', {});
    expect(refused.ok).toBe(false);
    expect(refused.res.statusCode).toBe(403);
    expect(refused.res.body).toMatchObject({ code: 'owner_proof_required' });
  });

  it('the website key with a valid proof goes through quietly, even enforced', async () => {
    process.env.OWNER_PROOF_ENFORCE = 'replaces';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await call('3speak', { ownerProof: proof(F) })).ok).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('OWNER_PROOF_MODE=off skips the check', async () => {
    process.env.OWNER_PROOF_ENFORCE = 'replaces';
    process.env.OWNER_PROOF_MODE = 'off';
    expect((await call('3speak', {})).ok).toBe(true);
  });
});

describe('uploads', () => {
  const U = { action: 'upload' as const, owner: 'alice', permlink: UPLOAD_PERMLINK };

  it('tus metadata carries the proof as <signature>:<timestamp>', () => {
    const p = proof(U);
    expect(proofFromMetadata(`${p.signature}:${p.timestamp}`)).toEqual(p);
    for (const bad of [undefined, '', 'abc', `${p.signature}`, `${p.signature}:soon`, `zz${p.signature.slice(2)}:${p.timestamp}`]) {
      expect(proofFromMetadata(bad)).toBeNull();
    }
  });

  it("an upload's proof holds for a long upload (6 h), other actions' for 10 minutes", async () => {
    expect(await proveVideoOwner(proof(U, Date.now() - 5 * 3600_000), U)).toBe(true);
    expect(await proveVideoOwner(proof(U, Date.now() - 7 * 3600_000), U)).toBe(false);
    expect(await proveVideoOwner(proof(F, Date.now() - 30 * 60_000), F)).toBe(false);
  });

  it('ownerProofAllows: only the website key is asked; refused only when enforced', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await ownerProofAllows('hivesuite', 'upload', 'alice', UPLOAD_PERMLINK, null)).toBe(true);
    expect(await ownerProofAllows('3speak', 'upload', 'alice', UPLOAD_PERMLINK, null)).toBe(true);
    process.env.OWNER_PROOF_ENFORCE = 'upload';
    expect(await ownerProofAllows('3speak', 'upload', 'alice', UPLOAD_PERMLINK, null)).toBe(false);
    expect(await ownerProofAllows('3speak', 'upload', 'Alice', UPLOAD_PERMLINK, proof(U))).toBe(true);
    expect(await ownerProofAllows('3speak', 'upload', 'bob', UPLOAD_PERMLINK, proof(U))).toBe(false);
  });
});
