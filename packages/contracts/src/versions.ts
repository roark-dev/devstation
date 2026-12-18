/**
 * Pinned infrastructure images (DESIGN.md "Notes for the implementing agent").
 * Changing a pin is a contract change.
 */
export const IMAGES = {
  collector: "otel/opentelemetry-collector-contrib:0.167.0",
  rustfs: "rustfs/rustfs:1.0.7",
  /** Postgres major version is an open owner decision; see STATUS.md. */
  postgres: "postgres:18.7",
} as const;

export const SCHEMA_VERSION = 1 as const;
