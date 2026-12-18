/**
 * StoreClient implementations. All store access in devstation goes through these:
 * plain S3 calls with the endpoint from config (DESIGN.md "Store", portability rule).
 */
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetBucketLifecycleConfigurationCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import type { DevstationConfig, LifecycleRule, ListOptions, StoreClient, StoreObject } from "@devstation/contracts";

export type StoreConfig = DevstationConfig["store"];

/** S3 client from config. With `endpoint: null` the SDK's default resolution applies (AWS S3). */
export function makeS3Client(cfg: StoreConfig): S3Client {
  const c: S3ClientConfig = { region: cfg.region };
  if (cfg.endpoint !== null) {
    c.endpoint = cfg.endpoint;
    c.forcePathStyle = cfg.force_path_style;
    c.credentials = { accessKeyId: cfg.access_key_id, secretAccessKey: cfg.secret_access_key };
  }
  return new S3Client(c);
}

function errName(err: unknown): string {
  return err instanceof Error ? err.name : "";
}

export class S3Store implements StoreClient {
  readonly bucket: string;
  readonly client: S3Client;

  constructor(cfg: StoreConfig, client?: S3Client) {
    this.bucket = cfg.bucket;
    this.client = client ?? makeS3Client(cfg);
  }

  async put(key: string, body: Uint8Array | string, contentType = "application/json"): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (!res.Body) return new Uint8Array();
      return await res.Body.transformToByteArray();
    } catch (err) {
      if (errName(err) === "NoSuchKey" || errName(err) === "NotFound") return null;
      throw err;
    }
  }

  async list(prefix: string, opts: ListOptions = {}): Promise<StoreObject[]> {
    const out: StoreObject[] = [];
    let token: string | undefined;
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: token,
          StartAfter: token === undefined ? opts.startAfter : undefined,
        }),
      );
      for (const o of res.Contents ?? []) {
        if (o.Key === undefined) continue;
        out.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified ?? new Date(0) });
        if (opts.limit !== undefined && out.length >= opts.limit) return out;
      }
      token = res.IsTruncated === true ? res.NextContinuationToken : undefined;
    } while (token !== undefined);
    return out;
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      const res = await this.client.send(
        new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }),
      );
      const failed = res.Errors ?? [];
      if (failed.length > 0) throw new Error(`delete failed for ${failed.length} keys, first: ${failed[0]?.Key ?? "?"} ${failed[0]?.Message ?? ""}`);
    }
  }

  async deletePrefix(prefix: string): Promise<number> {
    if (prefix === "" || !prefix.endsWith("/")) throw new Error(`refusing to delete prefix without trailing slash: ${JSON.stringify(prefix)}`);
    const keys = (await this.list(prefix)).map((o) => o.key);
    await this.delete(keys);
    return keys.length;
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      if (errName(err) !== "NotFound" && errName(err) !== "NoSuchBucket") throw err;
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  async putLifecycle(rules: readonly LifecycleRule[]): Promise<void> {
    await this.client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: this.bucket,
        LifecycleConfiguration: {
          Rules: rules.map((r) => ({ ID: r.id, Status: "Enabled", Filter: { Prefix: r.prefix }, Expiration: { Days: r.expiration_days } })),
        },
      }),
    );
  }

  async getLifecycle(): Promise<LifecycleRule[]> {
    try {
      const res = await this.client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: this.bucket }));
      return (res.Rules ?? []).map((r) => ({
        id: r.ID ?? "",
        prefix: r.Filter?.Prefix ?? "",
        expiration_days: r.Expiration?.Days ?? 0,
      }));
    } catch (err) {
      if (errName(err) === "NoSuchLifecycleConfiguration") return [];
      throw err;
    }
  }
}

/** In-memory StoreClient with S3 listing semantics (lexicographic, StartAfter). */
export class MemoryStore implements StoreClient {
  readonly bucket: string;
  readonly objects = new Map<string, { body: Uint8Array; lastModified: Date }>();
  private lifecycle: LifecycleRule[] = [];
  private readonly now: () => Date;

  constructor(bucket = "devstation-telemetry", now: () => Date = () => new Date()) {
    this.bucket = bucket;
    this.now = now;
  }

  put(key: string, body: Uint8Array | string): Promise<void> {
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    this.objects.set(key, { body: bytes, lastModified: this.now() });
    return Promise.resolve();
  }

  get(key: string): Promise<Uint8Array | null> {
    return Promise.resolve(this.objects.get(key)?.body ?? null);
  }

  list(prefix: string, opts: ListOptions = {}): Promise<StoreObject[]> {
    const keys = [...this.objects.keys()]
      .filter((k) => k.startsWith(prefix) && (opts.startAfter === undefined || k > opts.startAfter))
      .toSorted();
    const limited = opts.limit === undefined ? keys : keys.slice(0, opts.limit);
    return Promise.resolve(
      limited.map((key) => {
        const o = this.objects.get(key);
        return { key, size: o?.body.byteLength ?? 0, lastModified: o?.lastModified ?? new Date(0) };
      }),
    );
  }

  delete(keys: readonly string[]): Promise<void> {
    for (const k of keys) this.objects.delete(k);
    return Promise.resolve();
  }

  async deletePrefix(prefix: string): Promise<number> {
    if (prefix === "" || !prefix.endsWith("/")) throw new Error(`refusing to delete prefix without trailing slash: ${JSON.stringify(prefix)}`);
    const keys = (await this.list(prefix)).map((o) => o.key);
    await this.delete(keys);
    return keys.length;
  }

  ensureBucket(): Promise<void> {
    return Promise.resolve();
  }

  putLifecycle(rules: readonly LifecycleRule[]): Promise<void> {
    this.lifecycle = [...rules];
    return Promise.resolve();
  }

  getLifecycle(): Promise<LifecycleRule[]> {
    return Promise.resolve([...this.lifecycle]);
  }
}
