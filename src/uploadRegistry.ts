/**
 * In-memory registry for chunked asset uploads (upload_asset_begin/chunk/finish).
 *
 * Bounds what any one user, and the server as a whole, can hold in memory:
 *  - per-user and global count of open uploads,
 *  - per-user and global total buffered characters, chunks and metadata alike,
 *  - a longest length for the metadata,
 *  - expiry after `idleMs` with no activity (every chunk refreshes it), and
 *    after `maxAgeMs` whatever the activity.
 *
 * An upload being finished still holds its buffers, so it stays charged until
 * that call returns: it is not expired, aborted or added to.
 *
 * New uploads are REFUSED at a cap — a user's open upload is never evicted to
 * make room for someone else's. Uploads are bound to the user who began them.
 */
export interface UploadLimits {
  perUserCount: number;
  perUserChars: number;
  globalCount: number;
  globalChars: number;
  /** Max base64 characters for ONE upload (the 50MB document cap). */
  maxUploadChars: number;
  /** Highest accepted chunk index; derived from maxUploadChars and MIN_CHUNK_CHARS. */
  maxChunks: number;
  /** Bookkeeping cost charged per stored chunk toward the caps. */
  chunkOverheadChars: number;
  idleMs: number;
  /** Longest an upload may stay open. */
  maxAgeMs?: number;
  /** Longest single metadata string, and all of one upload's metadata together. */
  maxStringChars?: number;
  maxMetadataChars?: number;
  /** Part of globalChars that only owners holding at most `ordinaryOwnerChars` may use. */
  reserveChars?: number;
  ordinaryOwnerChars?: number;
}

/** Smallest chunk size clients are expected to use; bounds the chunk count. */
export const MIN_CHUNK_CHARS = 8192;
/** Bookkeeping cost (Map entry, string header) charged per stored chunk. */
export const CHUNK_OVERHEAD_CHARS = 128;

export const DEFAULT_UPLOAD_LIMITS: UploadLimits = {
  perUserCount: 5,
  // One maximum-size upload and a few ordinary ones.
  perUserChars: 90 * 1024 * 1024,
  globalCount: 100,
  globalChars: 400 * 1024 * 1024,
  // 70M chars of base64 ≈ 52MB of file: enough for the 50MB document cap.
  maxUploadChars: 70 * 1024 * 1024,
  maxChunks: Math.ceil((70 * 1024 * 1024) / MIN_CHUNK_CHARS),
  chunkOverheadChars: CHUNK_OVERHEAD_CHARS,
  idleMs: 10 * 60 * 1000,
  // The largest upload over a 100 kbit/s line takes about 100 minutes.
  maxAgeMs: 2 * 60 * 60 * 1000,
  maxStringChars: 4096,
  maxMetadataChars: 16 * 1024,
  // 20M chars covers any 10MB image.
  reserveChars: 100 * 1024 * 1024,
  ordinaryOwnerChars: 20 * 1024 * 1024,
};

export class UploadLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadLimitError";
  }
}

export interface UploadEntry {
  owner: string;
  chunks: Map<number, string>;
  lastActivity: number;
  totalBufferedBytes: number;
  /** True while upload_asset_finish is running. */
  finishing?: boolean;
}

/** What the registry itself remembers about an entry. */
interface Bookkeeping {
  createdAt: number;
  metadataChars: number;
}

/** Lengths of every string the caller stored on the entry (`owner` comes from the server). */
function metadataStrings(entry: UploadEntry): number[] {
  return Object.entries(entry)
    .filter(([key]) => key !== "owner")
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.length);
}

export class UploadRegistry<T extends UploadEntry> {
  private readonly map = new Map<string, T>();
  private readonly books = new WeakMap<T, Bookkeeping>();
  private timer: NodeJS.Timeout | undefined;
  private readonly limits: Required<UploadLimits>;

  constructor(limits: UploadLimits = DEFAULT_UPLOAD_LIMITS) {
    const d = DEFAULT_UPLOAD_LIMITS as Required<UploadLimits>;
    this.limits = {
      maxAgeMs: d.maxAgeMs,
      maxStringChars: d.maxStringChars,
      maxMetadataChars: d.maxMetadataChars,
      reserveChars: 0,
      ordinaryOwnerChars: 0,
      ...limits,
    };
  }

  /** Drops expired uploads periodically so abandoned buffers are released without waiting for the next call. */
  startSweeper(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.expireIdle(), 60_000);
    this.timer.unref();
  }

  get size(): number {
    return this.map.size;
  }

  private expired(e: T, now: number): boolean {
    if (e.finishing) return false;
    const book = this.books.get(e);
    return now - e.lastActivity > this.limits.idleMs || (!!book && now - book.createdAt > this.limits.maxAgeMs);
  }

  expireIdle(now = Date.now()): void {
    for (const [id, e] of this.map) {
      if (this.expired(e, now)) this.map.delete(id);
    }
  }

  /** Buffered characters, metadata and per-chunk bookkeeping overhead. */
  private charged(e: T): number {
    const metadata = this.books.get(e)?.metadataChars ?? 0;
    return metadata + e.totalBufferedBytes + e.chunks.size * this.limits.chunkOverheadChars;
  }

  /** Why `delta` more characters do not fit for `owner`, if they do not. */
  private overCap(owner: string, delta: number): "user" | "server" | undefined {
    const mine = this.totals(owner).chars + delta;
    if (mine > this.limits.perUserChars) return "user";
    const reserved = mine > this.limits.ordinaryOwnerChars ? this.limits.reserveChars : 0;
    return this.totals().chars + delta > this.limits.globalChars - reserved ? "server" : undefined;
  }

  private totals(owner?: string): { count: number; chars: number } {
    let count = 0;
    let chars = 0;
    for (const e of this.map.values()) {
      if (owner !== undefined && e.owner !== owner) continue;
      count++;
      chars += this.charged(e);
    }
    return { count, chars };
  }

  /** Registers a new upload or throws UploadLimitError. */
  add(id: string, entry: T): void {
    this.expireIdle();
    const mine = this.totals(entry.owner);
    if (mine.count >= this.limits.perUserCount) {
      throw new UploadLimitError(
        `You already have ${mine.count} chunked uploads open. Finish or abort one with upload_asset_abort, or wait ${Math.round(this.limits.idleMs / 60000)} minutes for idle ones to expire.`
      );
    }
    if (this.totals().count >= this.limits.globalCount) {
      throw new UploadLimitError("The server has too many uploads in progress. Try again in a few minutes.");
    }
    const lengths = metadataStrings(entry);
    const metadataChars = lengths.reduce((sum, n) => sum + n, 0);
    if (lengths.some((n) => n > this.limits.maxStringChars) || metadataChars > this.limits.maxMetadataChars) {
      throw new UploadLimitError(
        `The upload's details are too long (at most ${this.limits.maxStringChars} characters each and ${this.limits.maxMetadataChars} together). Shorten the name, description, tags or other fields.`
      );
    }
    const over = this.overCap(entry.owner, metadataChars);
    if (over) {
      throw new UploadLimitError(
        over === "user"
          ? "Your open uploads hold too much data. Finish or abort one with upload_asset_abort first."
          : "The server is holding too much upload data right now. Try again in a few minutes."
      );
    }
    this.books.set(entry, { createdAt: Date.now(), metadataChars });
    this.map.set(id, entry);
  }

  /** The upload, only if it exists, is not expired, and belongs to `owner`. Refreshes its activity time. */
  get(id: string, owner: string): T | undefined {
    const e = this.map.get(id);
    if (!e || e.owner !== owner) return undefined;
    if (this.expired(e, Date.now())) {
      this.map.delete(id);
      return undefined;
    }
    e.lastActivity = Date.now();
    return e;
  }

  /**
   * Stores one chunk (a re-sent index replaces the old chunk instead of
   * double-counting it). Throws UploadLimitError over a limit: an upload over
   * its own or its owner's limit is discarded, while one the full server cannot
   * take keeps what it has so the chunk can be sent again.
   */
  setChunk(id: string, entry: T, index: number, chunk: string): void {
    if (entry.finishing) {
      throw new UploadLimitError("This upload is being finished; no more chunks can be added.");
    }
    if (chunk.length === 0) {
      throw new UploadLimitError("Empty chunk. Send a non-empty slice of the base64 string.");
    }
    if (!Number.isInteger(index) || index < 0 || index >= this.limits.maxChunks) {
      throw new UploadLimitError(
        `Chunk index ${index} is out of range (0 to ${this.limits.maxChunks - 1}). Use larger chunks (recommended size from upload_asset_begin) so the file fits.`
      );
    }
    const had = entry.chunks.has(index);
    const previous = entry.chunks.get(index)?.length ?? 0;
    const nextTotal = entry.totalBufferedBytes - previous + chunk.length;
    const delta = nextTotal - entry.totalBufferedBytes + (had ? 0 : this.limits.chunkOverheadChars);
    if (nextTotal + (entry.chunks.size + (had ? 0 : 1)) * this.limits.chunkOverheadChars > this.limits.maxUploadChars) {
      this.map.delete(id);
      throw new UploadLimitError(
        `File is too large for chunked upload (exceeds ${this.limits.maxUploadChars} base64 characters). The upload has been aborted; try a smaller file.`
      );
    }
    const over = this.overCap(entry.owner, delta);
    if (over === "user") {
      this.map.delete(id);
      throw new UploadLimitError(
        "Your open uploads hold too much data. This upload has been aborted; finish or abort your other uploads first."
      );
    }
    if (over === "server") {
      throw new UploadLimitError(
        "The server is holding too much upload data right now. This chunk was not stored; send it again in a few minutes."
      );
    }
    entry.chunks.set(index, chunk);
    entry.totalBufferedBytes = nextTotal;
    entry.lastActivity = Date.now();
  }

  /** Removes an upload. With `owner` it is that user's abort, which is refused while a finish is running. */
  delete(id: string, owner?: string): boolean {
    const e = this.map.get(id);
    if (!e) return false;
    if (owner !== undefined && (e.owner !== owner || e.finishing)) return false;
    return this.map.delete(id);
  }
}
