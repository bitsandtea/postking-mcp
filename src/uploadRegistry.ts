/**
 * In-memory registry for chunked asset uploads (upload_asset_begin/chunk/finish).
 *
 * Bounds what any one user, and the server as a whole, can hold in memory:
 *  - per-user and global count of open uploads,
 *  - per-user and global total buffered base64 characters,
 *  - expiry after `idleMs` with no activity (every chunk refreshes it).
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
}

/** Smallest chunk size clients are expected to use; bounds the chunk count. */
export const MIN_CHUNK_CHARS = 8192;
/** Bookkeeping cost (Map entry, string header) charged per stored chunk. */
export const CHUNK_OVERHEAD_CHARS = 128;

export const DEFAULT_UPLOAD_LIMITS: UploadLimits = {
  perUserCount: 5,
  perUserChars: 150 * 1024 * 1024,
  globalCount: 100,
  globalChars: 400 * 1024 * 1024,
  // 70M chars of base64 ≈ 52MB of file: enough for the 50MB document cap.
  maxUploadChars: 70 * 1024 * 1024,
  maxChunks: Math.ceil((70 * 1024 * 1024) / MIN_CHUNK_CHARS),
  chunkOverheadChars: CHUNK_OVERHEAD_CHARS,
  idleMs: 10 * 60 * 1000,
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
}

export class UploadRegistry<T extends UploadEntry> {
  private readonly map = new Map<string, T>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly limits: UploadLimits = DEFAULT_UPLOAD_LIMITS) {}

  /** Drops expired uploads periodically so abandoned buffers are released without waiting for the next call. */
  startSweeper(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.expireIdle(), 60_000);
    this.timer.unref();
  }

  get size(): number {
    return this.map.size;
  }

  expireIdle(now = Date.now()): void {
    for (const [id, e] of this.map) {
      if (now - e.lastActivity > this.limits.idleMs) this.map.delete(id);
    }
  }

  /** Buffered characters plus per-chunk bookkeeping overhead. */
  private charged(e: UploadEntry): number {
    return e.totalBufferedBytes + e.chunks.size * this.limits.chunkOverheadChars;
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
    this.map.set(id, entry);
  }

  /** The upload, only if it exists, is not expired, and belongs to `owner`. Refreshes its activity time. */
  get(id: string, owner: string): T | undefined {
    const e = this.map.get(id);
    if (!e || e.owner !== owner) return undefined;
    if (Date.now() - e.lastActivity > this.limits.idleMs) {
      this.map.delete(id);
      return undefined;
    }
    e.lastActivity = Date.now();
    return e;
  }

  /**
   * Stores one chunk (a re-sent index replaces the old chunk instead of
   * double-counting it). On a limit breach the upload is discarded and
   * UploadLimitError is thrown.
   */
  setChunk(id: string, entry: T, index: number, chunk: string): void {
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
    const mine = this.totals(entry.owner).chars + delta;
    const all = this.totals().chars + delta;
    if (nextTotal + (entry.chunks.size + (had ? 0 : 1)) * this.limits.chunkOverheadChars > this.limits.maxUploadChars) {
      this.map.delete(id);
      throw new UploadLimitError(
        `File is too large for chunked upload (exceeds ${this.limits.maxUploadChars} base64 characters). The upload has been aborted; try a smaller file.`
      );
    }
    if (mine > this.limits.perUserChars || all > this.limits.globalChars) {
      this.map.delete(id);
      throw new UploadLimitError(
        mine > this.limits.perUserChars
          ? "Your open uploads hold too much data. This upload has been aborted; finish or abort your other uploads first."
          : "The server is holding too much upload data right now. This upload has been aborted; try again in a few minutes."
      );
    }
    entry.chunks.set(index, chunk);
    entry.totalBufferedBytes = nextTotal;
    entry.lastActivity = Date.now();
  }

  delete(id: string, owner?: string): boolean {
    const e = this.map.get(id);
    if (!e) return false;
    if (owner !== undefined && e.owner !== owner) return false;
    return this.map.delete(id);
  }
}
