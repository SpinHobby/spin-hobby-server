/**
 * Files kept in memory for a while, up to a total number of bytes: the oldest go first to make room. A limit on the number of files says
 * nothing about the memory they take. A file bigger than the whole limit is not kept.
 */
export class ByteCache {
  private readonly files = new Map<string, Buffer>();
  private total = 0;

  constructor(private readonly maxBytes: number) {}

  /** The bytes held now. */
  get bytes(): number {
    return this.total;
  }

  get(key: string): Buffer | undefined {
    return this.files.get(key);
  }

  set(key: string, file: Buffer): void {
    this.delete(key);
    if (file.length > this.maxBytes) return;
    for (const oldest of this.files.keys()) {
      if (this.total + file.length <= this.maxBytes) break;
      this.delete(oldest);
    }
    this.files.set(key, file);
    this.total += file.length;
  }

  clear(): void {
    this.files.clear();
    this.total = 0;
  }

  private delete(key: string): void {
    const file = this.files.get(key);
    if (!file) return;
    this.files.delete(key);
    this.total -= file.length;
  }
}
