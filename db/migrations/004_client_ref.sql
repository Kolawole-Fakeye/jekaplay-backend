-- jekaplay-backend / db/migrations/004_client_ref.sql
-- A reference that the counter laptop makes for each order. If a slow connection makes the laptop send the
-- same order twice, the server can recognise it and keep only one. Safe to run again.

BEGIN;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS client_ref text;

-- One reference can be used only once per staff member. Orders without a reference are not affected.
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_client_ref
  ON orders (created_by, client_ref)
  WHERE client_ref IS NOT NULL;

COMMIT;
