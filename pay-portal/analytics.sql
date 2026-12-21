-- Lightweight cookieless product analytics for suira.me.
-- Stores only daily aggregate counts, ephemeral daily-salted dedupe hashes, and non-PII activity logs.
CREATE TABLE IF NOT EXISTS site_daily (
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  dim TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, metric, dim)
);
CREATE INDEX IF NOT EXISTS site_daily_metric_day ON site_daily(metric, day);

CREATE TABLE IF NOT EXISTS site_uniques (
  day TEXT NOT NULL,
  scope TEXT NOT NULL,
  visitor TEXT NOT NULL,
  PRIMARY KEY (day, scope, visitor)
);
CREATE INDEX IF NOT EXISTS site_uniques_day ON site_uniques(day);

CREATE TABLE IF NOT EXISTS site_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  kind TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS site_events_created ON site_events(created_at);
