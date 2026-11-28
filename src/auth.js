import 'dotenv/config';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { query } from './db.js';

const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 32) {
  throw new Error('JWT_SECRET must be set and at least 32 characters long');
}

// Staff accounts are limited to one signed-in device at a time. Customers are not.
export const STAFF_ROLES = ['owner', 'admin', 'supervisor', 'staff'];

export const hashPassword = (plain) => bcrypt.hash(plain, 10);
export const verifyPassword = (plain, hash) => bcrypt.compare(plain, hash);

// sid is the account's current session id. Staff tokens carry it so an older device can be refused.
export function signToken(user, sid) {
  const payload = { sub: user.id, role: user.role };
  if (sid) payload.sid = sid;
  return jwt.sign(payload, SECRET, {
    algorithm: 'HS256',
    expiresIn: '15m',
  });
}

// Blocks the request unless a valid login token is sent.
// For staff accounts it also checks that this device is the one most recently logged in.
export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Login required' });
  let payload;
  try {
    payload = jwt.verify(token, SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
  req.user = { id: payload.sub, role: payload.role };
  if (STAFF_ROLES.includes(payload.role)) {
    try {
      const { rows } = await query(`SELECT session_id, is_active, deleted_at FROM users WHERE id = $1`, [payload.sub]);
      const u = rows[0];
      if (!u || !u.is_active || u.deleted_at) {
        return res.status(401).json({ error: 'This account is not available. Please log in again.' });
      }
      if (u.session_id && u.session_id !== payload.sid) {
        return res.status(401).json({ error: 'This account was signed in on another device. Please log in again.' });
      }
    } catch (err) {
      console.error('Session check error:', err);
      return res.status(500).json({ error: 'Something went wrong' });
    }
  }
  next();
}

// Allows only the listed roles, e.g. requireRole('owner', 'supervisor').
export const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user?.role)
    ? next()
    : res.status(403).json({ error: 'You do not have access to this' });
