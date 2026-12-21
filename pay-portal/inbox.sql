-- Run after feedback.sql. Only newly inserted feedback queues a notification.
CREATE TABLE IF NOT EXISTS feedback_work (
  id TEXT PRIMARY KEY REFERENCES feedback(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','active','done')),
  note TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS feedback_due ON feedback_work(next_attempt);
CREATE TRIGGER IF NOT EXISTS queue_feedback AFTER INSERT ON feedback BEGIN
  INSERT INTO feedback_work(id,next_attempt) VALUES(NEW.id,unixepoch());
END;
INSERT OR IGNORE INTO feedback_work(id) SELECT id FROM feedback;
CREATE TABLE IF NOT EXISTS inbox_sessions (
  digest TEXT PRIMARY KEY,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox_codes (
  digest TEXT PRIMARY KEY,
  expires INTEGER NOT NULL
);

-- Keep an hour of issuance timestamps for the inbox-wide send budget.
CREATE TABLE IF NOT EXISTS inbox_email_codes (
  challenge TEXT PRIMARY KEY,
  proof TEXT NOT NULL,
  issued INTEGER NOT NULL,
  remaining INTEGER NOT NULL DEFAULT 5,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS inbox_email_issued ON inbox_email_codes(issued);

CREATE TABLE IF NOT EXISTS inbox_replies (
  nonce TEXT PRIMARY KEY,
  feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  body TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','accepted','failed','unknown'))
);
CREATE INDEX IF NOT EXISTS replies_thread ON inbox_replies(feedback_id,created_at);
CREATE INDEX IF NOT EXISTS replies_time ON inbox_replies(created_at);
