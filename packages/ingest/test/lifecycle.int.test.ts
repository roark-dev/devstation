/**
 * DESIGN.md "To verify": RustFS applies expiration rules set through the S3 lifecycle API.
 *
 * A days-based rule needs an object older than a day, which cannot be made through the S3 API.
 * A rule with a past expiration Date makes every matching object eligible at once, so it shows
 * whether RustFS's scanner applies S3 lifecycle expiry at all. The scanner is tuned to run every
 * few seconds in this throwaway container only; the stack keeps RustFS's defaults.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import {
  CreateBucketCommand,
  GetBucketLifecycleConfigurationCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { IMAGES } from "@devstation/contracts";
import { execFileRunner } from "../src/docker.ts";
import { freePort, waitFor } from "./helpers.ts";

const name = `ds-ingest-lc-${crypto.randomBytes(4).toString("hex")}`;
const bucket = "lifecycle-probe";
let client: S3Client;

beforeAll(async () => {
  const port = await freePort(new Set());
  const r = await execFileRunner("docker", [
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "-p",
    `127.0.0.1:${port}:9000`,
    "-e",
    "RUSTFS_ACCESS_KEY=lc-test",
    "-e",
    "RUSTFS_SECRET_KEY=lc-test-secret",
    "-e",
    "RUSTFS_SCANNER_CYCLE=5",
    "-e",
    "RUSTFS_SCANNER_SPEED=fastest",
    "-e",
    "RUSTFS_SCANNER_START_DELAY_SECS=1",
    IMAGES.rustfs,
  ]);
  expect(r.code, r.stderr).toBe(0);
  client = new S3Client({
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${port}`,
    forcePathStyle: true,
    credentials: { accessKeyId: "lc-test", secretAccessKey: "lc-test-secret" },
  });
  await waitFor(
    "RustFS bucket",
    async () => {
      try {
        await client.send(new CreateBucketCommand({ Bucket: bucket }));
        return true;
      } catch {
        return null;
      }
    },
    60_000,
  );
}, 120_000);

afterAll(async () => {
  client.destroy();
  // `--rm` removes the container and its anonymous data volume.
  await execFileRunner("docker", ["stop", name]);
}, 60_000);

const keys = async (): Promise<string[]> => ((await client.send(new ListObjectsV2Command({ Bucket: bucket }))).Contents ?? []).map((o) => o.Key ?? "");

describe("RustFS lifecycle through the S3 API", () => {
  it("reads a rule back and expires matching objects, leaving other prefixes alone", async () => {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: "expire/a.json.gz", Body: "x" }));
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: "keep/b.json.gz", Body: "x" }));
    const midnight = new Date();
    midnight.setUTCHours(0, 0, 0, 0);
    await client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        LifecycleConfiguration: { Rules: [{ ID: "probe", Status: "Enabled", Filter: { Prefix: "expire/" }, Expiration: { Date: midnight } }] },
      }),
    );
    const rules = (await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }))).Rules ?? [];
    expect(rules.map((r) => [r.ID, r.Filter?.Prefix])).toEqual([["probe", "expire/"]]);

    const remaining = await waitFor(
      "the scanner to expire expire/a.json.gz",
      async () => {
        const k = await keys();
        return k.includes("expire/a.json.gz") ? null : k;
      },
      120_000,
      2_000,
    );
    expect(remaining).toEqual(["keep/b.json.gz"]);
  }, 180_000);
});
