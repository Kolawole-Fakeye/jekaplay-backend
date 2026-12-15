import { Router } from 'express';
import { pool, query } from './db.js';
import { requireAuth, requireRole } from './auth.js';

// Counter hand-over: the customer shows a printed slip, the server types the pick-up code,
// checks the order, and hands the meal over. A slip can only be used once.
const router = Router();
router.use(requireAuth, requireRole('owner', 'admin', 'supervisor', 'staff'));

const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(s));
// Only the owner can use every outlet. Admins and everyone else are limited to the outlets they are placed at.
const isManager = (role) => role === 'owner';

const h = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error('Collect route error:', err);
    res.status(500).json({ error: 'Something went wrong' });
  }
};

async function canUseBranch(req, branchId) {
  if (!isUuid(branchId)) return false;
  if (isManager(req.user.role)) {
    const r = await query(`SELECT 1 FROM branches WHERE id = $1 AND is_active = true`, [branchId]);
    return r.rowCount > 0;
  }
  const r = await query(`SELECT 1 FROM user_branches WHERE user_id = $1 AND branch_id = $2`, [req.user.id, branchId]);
  return r.rowCount > 0;
}

async function audit(actorId, action, targetType, targetId, details) {
  try {
    await query(
      `INSERT INTO audit_log (actor_id, action, target_type, target_id, details) VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [actorId, action, targetType, targetId, details ? JSON.stringify(details) : null]
    );
  } catch (e) {
    console.error('Audit error:', e);
  }
}

// Find the order for a pick-up code at one outlet. An open order wins over an old finished one with the same code.
router.get('/collect/lookup', h(async (req, res) => {
  const branchId = String(req.query.branch_id ?? '');
  const code = String(req.query.code ?? '').replace(/\D/g, '');
  if (!(await canUseBranch(req, branchId))) return res.status(403).json({ error: 'You do not work at that outlet' });
  if (code.length !== 4) return res.status(400).json({ error: 'Enter the 4-digit pick-up code from the slip' });
  const { rows } = await query(
    `SELECT o.id, o.order_no, o.status, o.order_type, o.total_kobo, o.placed_at, o.completed_at, o.collected_at, o.notes,
            o.guest_name, u.full_name AS customer_name, cb.full_name AS collected_by_name,
            (SELECT json_agg(json_build_object('name', oi.name_snapshot, 'quantity', oi.quantity) ORDER BY oi.name_snapshot)
               FROM order_items oi WHERE oi.order_id = o.id) AS items
       FROM orders o
       LEFT JOIN users u ON u.id = o.customer_id
       LEFT JOIN users cb ON cb.id = o.collected_by
      WHERE o.branch_id = $1 AND o.pickup_code = $2 AND o.placed_at > now() - interval '24 hours'
      ORDER BY (o.status NOT IN ('completed', 'cancelled')) DESC, o.placed_at DESC
      LIMIT 1`,
    [branchId, code]
  );
  if (rows.length === 0) return res.status(404).json({ error: 'No order at this outlet matches that code' });
  const o = rows[0];
  res.json({ order: { ...o, can_collect: o.status === 'ready' } });
}));

// Hand the meal over: the order must be ready, and this can only happen once.
router.post('/collect', h(async (req, res) => {
  const orderId = String(req.body?.order_id ?? '');
  if (!isUuid(orderId)) return res.status(400).json({ error: 'Invalid order' });
  const out = await (async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const cur = (await c.query(`SELECT id, order_no, branch_id, status FROM orders WHERE id = $1 FOR UPDATE`, [orderId])).rows[0];
      if (!cur || !(await canUseBranch(req, cur.branch_id))) {
        await c.query('ROLLBACK');
        return { code: 404, body: { error: 'Order not found' } };
      }
      if (cur.status === 'completed') {
        await c.query('ROLLBACK');
        return { code: 400, body: { error: `Order #${cur.order_no} has already been handed over` } };
      }
      if (cur.status !== 'ready') {
        await c.query('ROLLBACK');
        return { code: 400, body: { error: `Order #${cur.order_no} is not ready yet (${cur.status.replace(/_/g, ' ')})` } };
      }
      await c.query(
        `UPDATE orders SET status = 'completed', completed_at = now(), collected_at = now(), collected_by = $2, updated_at = now() WHERE id = $1`,
        [cur.id, req.user.id]
      );
      await c.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, changed_by) VALUES ($1, 'ready', 'completed', $2)`,
        [cur.id, req.user.id]
      );
      await c.query('COMMIT');
      return { code: 200, body: { ok: true, order_no: cur.order_no }, cur };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  })();
  if (out.code === 200) await audit(req.user.id, 'order.collected', 'order', orderId, { order_no: out.cur.order_no });
  res.status(out.code).json(out.body);
}));

// Number of orders nobody has started yet (drives the red blinking alert on the Orders tab).
router.get('/orders/new-count', h(async (req, res) => {
  const branchId = String(req.query.branch_id ?? '');
  if (!(await canUseBranch(req, branchId))) return res.status(403).json({ error: 'You do not work at that outlet' });
  const r = await query(
    `SELECT count(*)::int AS n FROM orders WHERE branch_id = $1 AND status IN ('received') AND (placed_at AT TIME ZONE 'Africa/Lagos')::date = (now() AT TIME ZONE 'Africa/Lagos')::date`,
    [branchId]
  );
  res.json({ count: r.rows[0].n });
}));

// Who moved each live order through its steps, and when. Shown on the Orders board.
router.get('/orders/trace', h(async (req, res) => {
  const branchId = String(req.query.branch_id ?? '');
  if (!(await canUseBranch(req, branchId))) return res.status(403).json({ error: 'You do not work at that outlet' });
  const { rows } = await query(
    `SELECT h.order_id, h.to_status, h.created_at, u.full_name AS by_name
       FROM order_status_history h
       JOIN orders o ON o.id = h.order_id
       LEFT JOIN users u ON u.id = h.changed_by
      WHERE o.branch_id = $1
        AND (o.status IN ('received', 'preparing', 'ready', 'out_for_delivery')
             OR (o.status = 'completed' AND o.completed_at > now() - interval '2 hours'))
        AND h.to_status IN ('preparing', 'ready', 'out_for_delivery', 'completed', 'cancelled')
      ORDER BY h.created_at`,
    [branchId]
  );
  const trace = {};
  for (const r of rows) (trace[r.order_id] ||= []).push({ status: r.to_status, by: r.by_name, at: r.created_at });
  res.json({ trace });
}));

// Sales between two exact moments (date and time), for comparing two periods. Supervisors and above.
router.get('/reports/period', h(async (req, res) => {
  if (!['owner', 'admin', 'supervisor'].includes(req.user.role)) return res.status(403).json({ error: 'You do not have access to this' });
  const branchId = String(req.query.branch_id ?? '');
  if (!(await canUseBranch(req, branchId))) return res.status(403).json({ error: 'You do not work at that outlet' });
  const from = new Date(String(req.query.from ?? ''));
  const to = new Date(String(req.query.to ?? ''));
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return res.status(400).json({ error: 'Choose a start and an end time' });
  if (to <= from) return res.status(400).json({ error: 'The end time must be after the start time' });
  if (to - from > 93 * 24 * 3600 * 1000) return res.status(400).json({ error: 'Choose a period of up to 3 months' });
  const where = `o.branch_id = $1 AND o.status NOT IN ('cancelled', 'pending_payment') AND o.placed_at >= $2 AND o.placed_at <= $3`;
  const args = [branchId, from.toISOString(), to.toISOString()];
  const t = (await query(`SELECT count(*)::int AS orders, COALESCE(sum(o.total_kobo), 0)::bigint AS revenue_kobo FROM orders o WHERE ${where}`, args)).rows[0];
  const items = (await query(
    `SELECT oi.name_snapshot AS name, sum(oi.quantity)::int AS quantity, sum(oi.line_total_kobo)::bigint AS revenue_kobo
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE ${where} GROUP BY oi.name_snapshot ORDER BY sum(oi.line_total_kobo) DESC`,
    args
  )).rows;
  res.json({
    from: from.toISOString(),
    to: to.toISOString(),
    orders: t.orders,
    revenue_kobo: Number(t.revenue_kobo),
    items: items.map((i) => ({ name: i.name, quantity: i.quantity, revenue_kobo: Number(i.revenue_kobo) })),
  });
}));

// Everything needed to print one order's slip. Every print is logged, and later prints are marked REPRINT.
router.get('/orders/:id/slip', h(async (req, res) => {
  if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid order' });
  const o = (await query(
    `SELECT o.id, o.order_no, o.pickup_code, o.placed_at, o.order_type, o.status, o.notes, o.guest_name,
            o.delivery_fee_kobo, o.total_kobo, o.branch_id, b.name AS branch, u.full_name AS customer_name
       FROM orders o JOIN branches b ON b.id = o.branch_id LEFT JOIN users u ON u.id = o.customer_id
      WHERE o.id = $1`,
    [req.params.id]
  )).rows[0];
  if (!o || !(await canUseBranch(req, o.branch_id))) return res.status(404).json({ error: 'Order not found' });
  const items = (await query(
    `SELECT name_snapshot AS name, quantity, line_total_kobo FROM order_items WHERE order_id = $1 ORDER BY name_snapshot`,
    [o.id]
  )).rows;
  if (o.status === 'pending_payment') return res.status(409).json({ error: 'This order is not paid yet' });
  // One slip per order. The first print is free for anyone; reprints need a supervisor or above and are stamped REPRINT.
  // The lock stops two quick taps from both counting as the first print.
  let prior;
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [o.id]);
    prior = (await c.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'order.slip_printed' AND target_id = $1`, [o.id])).rows[0].n;
    if (prior >= 1 && !['owner', 'admin', 'supervisor'].includes(req.user.role)) {
      await c.query('ROLLBACK');
      return res.status(403).json({ error: 'This order’s slip was already printed. Ask a supervisor to reprint it.' });
    }
    await c.query(
      `INSERT INTO audit_log (actor_id, action, target_type, target_id, details) VALUES ($1, 'order.slip_printed', 'order', $2, $3::jsonb)`,
      [req.user.id, o.id, JSON.stringify({ print_no: prior + 1, order_no: o.order_no })]
    );
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  const note = o.notes
    ? o.notes.replace(' | Online order: pay at the outlet', '').replace('Online order: pay at the outlet', 'Pay at the outlet')
    : null;
  res.json({
    slip: {
      order_no: o.order_no,
      pickup_code: o.pickup_code,
      placed_at: o.placed_at,
      branch: o.branch,
      order_type: o.order_type,
      status: o.status,
      customer: o.customer_name || o.guest_name || null,
      notes: note,
      items: items.map((i) => ({ name: i.name, quantity: i.quantity, line_total_kobo: Number(i.line_total_kobo) })),
      delivery_fee_kobo: Number(o.delivery_fee_kobo || 0),
      total_kobo: Number(o.total_kobo),
      print_no: prior + 1,
      printed_at: new Date().toISOString(),
    },
  });
}));

// Is this outlet's print laptop online, and is anything waiting to print? Drives the "Printer online" light.
router.get('/print/status', h(async (req, res) => {
  const branchId = String(req.query.branch_id ?? '');
  if (!(await canUseBranch(req, branchId))) return res.status(403).json({ error: 'You do not work at that outlet' });
  const st = (await query(
    `SELECT count(*)::int AS stations, max(last_seen_at) AS seen FROM print_stations WHERE branch_id = $1 AND is_active = true`,
    [branchId]
  )).rows[0];
  const q = (await query(
    `SELECT count(*) FILTER (WHERE status IN ('queued', 'claimed'))::int AS waiting,
            count(*) FILTER (WHERE status = 'failed' AND created_at > now() - interval '24 hours')::int AS failed
       FROM print_jobs WHERE branch_id = $1`,
    [branchId]
  )).rows[0];
  res.json({
    has_station: st.stations > 0,
    online: !!st.seen && Date.now() - new Date(st.seen).getTime() < 30000,
    waiting: q.waiting,
    failed: q.failed,
  });
}));

// A supervisor or above asks for another copy. It goes through the same queue and is stamped REPRINT.
router.post('/orders/:id/reprint', h(async (req, res) => {
  if (!['owner', 'admin', 'supervisor'].includes(req.user.role)) return res.status(403).json({ error: 'Only a supervisor or above can reprint a slip' });
  if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid order' });
  const o = (await query(`SELECT id, order_no, branch_id FROM orders WHERE id = $1`, [req.params.id])).rows[0];
  if (!o || !(await canUseBranch(req, o.branch_id))) return res.status(404).json({ error: 'Order not found' });
  const st = await query(`SELECT 1 FROM print_stations WHERE branch_id = $1 AND is_active = true`, [o.branch_id]);
  if (st.rowCount === 0) return res.status(400).json({ error: 'No print laptop is set up for this outlet' });
  await query(`INSERT INTO print_jobs (branch_id, order_id, kind, requested_by) VALUES ($1, $2, 'reprint', $3)`, [o.branch_id, o.id, req.user.id]);
  await audit(req.user.id, 'order.slip_reprint_requested', 'order', o.id, { order_no: o.order_no });
  res.json({ ok: true });
}));

export default router;
