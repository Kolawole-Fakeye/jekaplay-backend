-- jekaplay-backend / db/migrations/003_pickup_code.sql
-- Pickup code on each order, plus who handed the meal over and when.
-- Already applied by hand in the Neon SQL editor on 28 Nov 2026; safe to run again.

BEGIN;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS pickup_code text,
  ADD COLUMN IF NOT EXISTS collected_at timestamptz,
  ADD COLUMN IF NOT EXISTS collected_by uuid REFERENCES users(id) ON DELETE SET NULL;

-- A code can repeat over time, but never among one outlet's open orders.
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_open_pickup_code
  ON orders (branch_id, pickup_code)
  WHERE pickup_code IS NOT NULL AND status NOT IN ('completed', 'cancelled');

COMMIT;
