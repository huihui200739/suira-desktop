CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  category TEXT NOT NULL CHECK (category IN ('bug','idea')),
  message TEXT NOT NULL,
  email TEXT,
  version TEXT
);
CREATE INDEX IF NOT EXISTS feedback_created_at ON feedback(created_at);
