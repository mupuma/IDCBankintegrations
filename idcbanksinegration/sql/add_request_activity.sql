CREATE TABLE IF NOT EXISTS request_activity (
  event_id VARCHAR(64) NOT NULL PRIMARY KEY,
  source VARCHAR(10),
  correlation_id VARCHAR(128),
  method VARCHAR(24),
  path VARCHAR(400),
  status INT,
  duration_ms BIGINT,
  timestamp BIGINT,
  payload TEXT,
  INDEX request_activity_source_timestamp (source, timestamp)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
