import { Router } from 'express';
import crypto from 'node:crypto';
import { query } from './db.js';
import { slipToBytes } from './slipEscpos.js';

// The counter laptop's door into the print queue. It never logs in as a person: each outlet's laptop holds
// a secret key, and only a fingerprint of that key is kept in the database.
const router = Router();

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(s));
const naira = (kobo) => '₦' + (Number(kobo) / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const fmt = (iso) => new Date(iso).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });

const h = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error('Print station error:', err);
    res.status(500).json({ error: 'Something went wrong' });
  }
};

router.use(h(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!key) return res.status(401).json({ error: 'Print station key required' });
  const { rows } = await query(
    `UPDATE print_stations SET last_seen_at = now() WHERE key_hash = $1 AND is_active = true RETURNING id, branch_id, name`,
    [sha(key)]
  );
  if (!rows[0]) return res.status(401).json({ error: 'Unknown print station' });
  req.station = rows[0];
  next();
}));

async function buildSlip(job, uncertain) {
  const o = (await query(
    `SELECT o.id, o.order_no, o.pickup_code, o.placed_at, o.order_type, o.notes, o.guest_name,
            o.delivery_fee_kobo, o.total_kobo, b.name AS branch, u.full_name AS customer_name
       FROM orders o JOIN branches b ON b.id = o.branch_id LEFT JOIN users u ON u.id = o.customer_id
      WHERE o.id = $1`,
    [job.order_id]
  )).rows[0];
  if (!o) return null;
  const items = (await query(
    `SELECT name_snapshot AS name, quantity, line_total_kobo FROM order_items WHERE order_id = $1 ORDER BY name_snapshot`,
    [o.id]
  )).rows;
  const before = (await query(`SELECT count(*)::int AS n FROM print_jobs WHERE order_id = $1 AND status = 'printed'`, [o.id])).rows[0].n;
  // Anything that might already have come out of the printer is stamped as a copy.
  let copy = before + 1;
  if (uncertain) copy = Math.max(copy, 2);
  if (job.kind === 'reprint') copy = Math.max(copy, 2);
  const note = o.notes
    ? o.notes.replace(' | Online order: pay at the outlet', '').replace('Online order: pay at the outlet', 'Pay at the outlet')
    : null;
  return {
    order_no: o.order_no,
    pickup_code: o.pickup_code,
    placed_at: o.placed_at,
    branch: o.branch,
    order_type: o.order_type,
    customer: o.customer_name || o.guest_name || null,
    notes: note,
    items: items.map((i) => ({ name: i.name, quantity: i.quantity, line_total_kobo: Number(i.line_total_kobo) })),
    delivery_fee_kobo: Number(o.delivery_fee_kobo || 0),
    total_kobo: Number(o.total_kobo),
    print_no: copy,
    printed_at: new Date().toISOString(),
  };
}

// The laptop asks: is there anything to print? Returns one job at a time, as ready-to-print bytes.
router.post('/claim', h(async (req, res) => {
  const { branch_id: branchId, id: stationId } = req.station;
  // Give up on anything that has been waiting for hours, so the queue can never jam.
  await query(
    `UPDATE print_jobs SET status = 'failed', error = COALESCE(error, 'Not printed within 3 hours')
      WHERE branch_id = $1 AND status IN ('queued', 'claimed') AND created_at < now() - interval '3 hours'`,
    [branchId]
  );
  const j = (await query(
    `WITH pick AS (
       SELECT id, status AS prev FROM print_jobs
        WHERE branch_id = $1
          AND ((status = 'queued' AND (claimed_at IS NULL OR claimed_at < now() - interval '15 seconds'))
            OR (status = 'claimed' AND claimed_at < now() - interval '90 seconds'))
        ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     UPDATE print_jobs j SET status = 'claimed', claimed_at = now(), station_id = $2, attempts = j.attempts + 1
       FROM pick WHERE j.id = pick.id
     RETURNING j.id, j.order_id, j.kind, j.attempts, pick.prev`,
    [branchId, stationId]
  )).rows[0];
  if (!j) return res.json({ job: null });
  const slip = await buildSlip(j, j.prev === 'claimed');
  if (!slip) {
    await query(`UPDATE print_jobs SET status = 'failed', error = 'Order not found' WHERE id = $1`, [j.id]);
    return res.json({ job: null });
  }
  const bytes = slipToBytes(slip, { naira, fmt });
  res.json({
    job: { id: j.id, kind: j.kind, order_no: slip.order_no, copy: slip.print_no },
    bytes_base64: Buffer.from(bytes).toString('base64'),
  });
}));

// The laptop reports back. A failure puts the job back in the queue to be tried again shortly.
router.post('/jobs/:id/done', h(async (req, res) => {
  if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid job' });
  const { id: stationId } = req.station;
  if (req.body?.ok === true) {
    const r = await query(
      `UPDATE print_jobs SET status = 'printed', printed_at = now(), error = NULL WHERE id = $1 AND station_id = $2 AND status = 'claimed' RETURNING id`,
      [req.params.id, stationId]
    );
    return res.json({ ok: r.rowCount > 0 });
  }
  const msg = String(req.body?.error ?? 'Print failed').slice(0, 300);
  const r = await query(
    `UPDATE print_jobs SET status = 'queued', claimed_at = now(), error = $3 WHERE id = $1 AND station_id = $2 AND status = 'claimed' RETURNING id`,
    [req.params.id, stationId, msg]
  );
  res.json({ ok: false, requeued: r.rowCount > 0 });
}));

export default router;
