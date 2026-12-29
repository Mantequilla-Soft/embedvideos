import { MongoClient, Db, Collection } from 'mongodb';
import { VersionUpdate } from '../utils/encoderVersion';

export type VideoStatus =
  | 'uploading'
  | 'processing'
  /**
   * Bytes are in and pinned, but no encode job exists yet: the client asked to
   * defer the encode until publish so the gated decision can still be made.
   *
   * A video only reaches this state when the upload token carried
   * `deferEncode`, and it leaves it via POST /video/:permlink/encode. The
   * sweeper abandons rows that never get there.
   */
  | 'awaiting_encode'
  | 'published'
  | 'failed'
  | 'deleted';

/**
 * Statuses that mean an upload's bytes LANDED, so it uses a daily upload slot
 * (src/utils/uploadLimits.ts).
 *
 * - `processing`: set by processUploadAsync once the file is on disk and
 *   pinned (and again for re-encodes of a landed file).
 * - `awaiting_encode`: a deferred upload, landed and pinned, waiting for its
 *   publish to commission the encode.
 * - `published`: encoded and playable.
 *
 * Left out on purpose:
 * - `uploading`: the bytes are still coming (or never came: an abandoned
 *   upload stays here until the cleanup sweep marks it failed).
 * - `failed`: nothing usable landed, or the encode gave up. The user gets the
 *   slot back and can try again.
 * - `deleted`: removed.
 *
 * There is no `encoding` VIDEO status; that one is a job status (embed-jobs).
 */
export const COUNTED_UPLOAD_STATUSES: VideoStatus[] = ['processing', 'awaiting_encode', 'published'];

/** The fields the daily-limit count reads from a counted upload row. */
export interface CountedUploadRow {
  permlink: string;
  short: boolean;
  frontend_app: string;
  stream_vod?: boolean;
  replaces_existing?: boolean;
  replacesPermlink?: string | null;
  /** Set by the checker's claim-assets when a warm-up handle's upload moved to its new Hive account. */
  owner_claimed_from?: string;
  createdAt: Date;
}

export interface VideoMetadata {
  owner: string;
  permlink: string;
  frontend_app: string;
  status: VideoStatus;
  input_cid: string | null;
  ipfs_pin_endpoint: string | null;
  manifest_cid: string | null;
  thumbnail_url: string | null;
  short: boolean;
  duration: number | null;
  size: number | null;
  encodingProgress: number;
  originalFilename: string | null;
  /**
   * Gated (paid) content: renditions are AES-128 encrypted at encode time and
   * only 3speak-gate can hand a viewer the key. Dispatch is restricted to
   * trusted encoders.
   */
  gated?: boolean;
  /** Video id the gate knows this asset by. Defaults to the permlink. */
  gate_video_id?: string | null;
  /**
   * Named accounts that may watch this gated video without 3Speak Pro.
   * Held here and forwarded to the gate; deliberately never written to the Hive
   * post, so the recipient list is not published on-chain and permanently.
   */
  allowlist?: string[];
  /**
   * Early access: members of the owner's channel (and guests) watch first, and
   * from this moment on the gate treats the video as public for everyone.
   * Forwarded to the gate at registration. Null / absent = members-only for good.
   */
  public_at?: Date | null;
  /**
   * Hold the encode until the client explicitly asks for it.
   *
   * Gating has to be decided before encoding starts, because it is the encoder
   * that encrypts and the output CID is public the moment it is pinned. But the
   * upload begins as soon as the user reaches the details step, which is the
   * same screen the gated toggle lives on — so with eager job creation the file
   * is already committed before the choice can be made.
   *
   * Deferring splits the two: bytes upload immediately (the slow part), and the
   * encode is commissioned at publish (the decision), by which point `gated` is
   * known. Set from the signed token claim only.
   */
  defer_encode?: boolean;
  /**
   * A stream recording published by the hangouts server, verified against its
   * stream records at upload time (see uploadAuth.ts). Never counts toward the
   * daily upload limit. `false` = claimed to be one but not verified. Absent on
   * rows from before the limit existed.
   */
  stream_vod?: boolean;
  /**
   * Uploaded to replace the media of an existing video of the same owner
   * (`replaces_target`), verified against the database at upload time. Free
   * under the daily upload limit (see uploadLimits.ts). Distinct from
   * `replacesPermlink`, which is only set once POST /video/:permlink/replaces
   * registers the swap.
   */
  replaces_existing?: boolean;
  replaces_target?: string | null;
  hive_author: string | null;
  hive_permlink: string | null;
  hive_title: string | null;
  hive_body: string | null;
  hive_tags: string[] | null;
  embed_url: string | null;
  embed_title: string | null;
  /** Keyed hashes of the uploader's address and its /24 (/48); see utils/ipHash.ts. Never the address. */
  uploader_ip_hash?: string | null;
  uploader_net_hash?: string | null;
  listed_on_3speak: boolean;
  processed: boolean;
  processedAt: Date | null;
  views: number;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Set when an author replaced the video file on the Hive post that used to
   * point at this asset. There is no in-place media swap (this collection is
   * insert-only and embed-jobs has a unique {owner,permlink} index), so a
   * replacement is always a NEW row and this one is left orphaned.
   *
   * Deliberately NOT a `status` value: the media here is still valid and
   * playable, so any embed already pointing at this URL keeps working. This
   * only records that nothing on-chain references it any more.
   */
  replaced?: boolean;
  replacedAt?: Date;
  /** Permlink of the asset that superseded this one, when known. */
  replacedBy?: string | null;

  // --- In-place media replacement -------------------------------------------
  // Swapping a video's FILE without touching its Hive post or its position in
  // any feed. A replacement is uploaded as a normal new asset (it has to be:
  // this collection is insert-only and embed-jobs has a unique {owner,permlink}
  // index, so re-uploading onto an existing permlink cannot work). Once that new
  // asset finishes ENCODING, its manifest is copied onto the original row.
  //
  // The original row is what every consumer already points at, so its permlink,
  // createdAt, views, hive_author/hive_permlink and feed position all survive —
  // which is the whole point. Nothing on-chain changes.

  /** On the NEW asset: the ORIGINAL permlink whose media it will replace. */
  replacesPermlink?: string | null;
  /** On the NEW asset: set once its manifest has been copied across. */
  replacementApplied?: boolean;
  /** On the ORIGINAL row: the manifest it served before the swap (kept so the
   *  old media stays identifiable for unpinning, and the swap is reversible). */
  previousManifestCid?: string | null;
  /** On the ORIGINAL row: when its media was last swapped. Also a cache-busting
   *  signal for anything holding a resolved URL for this permlink. */
  mediaUpdatedAt?: Date;
  /** On the NEW asset: the original lives in the LEGACY `videos` collection, not
   *  here, so the swap has to write a legacy-shaped media pointer instead of a
   *  `manifest_cid`. See applyLegacyReplacement in index.ts. */
  replacesLegacy?: boolean;
}

/**
 * What snapie-migrator writes on a video (either collection) once its file has
 * an S3 copy. They describe that one file: when the file changes they must go,
 * or the migrator sees "already has an S3 copy" and never copies the new one.
 * Removed, not nulled: its writes require `s3_url` not to exist.
 */
const S3_COPY_FIELDS = [
  'storage_state', 's3_url', 's3_car_url', 's3_bytes', 's3_files', 's3_migrated_at', 's3_migrated_by',
] as const;

const UNSET_S3_COPY = { $unset: Object.fromEntries(S3_COPY_FIELDS.map((f) => [f, ''])) as Record<string, ''> };

/**
 * A row in the pre-embed `videos` collection — the 2016-2023 back catalogue,
 * ~387k entries, still what the watch API serves for those permlinks.
 *
 * Only the handful of fields the media swap touches or reads are modelled; the
 * real documents carry ~60 more (payout, beneficiaries, curation, …) and none of
 * them are ours to change. Playback hangs entirely off `video_v2`, which is
 * always `ipfs://<manifest cid>/manifest.m3u8` (138,256 rows, no exceptions) —
 * a row whose `video_v2` is not a string answers "Video source not available"
 * even when `ipfs` is set, so `video_v2` is the pointer that matters.
 */
export interface LegacyVideo {
  permlink: string;
  owner: string;
  status: string;
  video_v2?: string | boolean | null;
  ipfs?: string | null;
  duration?: number | null;
  size?: number | null;
  originalFilename?: string | null;
  filename?: string | null;
  /** Written by the media swap so it stays reversible and auditable. */
  previousVideoV2?: string | boolean | null;
  previousStatus?: string | null;
  mediaUpdatedAt?: Date;
  replacedByPermlink?: string | null;
}

export interface User {
  username: string;
  banned: boolean;
  banReason: string | null;
  bannedAt: Date | null;
  bannedBy: string | null;
  uploadRestricted: boolean;
  maxDailyUploads: number | null;
  maxFileSize: number | null;
  stats: {
    totalUploads: number;
    totalStorageUsed: number;
    successfulUploads: number;
    failedUploads: number;
    lastUpload: Date | null;
  };
  premium?: boolean;
  trustLevel: 'new' | 'trusted' | 'verified' | 'restricted';
  adminNotes: string;
  firstSeen: Date;
  lastActivity: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiKey {
  key: string;
  app_name: string;
  owner: string;
  active: boolean;
  createdAt: Date;
  lastUsed: Date | null;
}

export type EncoderAccess = 'managed' | 'community';
export type EncoderTier = 'performance' | 'standard' | 'lite';

export interface Encoder {
  name: string;
  url: string;
  apiKey: string;
  enabled: boolean;
  access?: EncoderAccess;
  tier?: EncoderTier;
  maxFileSize?: number | null;
  /**
   * Cleared for gated (paid) content. Absent or false means this encoder never
   * receives a gated job.
   *
   * This is not about key handling. An encoder cannot transcode what it cannot
   * read, so it necessarily holds the plaintext source of every video it
   * touches. Trust here means "we operate this machine", nothing weaker.
   *
   * Only settable through the admin API. `upsertCommunityEncoder` writes a
   * fixed field whitelist, so a self-registering community node cannot grant
   * itself this flag.
   */
  trusted?: boolean;
  // Community encoder fields
  did?: string;
  displayName?: string;
  hiveAccount?: string;
  peerId?: string;
  commitHash?: string;
  /** Full SHA the encoder reports running. Missing = legacy (non-reporting) encoder. */
  encoderCommit?: string;
  /** Commits behind the encoder's upstream branch, as the encoder last measured it. */
  behindBy?: number;
  versionReportedAt?: Date;
  lastSeenAt?: Date;
  banned?: boolean;
  /**
   * A community encoder that registered itself and has not been enabled by an
   * admin yet. It starts with `enabled: false` and gets no jobs until then;
   * enabling it through the admin API clears this. Encoders registered before
   * this field existed do not have it and keep their `enabled` as it was.
   */
  pendingApproval?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type JobStatus = 'pending' | 'encoding' | 'completed' | 'failed';

export interface VideofixerJobView {
  owner: string;
  permlink: string;
  status: JobStatus;
  lastError: string | null;
  attemptCount: number;
  assignedWorker: string | null;
  /** Encoders that failed this job; retries skip them. Empty for jobs without the field. */
  failedWorkers: string[];
  premium?: boolean;
  short?: boolean;
  createdAt: Date;
  updatedAt: Date;
  webhookReceivedAt: Date | null;
  input_cid: string | null;
  originalFilename: string | null;
  videoStatus: string | null;
}

export interface EncodingJob {
  owner: string;
  permlink: string;
  status: JobStatus;
  assignedWorker: string | null;
  encoderJobId: string | null;
  assignedAt: Date | null;
  attemptCount: number;
  lastError: string | null;
  encodingProgress: number | null;
  encodingStage: string | null;
  webhookReceivedAt: Date | null;
  callbackToken?: string | null;
  // Denormalized for community job claiming
  premium?: boolean;
  short?: boolean;
  fileSize?: number | null;
  /** Gated (paid) content. Restricts dispatch to trusted encoders. */
  gated?: boolean;
  /** Video id the gate knows this asset by; passed through to the encoder. */
  gateVideoId?: string | null;
  /**
   * Encoders that failed, stalled on or rejected this job. Retries skip them
   * when another encoder can take the job. Missing on jobs from before this
   * field existed, which means "none".
   */
  failedWorkers?: string[];
  /**
   * Set by the checker (points shop `encode` item) on a pending job so it is
   * taken before the others: pending jobs are picked by priority, highest
   * first, then oldest first. A job without it sorts after every job that has
   * one (Mongo puts a missing field below any number). Never changes which
   * encoders may take the job.
   */
  priority?: number;
  createdAt: Date;
  updatedAt: Date;
}

/** The order pending jobs are picked in: priority first (missing sorts last), then oldest first. */
export const PENDING_JOB_SORT = { priority: -1, createdAt: 1 } as const;

export class Database {
  private client: MongoClient;
  private db: Db | null = null;
  private collection: Collection<VideoMetadata> | null = null;
  private legacyCollection: Collection<LegacyVideo> | null = null;

  constructor(connectionString: string, dbName: string, collectionName: string) {
    this.client = new MongoClient(connectionString);
  }

  // Create an index but tolerate one that already exists with different options
  // (this DB is shared, and e.g. the embed-encoders `name` index already exists
  // with a collation). IndexOptionsConflict (85) / IndexKeySpecsConflict (86)
  // mean the constraint is already in place — log and continue instead of
  // crashing startup.
  private async ensureIndex(collection: Collection<any>, keys: any, options?: any): Promise<void> {
    try {
      await collection.createIndex(keys, options);
    } catch (err: any) {
      if (err?.code === 85 || err?.code === 86) {
        console.warn(`[mongodb] index ${JSON.stringify(keys)} already exists with different options — keeping existing`);
        return;
      }
      throw err;
    }
  }

  async connect(dbName: string, collectionName: string): Promise<void> {
    await this.client.connect();
    this.db = this.client.db(dbName);
    this.collection = this.db.collection<VideoMetadata>(collectionName);

    // The pre-embed back catalogue. Read-mostly: the only writes we make are the
    // media pointer on a video its own owner is replacing. No index is created
    // here on purpose — this collection predates the service and is shared with
    // the legacy stack, so building one from this process is not our call.
    this.legacyCollection = this.db.collection<LegacyVideo>(
      process.env.LEGACY_VIDEOS_COLLECTION || 'videos'
    );

    // Create indexes (tolerant of pre-existing conflicting definitions)
    await this.ensureIndex(this.collection, { permlink: 1 }, { unique: true });
    // Daily upload limit count: one owner's uploads in the last 24 hours.
    await this.ensureIndex(this.collection, { owner: 1, createdAt: -1 });

    const encodersCollection = this.db.collection<Encoder>('embed-encoders');
    // Names are unique regardless of case, the way the shared production
    // index already is (en, strength 2). Created like that on a fresh
    // database too, so `Encoder-One` and `encoder-one` cannot both exist.
    await this.ensureIndex(encodersCollection, { name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
    await this.ensureIndex(encodersCollection, { did: 1 }, { unique: true, sparse: true });

    // Index for community job claiming (findOneAndUpdate filter)
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    await this.ensureIndex(jobsCollection, { status: 1, premium: 1, short: 1, createdAt: 1 });
    // Managed dispatch: pending jobs by priority, then oldest first.
    await this.ensureIndex(jobsCollection, { status: 1, priority: -1, createdAt: 1 });

    console.log('Connected to MongoDB');
  }

  async createVideoEntry(metadata: VideoMetadata): Promise<void> {
    if (!this.collection) {
      throw new Error('Database not connected');
    }
    await this.collection.insertOne(metadata);
  }

  async videoExists(permlink: string): Promise<boolean> {
    if (!this.collection) {
      throw new Error('Database not connected');
    }
    return (await this.collection.countDocuments({ permlink }, { limit: 1 })) > 0;
  }

  /** `fileChanged`: the update points the video at a different file, so its S3 copy fields are removed with it. */
  async updateVideoStatus(
    permlink: string,
    status: VideoStatus,
    additionalData?: Partial<VideoMetadata>,
    { fileChanged = false }: { fileChanged?: boolean } = {}
  ): Promise<void> {
    if (!this.collection) {
      throw new Error('Database not connected');
    }
    await this.collection.updateOne(
      { permlink },
      {
        $set: { status, updatedAt: new Date(), ...additionalData },
        ...(fileChanged ? UNSET_S3_COPY : {}),
      }
    );
  }

  /**
   * Replacements that have finished encoding but whose media has not yet been
   * copied onto the video they replace.
   *
   * Needed because encode-completion webhooks are delivered to WEBHOOK_URL
   * (embed.3speak.tv), which is a different deployment from the host that
   * accepted the upload — so the completion handler that would apply the swap
   * may never run here. A sweeper picks these up regardless of which host
   * published them, and also covers a webhook that was simply lost.
   */
  async getPendingReplacements(limit = 25): Promise<VideoMetadata[]> {
    if (!this.collection) throw new Error('Database not connected');
    return this.collection
      .find({
        replacesPermlink: { $exists: true, $ne: null },
        replacementApplied: { $ne: true },
        status: 'published',
        manifest_cid: { $exists: true, $ne: null },
      } as any)
      .limit(limit)
      .toArray();
  }

  async getVideo(permlink: string): Promise<VideoMetadata | null> {
    if (!this.collection) {
      throw new Error('Database not connected');
    }
    return this.collection.findOne({ permlink });
  }

  /** Look a permlink up in the LEGACY `videos` collection. */
  async getLegacyVideo(permlink: string): Promise<LegacyVideo | null> {
    if (!this.legacyCollection) {
      throw new Error('Database not connected');
    }
    return this.legacyCollection.findOne({ permlink });
  }

  /**
   * Point a legacy row at new media.
   *
   * Deliberately narrow: it only ever `$set`s the fields passed in, and the
   * caller only passes ones that describe the FILE (plus the audit trail). The
   * legacy documents carry payout, beneficiary and curation state that belongs
   * to the legacy stack, and a broad update here would be a bad neighbour.
   *
   * `fileChanged` also removes the S3 copy fields, which describe the old file.
   */
  async updateLegacyVideoMedia(
    permlink: string,
    fields: Partial<LegacyVideo>,
    { fileChanged = false }: { fileChanged?: boolean } = {}
  ): Promise<void> {
    if (!this.legacyCollection) {
      throw new Error('Database not connected');
    }
    await this.legacyCollection.updateOne(
      { permlink },
      {
        $set: { ...fields, updatedAt: new Date() } as any,
        ...(fileChanged ? UNSET_S3_COPY : {}),
      }
    );
  }

  async getStaleUploads(hoursOld: number): Promise<VideoMetadata[]> {
    if (!this.collection) {
      throw new Error('Database not connected');
    }
    const cutoffDate = new Date(Date.now() - hoursOld * 60 * 60 * 1000);
    return this.collection.find({
      status: 'uploading',
      createdAt: { $lt: cutoffDate }
    }).toArray();
  }

  async getStaleProcessing(hoursOld: number): Promise<VideoMetadata[]> {
    if (!this.collection) {
      throw new Error('Database not connected');
    }
    const cutoffDate = new Date(Date.now() - hoursOld * 60 * 60 * 1000);
    return this.collection.find({
      status: 'processing',
      updatedAt: { $lt: cutoffDate }
    }).toArray();
  }

  /**
   * Deferred uploads whose publish never came (the user closed the tab on the
   * details step). Their input file is still pinned, so they cost storage until
   * they are swept.
   */
  async getAbandonedDeferred(hoursOld: number): Promise<VideoMetadata[]> {
    if (!this.collection) {
      throw new Error('Database not connected');
    }
    const cutoffDate = new Date(Date.now() - hoursOld * 60 * 60 * 1000);
    return this.collection.find({
      status: 'awaiting_encode',
      updatedAt: { $lt: cutoffDate }
    }).toArray();
  }

  /**
   * Deferred uploads whose finalize signal (POST /video/:permlink/encode)
   * never arrived, even though the owner demonstrably finished publishing —
   * a Hive post already references this asset. A flaky frontend that drops
   * that one call shouldn't strand an otherwise-published video for the full
   * abandon window, so this runs on a much shorter clock and is restricted to
   * rows with proof of publish: `hive_permlink` only gets set by
   * POST /video/:permlink/hive, which happens as part of the same publish
   * flow. Rows with no Hive post are left for getAbandonedDeferred — that's
   * genuine abandonment (tab closed on the details step), not a dropped
   * signal, and shouldn't burn encoder time.
   */
  async getHealableDeferred(minutesIdle: number): Promise<VideoMetadata[]> {
    if (!this.collection) {
      throw new Error('Database not connected');
    }
    const cutoffDate = new Date(Date.now() - minutesIdle * 60 * 1000);
    return this.collection.find({
      status: 'awaiting_encode',
      hive_permlink: { $ne: null },
      updatedAt: { $lt: cutoffDate }
    } as any).toArray();
  }

  // API Key Management Methods
  async createApiKey(apiKey: ApiKey): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const keysCollection = this.db.collection<ApiKey>('embed-api-keys');
    await keysCollection.insertOne(apiKey);
  }

  async getApiKey(key: string): Promise<ApiKey | null> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const keysCollection = this.db.collection<ApiKey>('embed-api-keys');
    return keysCollection.findOne({ key });
  }

  async getAllApiKeys(): Promise<ApiKey[]> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const keysCollection = this.db.collection<ApiKey>('embed-api-keys');
    return keysCollection.find({}).sort({ createdAt: -1 }).toArray();
  }

  async updateApiKeyStatus(key: string, active: boolean): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const keysCollection = this.db.collection<ApiKey>('embed-api-keys');
    await keysCollection.updateOne({ key }, { $set: { active } });
  }

  async updateApiKeyLastUsed(key: string): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const keysCollection = this.db.collection<ApiKey>('embed-api-keys');
    await keysCollection.updateOne({ key }, { $set: { lastUsed: new Date() } });
  }

  // User Stats Methods
  async incrementUserUpload(username: string, fileSize: number): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const usersCollection = this.db.collection<User>('embed-users');
    await usersCollection.updateOne(
      { username },
      {
        $inc: {
          'stats.totalUploads': 1,
          'stats.totalStorageUsed': fileSize
        },
        $set: {
          'stats.lastUpload': new Date(),
          lastActivity: new Date(),
          updatedAt: new Date()
        }
      }
    );
  }

  async incrementUserSuccess(username: string): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const usersCollection = this.db.collection<User>('embed-users');
    await usersCollection.updateOne(
      { username },
      {
        $inc: { 'stats.successfulUploads': 1 },
        $set: {
          lastActivity: new Date(),
          updatedAt: new Date()
        }
      }
    );
  }

  async incrementUserFailure(username: string): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const usersCollection = this.db.collection<User>('embed-users');
    await usersCollection.updateOne(
      { username },
      {
        $inc: { 'stats.failedUploads': 1 },
        $set: {
          lastActivity: new Date(),
          updatedAt: new Date()
        }
      }
    );
  }

  // Encoding Job Management Methods
  async createJob(job: EncodingJob): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    
    // Ensure unique compound index exists
    await jobsCollection.createIndex({ owner: 1, permlink: 1 }, { unique: true });
    
    await jobsCollection.insertOne(job);
  }

  async getJob(owner: string, permlink: string): Promise<EncodingJob | null> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    return jobsCollection.findOne({ owner, permlink });
  }

  async getPendingJobs(limit: number = 10): Promise<EncodingJob[]> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    return jobsCollection
      .find({ status: 'pending' })
      .sort(PENDING_JOB_SORT)
      .limit(limit)
      .toArray();
  }

  /**
   * Atomically claim the next pending managed job (premium or free, non-short or short),
   * highest `priority` first, then oldest first (PENDING_JOB_SORT).
   * Uses findOneAndUpdate so two concurrent dispatchers cannot claim the same job.
   * Returns null if no pending job matches.
   */
  async claimNextManagedJob(filter: { premium?: boolean; short?: boolean }): Promise<EncodingJob | null> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    const query: any = { status: 'pending' };
    if (filter.premium !== undefined) query.premium = filter.premium;
    if (filter.short !== undefined) query.short = filter.short;

    return jobsCollection.findOneAndUpdate(
      query,
      { $set: { status: 'encoding' as JobStatus, updatedAt: new Date() } },
      { sort: PENDING_JOB_SORT, returnDocument: 'after' }
    );
  }

  async updateJobStatus(
    owner: string,
    permlink: string,
    status: JobStatus,
    additionalData?: Partial<EncodingJob>
  ): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    await jobsCollection.updateOne(
      { owner, permlink },
      { $set: { status, updatedAt: new Date(), ...additionalData } }
    );
  }

  /**
   * Record an encoder's progress ping, but only while the job is still being
   * encoded and its video is still processing. A ping can arrive after the
   * completion (or failure) webhook; writing it unconditionally put a
   * published video back to 'processing'. Returns false when the ping was late.
   */
  async recordEncodingProgress(owner: string, permlink: string, progress: number, stage: string | null): Promise<boolean> {
    if (!this.db || !this.collection) {
      throw new Error('Database not connected');
    }
    const now = new Date();
    const job = await this.db.collection<EncodingJob>('embed-jobs').updateOne(
      { owner, permlink, status: 'encoding' },
      { $set: { encodingProgress: progress, encodingStage: stage, updatedAt: now } }
    );
    if (job.matchedCount === 0) return false;
    await this.collection.updateOne(
      { permlink, status: 'processing' },
      { $set: { encodingProgress: progress, updatedAt: now } }
    );
    return true;
  }

  async incrementJobAttempt(owner: string, permlink: string, failedWorker: string | null = null): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    await jobsCollection.updateOne(
      { owner, permlink },
      {
        $inc: { attemptCount: 1 },
        $set: { updatedAt: new Date() },
        ...(failedWorker && { $addToSet: { failedWorkers: failedWorker } }),
      }
    );
  }

  async resetJob(owner: string, permlink: string): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    await jobsCollection.updateOne(
      { owner, permlink },
      {
        $set: {
          status: 'pending',
          attemptCount: 0,
          assignedWorker: null,
          encoderJobId: null,
          assignedAt: null,
          lastError: null,
          encodingProgress: null,
          encodingStage: null,
          updatedAt: new Date(),
        },
        // A reset is a fresh start: the attempt budget and the exclusions go together.
        $unset: { failedWorkers: '' },
      }
    );
  }

  async resetStalledJob(owner: string, permlink: string, stalledWorker: string | null): Promise<boolean> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    const result = await jobsCollection.updateOne(
      { owner, permlink, status: 'encoding' },
      {
        $set: {
          status: 'pending',
          assignedWorker: null,
          encoderJobId: null,
          assignedAt: null,
          lastError: 'Reset due to stall (no progress update)',
          encodingProgress: null,
          encodingStage: null,
          updatedAt: new Date(),
        },
        $inc: { attemptCount: 1 },
        ...(stalledWorker && { $addToSet: { failedWorkers: stalledWorker } }),
      }
    );
    return result.modifiedCount > 0;
  }

  async failStalledJob(owner: string, permlink: string, error: string): Promise<boolean> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    const result = await jobsCollection.updateOne(
      { owner, permlink, status: 'encoding' },
      {
        $set: {
          status: 'failed',
          lastError: error,
          updatedAt: new Date(),
        },
      }
    );
    return result.modifiedCount > 0;
  }

  async getStalledJobs(minutesOld: number): Promise<EncodingJob[]> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const cutoffDate = new Date(Date.now() - minutesOld * 60 * 1000);
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    return jobsCollection.find({
      status: 'encoding',
      updatedAt: { $lt: cutoffDate }
    }).toArray();
  }

  async getCompletedJobStats(since: Date): Promise<EncodingJob[]> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    return jobsCollection.find({
      status: { $in: ['completed', 'failed'] },
      updatedAt: { $gte: since }
    }).toArray();
  }

  /**
   * Enriched job listing for the videofixer repair tool — joins each job
   * with its video doc so a caller can triage without extra round trips.
   */
  async getJobsForVideofixer(status: JobStatus, limit = 20): Promise<VideofixerJobView[]> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    return jobsCollection.aggregate<VideofixerJobView>([
      { $match: { status } },
      { $sort: { updatedAt: -1 } },
      { $limit: limit },
      { $lookup: { from: 'embed-video', localField: 'permlink', foreignField: 'permlink', as: 'video' } },
      { $unwind: { path: '$video', preserveNullAndEmptyArrays: true } },
      { $project: {
          _id: 0, owner: 1, permlink: 1, status: 1, lastError: 1, attemptCount: 1,
          assignedWorker: 1, failedWorkers: { $ifNull: ['$failedWorkers', []] },
          premium: 1, short: 1, createdAt: 1, updatedAt: 1, webhookReceivedAt: 1,
          input_cid: '$video.input_cid', originalFilename: '$video.originalFilename', videoStatus: '$video.status',
        } },
    ]).toArray();
  }

  // User management methods
  async getUser(username: string): Promise<User | null> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const usersCollection = this.db.collection<User>('embed-users');
    return usersCollection.findOne({ username });
  }

  async createUser(user: User): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const usersCollection = this.db.collection<User>('embed-users');
    await usersCollection.insertOne(user);
  }

  async getAllUsers(limit: number = 50, skip: number = 0, search?: string): Promise<User[]> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const usersCollection = this.db.collection<User>('embed-users');
    
    const query = search 
      ? { username: { $regex: search, $options: 'i' } }
      : {};
    
    return usersCollection
      .find(query)
      .sort({ lastActivity: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();
  }

  async banUser(username: string, banned: boolean): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const usersCollection = this.db.collection<User>('embed-users');
    await usersCollection.updateOne(
      { username },
      { $set: { banned, updatedAt: new Date() } }
    );
  }

  // Daily upload limit lookups

  /**
   * One owner's uploads since `since` whose bytes landed (COUNTED_UPLOAD_STATUSES),
   * oldest first. The limiter splits them into videos/shorts and drops stream
   * VODs and free replacements itself. Not capped: a cap applied before that
   * split would let exempt rows crowd ordinary uploads out of the count, and
   * one owner's last 24 hours is a small result.
   */
  async getRecentCountedUploads(owner: string, since: Date): Promise<CountedUploadRow[]> {
    if (!this.collection) {
      throw new Error('Database not connected');
    }
    return this.collection
      .find(
        { owner, createdAt: { $gte: since }, status: { $in: COUNTED_UPLOAD_STATUSES } },
        { projection: { _id: 0, permlink: 1, short: 1, frontend_app: 1, stream_vod: 1, replaces_existing: 1, replacesPermlink: 1, owner_claimed_from: 1, createdAt: 1 } }
      )
      .sort({ createdAt: 1 })
      .toArray() as unknown as Promise<CountedUploadRow[]>;
  }

  /**
   * Did `host` really stream in room `roomName`? Both collections are written by
   * the hangouts server (live.3speak.tv) into this database, server side only:
   * `stream-stats` (kept, written via the checker on viewer/peak events) and
   * `stream-golive` (written when the stream goes live, TTL 2 days). Either one
   * is proof; a VOD is published from the room it was recorded in, and its
   * permlink IS the room name.
   */
  async streamRecordExists(host: string, roomName: string): Promise<boolean> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const [stats, golive] = await Promise.all([
      this.db.collection('stream-stats').findOne({ host, roomName }, { projection: { _id: 1 } }),
      this.db.collection('stream-golive').findOne({ owner: host, roomName }, { projection: { _id: 1 } }),
    ]);
    return !!(stats || golive);
  }

  // Premium User Methods

  async isUserPremium(username: string): Promise<boolean> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const usersCollection = this.db.collection<User>('embed-users');
    const user = await usersCollection.findOne({ username });
    return user?.premium ?? false;
  }

  async setUserPremium(username: string, premium: boolean): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const usersCollection = this.db.collection<User>('embed-users');
    const result = await usersCollection.updateOne(
      { username },
      { $set: { premium, updatedAt: new Date() } }
    );
    if (result.matchedCount === 0) {
      throw new Error(`User not found: ${username}`);
    }
  }

  // Encoder Management Methods
  async getAllEncoders(): Promise<Encoder[]> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const encodersCollection = this.db.collection<Encoder>('embed-encoders');
    return encodersCollection.find({}).sort({ createdAt: 1 }).toArray();
  }

  async getEncoder(name: string): Promise<Encoder | null> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const encodersCollection = this.db.collection<Encoder>('embed-encoders');
    return encodersCollection.findOne({ name });
  }

  async createEncoder(encoder: Encoder): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const encodersCollection = this.db.collection<Encoder>('embed-encoders');
    await encodersCollection.insertOne(encoder);
  }

  async updateEncoder(name: string, data: Partial<Encoder>): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const encodersCollection = this.db.collection<Encoder>('embed-encoders');
    await encodersCollection.updateOne(
      { name },
      { $set: { ...data, updatedAt: new Date() } }
    );
  }

  async deleteEncoder(name: string): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const encodersCollection = this.db.collection<Encoder>('embed-encoders');
    await encodersCollection.deleteOne({ name });
  }

  // Community encoder methods

  async getEncoderByDid(did: string): Promise<Encoder | null> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const encodersCollection = this.db.collection<Encoder>('embed-encoders');
    return encodersCollection.findOne({ did });
  }

  async upsertCommunityEncoder(did: string, data: {
    name?: string;
    hiveAccount?: string;
    peerId?: string;
    commitHash?: string;
  }, version: VersionUpdate): Promise<Encoder> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const encodersCollection = this.db.collection<Encoder>('embed-encoders');
    const now = new Date();
    // Name is always derived from DID — stable, unique, not user-controlled
    const stableName = `community-${did.slice(-12)}`;

    const result = await encodersCollection.findOneAndUpdate(
      { did },
      {
        $set: {
          ...(data.name !== undefined && { displayName: data.name }),
          ...(data.hiveAccount !== undefined && { hiveAccount: data.hiveAccount }),
          ...(data.peerId !== undefined && { peerId: data.peerId }),
          ...(data.commitHash !== undefined && { commitHash: data.commitHash }),
          ...version.$set,
          lastSeenAt: now,
          updatedAt: now,
        },
        ...(Object.keys(version.$unset).length > 0 && { $unset: version.$unset }),
        $setOnInsert: {
          name: stableName,
          did,
          url: '',
          apiKey: '',
          // A new node gets no jobs until an admin enables it. Only set on
          // insert, so a re-registration never changes what an admin decided.
          enabled: false,
          pendingApproval: true,
          access: 'community' as EncoderAccess,
          tier: 'lite' as EncoderTier,
          banned: false,
          maxFileSize: null,
          createdAt: now,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    return result!;
  }

  async updateEncoderLastSeen(did: string, version?: VersionUpdate): Promise<void> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const encodersCollection = this.db.collection<Encoder>('embed-encoders');
    await encodersCollection.updateOne(
      { did },
      {
        $set: { ...version?.$set, lastSeenAt: new Date() },
        ...(version && Object.keys(version.$unset).length > 0 && { $unset: version.$unset }),
      }
    );
  }

  async claimNextCommunityJob(encoderName: string, maxFileSize: number | null): Promise<EncodingJob | null> {
    if (!this.db) {
      throw new Error('Database not connected');
    }
    const jobsCollection = this.db.collection<EncodingJob>('embed-jobs');
    const now = new Date();

    // Require explicit premium: false and short: false — reject legacy jobs
    // that lack these fields to prevent leaking premium/short work
    const filter: any = {
      status: 'pending',
      premium: false,
      short: false,
      // Gated (paid) work never reaches a community node. Note this uses
      // $ne rather than an explicit `false` like the two above: `gated` is a
      // new field, so every pre-existing pending job lacks it, and demanding
      // `gated: false` would strand all of them. Absence means "not gated",
      // which is the safe reading for a field that did not exist before.
      // The myJob handler re-checks the video after claiming, so a job that
      // somehow missed this denormalisation still cannot leak.
      gated: { $ne: true },
      // Don't hand a job back to the encoder that already failed it; another
      // community node or a managed encoder can take it. $ne on an array field
      // also matches jobs without the field, so older jobs are unaffected.
      failedWorkers: { $ne: encoderName },
    };

    // Capped encoders only claim jobs with known size within bounds
    // Uncapped encoders accept any size (including unknown)
    if (maxFileSize != null) {
      filter.fileSize = { $gt: 0, $lte: maxFileSize };
    }

    const callbackToken = require('crypto').randomBytes(32).toString('hex');
    const result = await jobsCollection.findOneAndUpdate(
      filter,
      {
        $set: {
          status: 'encoding' as JobStatus,
          assignedWorker: encoderName,
          assignedAt: now,
          updatedAt: now,
          callbackToken,
        },
      },
      { sort: PENDING_JOB_SORT, returnDocument: 'after' }
    );

    return result;
  }

  // Upload Token single-use tracking
  // Uses a lightweight collection with TTL index for automatic cleanup

  async initUploadTokenCollection(): Promise<void> {
    if (!this.db) throw new Error('Database not connected');
    const col = this.db.collection('embed-upload-tokens');
    // Auto-delete consumed tokens after 24h (cleanup safety net)
    await col.createIndex({ consumedAt: 1 }, { expireAfterSeconds: 86400 });
    // Also expire by the token's own expiry
    await col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await col.createIndex({ jti: 1 }, { unique: true });
  }

  /**
   * Try to consume a token (mark as used). Returns true if successful,
   * false if the token was already consumed.
   * Uses atomic upsert to prevent race conditions.
   */
  async consumeUploadToken(jti: string, expiresAt: Date): Promise<boolean> {
    if (!this.db) throw new Error('Database not connected');
    const col = this.db.collection('embed-upload-tokens');
    try {
      await col.insertOne({
        jti,
        consumedAt: new Date(),
        expiresAt,
      });
      return true; // Token consumed successfully (first use)
    } catch (err: any) {
      if (err?.code === 11000) {
        return false; // Duplicate key — token already consumed
      }
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
