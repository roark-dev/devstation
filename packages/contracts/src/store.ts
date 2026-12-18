/**
 * The only way any code touches the object store (DESIGN.md "Store": put, get, list by
 * prefix, delete, lifecycle). Implemented by `@devstation/store` over the AWS SDK
 * (`S3Store`) and in memory for tests (`MemoryStore`). No RustFS-specific call exists.
 */

export interface StoreObject {
  key: string;
  size: number;
  lastModified: Date;
}

export interface ListOptions {
  /** List keys strictly after this one (S3 StartAfter). */
  startAfter?: string;
  /** Stop after this many keys. Default: all. */
  limit?: number;
}

export interface LifecycleRule {
  id: string;
  prefix: string;
  expiration_days: number;
}

export interface StoreClient {
  readonly bucket: string;
  put(key: string, body: Uint8Array | string, contentType?: string): Promise<void>;
  /** Returns the bytes as stored (gzipped objects are not decompressed), or null if absent. */
  get(key: string): Promise<Uint8Array | null>;
  /** Lexicographic, recursive listing of every key under the prefix. */
  list(prefix: string, opts?: ListOptions): Promise<StoreObject[]>;
  delete(keys: readonly string[]): Promise<void>;
  /** Deletes every key under the prefix; returns the number deleted. */
  deletePrefix(prefix: string): Promise<number>;
  ensureBucket(): Promise<void>;
  putLifecycle(rules: readonly LifecycleRule[]): Promise<void>;
  getLifecycle(): Promise<LifecycleRule[]>;
}
