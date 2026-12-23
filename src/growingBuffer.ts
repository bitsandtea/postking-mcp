/**
 * Collects a stream's bytes in one buffer, so the memory held follows the number
 * of bytes and not the number of chunks they arrived in. Capacity doubles as
 * needed and never goes above `maxBytes`; callers enforce that cap before
 * appending. Chunks are copied, so none of them is retained.
 */
const INITIAL_CAPACITY = 16 * 1024;

export class GrowingBuffer {
  private buffer = Buffer.alloc(0);
  private used = 0;

  constructor(private readonly maxBytes: number) {}

  get length(): number {
    return this.used;
  }

  append(chunk: Uint8Array): void {
    const needed = this.used + chunk.length;
    if (needed > this.maxBytes) throw new RangeError(`more than ${this.maxBytes} bytes`);
    if (needed > this.buffer.length) {
      const doubled = Math.max(needed, this.buffer.length * 2, INITIAL_CAPACITY);
      const grown = Buffer.allocUnsafeSlow(Math.min(doubled, this.maxBytes));
      this.buffer.copy(grown, 0, 0, this.used);
      this.buffer = grown;
    }
    this.buffer.set(chunk, this.used);
    this.used = needed;
  }

  /** The bytes appended so far, as a view of the internal buffer. */
  bytes(): Buffer {
    return this.buffer.subarray(0, this.used);
  }
}
