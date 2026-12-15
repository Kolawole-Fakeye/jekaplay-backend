-- Orders can never be deleted or cancelled.
CREATE OR REPLACE FUNCTION keep_orders() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Orders cannot be deleted'; END IF;
  IF NEW.status = 'cancelled' AND OLD.status <> 'cancelled' THEN RAISE EXCEPTION 'Orders cannot be cancelled'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_orders_keep BEFORE DELETE OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION keep_orders();
CREATE TRIGGER trg_order_items_keep BEFORE DELETE ON order_items FOR EACH ROW EXECUTE FUNCTION keep_orders();
