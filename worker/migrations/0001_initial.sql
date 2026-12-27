CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  admin_token_hash TEXT NOT NULL UNIQUE,
  read_token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);

CREATE TABLE reports (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  page_url TEXT,
  captured_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  report_markdown TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  screenshot_mime TEXT,
  screenshot_base64 TEXT,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE INDEX reports_workspace_created_idx ON reports(workspace_id, created_at DESC, id DESC);
CREATE INDEX reports_expiry_idx ON reports(expires_at);
CREATE INDEX workspaces_activity_idx ON workspaces(last_active_at);
