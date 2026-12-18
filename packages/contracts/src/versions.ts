/**
 * Pinned infrastructure images (DESIGN.md "Notes for the implementing agent").
 * Changing a pin is a contract change.
 */
export const IMAGES = {
  collector: "otel/opentelemetry-collector-contrib:0.167.0",
  rustfs: "rustfs/rustfs:1.0.7",
  /** Postgres major version 18, confirmed by the owner. */
  postgres: "postgres:18.7",
  /** Local SQS for repos whose manifest says `queue: "sqs"`; same pin as bookbuilder's compose file. */
  elasticmq: "softwaremill/elasticmq-native:1.6.15",
} as const;

export const SCHEMA_VERSION = 1 as const;
