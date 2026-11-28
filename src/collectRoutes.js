import { Router } from 'express';
import { pool, query } from './db.js';
import { requireAuth, requireRole } from './auth.js';

// Counter hand-over: the customer shows a printed slip, the server types the pick-up code,
// checks the order, and hands the meal over. A slip can only be used once.
const router = Router();
router.use(requireAuth, requireRole('owner', 'admin', 'supervisor', 'staff'));

const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(s));
const isManager = (role) => ['owner', 'admin'].includes(role);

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

export default router;
