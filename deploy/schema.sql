CREATE TABLE IF NOT EXISTS projects (
    id uuid PRIMARY KEY,
    title text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chats (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects(id),
    title text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS runs (
    id uuid PRIMARY KEY,
    chat_id uuid NOT NULL REFERENCES chats(id),
    question text NOT NULL,
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    review jsonb,
    error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS runs_chat ON runs(chat_id, created_at);
CREATE INDEX IF NOT EXISTS runs_queued ON runs(created_at) WHERE status = 'queued';

ALTER TABLE runs ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'literature'
    CHECK (kind IN ('literature', 'library', 'flow'));
ALTER TABLE runs ADD COLUMN IF NOT EXISTS benchmark jsonb;

CREATE TABLE IF NOT EXISTS library_papers (
    project_id uuid NOT NULL REFERENCES projects(id),
    doi text NOT NULL,
    source_run_id uuid NOT NULL REFERENCES runs(id),
    paper jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, doi)
);
