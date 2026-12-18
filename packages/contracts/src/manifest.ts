/**
 * Repo manifest, `devstation.json` at the repo root (DESIGN.md "Repo contract", rule 1).
 */
import { z } from "zod";

export const MANIFEST_FILE = "devstation.json";

/** Repo names feed worktree ids, database names and key segments, so they are short slugs. */
export const REPO_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const RepoName = z
  .string()
  .max(24)
  .regex(REPO_NAME_PATTERN, "repo name: lowercase slug (single hyphens), starts with a letter, at most 24 chars");

/** Service names become `PORT_<SERVICE>` and `service.name`. */
export const ServiceName = z
  .string()
  .max(31)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, "service name: lowercase slug (single hyphens), starts with a letter");

export const ManifestSchema = z
  .object({
    $schema: z.string().optional(),
    name: RepoName,
    default_branch: z.string().min(1),
    services: z
      .array(ServiceName)
      .min(1)
      .max(10, "a port block has 10 slots")
      .refine((s) => new Set(s).size === s.length, "service names must be unique"),
    commands: z
      .object({
        setup: z.string().min(1).optional(),
        migrate: z.string().min(1),
        seed: z.string().min(1),
      })
      .strict(),
    template_inputs: z.array(z.string().min(1)).min(1),
    /**
     * Where the repo's job queue lives. Absent or "postgres": in the worktree database, isolated by it.
     * "sqs": SQS (ElasticMQ locally); the worktree gets a queue namespace and the SQS endpoint in its env file.
     */
    queue: z.enum(["postgres", "sqs"]).optional(),
  })
  .strict();

export type Manifest = z.infer<typeof ManifestSchema>;
