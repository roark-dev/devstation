CREATE TABLE items (
  id serial PRIMARY KEY,
  name text NOT NULL UNIQUE,
  note text
);

-- The fixture app's queue lives in Postgres, so the per-worktree database isolates it.
CREATE TABLE jobs (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  traceparent text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  worker text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
