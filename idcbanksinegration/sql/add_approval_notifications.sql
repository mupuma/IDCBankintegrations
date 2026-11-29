ALTER TABLE users ADD COLUMN email VARCHAR(254) NULL;

CREATE TABLE IF NOT EXISTS login_smtp_settings (
  id BIGINT NOT NULL PRIMARY KEY,
  configuration TEXT NOT NULL,
  enabled BOOLEAN NOT NULL
) ENGINE=InnoDB;

ALTER TABLE payment_queue_requests ADD COLUMN approval_mail_next_at DATETIME(3) NULL;
