CREATE TABLE day_closes (
  branch_id uuid NOT NULL REFERENCES branches(id),
  day       date NOT NULL,
  closed_by uuid NOT NULL REFERENCES users(id),
  closed_at timestamptz NOT NULL DEFAULT now(),
  orders    integer NOT NULL,
  sales_kobo bigint NOT NULL,
  PRIMARY KEY (branch_id, day)
);
