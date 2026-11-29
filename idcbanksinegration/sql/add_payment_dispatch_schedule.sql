ALTER TABLE payment_queue_requests
  ADD COLUMN dispatch_not_before DATETIME(3) NULL,
  ADD COLUMN dispatch_weekdays INT NULL;
