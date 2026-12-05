// Sessions for the web UI: an HMAC-signed token in an HttpOnly cookie.
// Stateless (no session store): the payload says who you are and your role;
// the signature proves the gateway issued it; it expires after SESSION_HOURS.
import { createHmac, scryptSync, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export type Role = 'candidate' | 'controller' | 'reviewer' | 'hub' | 'department';
export type Session = { role: Role; name: string; exp: number; applicationNo?: number; applicationId?: string; dob?: string };

const SECRET = process.env.SESSION_SECRET ?? 'local-dev-session-secret-not-for-production';
const HOURS = Number(process.env.SESSION_HOURS ?? 8);
export const COOKIE = 'ph_session';

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('base64url');

export function issue(s: Omit<Session, 'exp'>): string {
  const body = b64(JSON.stringify({ ...s, exp: Date.now() + HOURS * 3600_000 }));
  return `${body}.${sign(body)}`;
}

export function read(token: string | undefined): Session | null {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const a = Buffer.from(sign(body));
  const b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const s = JSON.parse(Buffer.from(body, 'base64url').toString()) as Session;
  return s.exp > Date.now() ? s : null;
}

export function cookieOf(req: Request): string | undefined {
  const raw = req.header('cookie') ?? '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

/** Staff demo accounts: "user:password,..." (DEMO_STAFF). The username is the role. */
const STAFF_ROLES: Role[] = ['controller', 'reviewer', 'hub', 'department'];
const staff = new Map<string, { role: Role; hash: Buffer; salt: string }>();
for (const pair of (process.env.DEMO_STAFF ?? 'controller:controller-demo,reviewer:reviewer-demo,hub:hub-demo,department:department-demo').split(',')) {
  const [user, pass] = pair.split(':');
  if (!user || !pass || !STAFF_ROLES.includes(user as Role)) continue;
  const salt = `ph-${user}`;
  staff.set(user, { role: user as Role, salt, hash: scryptSync(pass, salt, 32) });
}

export function checkStaff(user: string, pass: string): Role | null {
  const s = staff.get(user);
  if (!s) return null;
  const h = scryptSync(pass, s.salt, 32);
  return timingSafeEqual(h, s.hash) ? s.role : null;
}

/** Only these roles may call the route; everyone else gets 401/403. */
export function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const s = read(cookieOf(req));
    if (!s) return void res.status(401).json({ error: 'please log in' });
    if (!roles.includes(s.role)) return void res.status(403).json({ error: `this needs the ${roles.join(' or ')} role` });
    (req as Request & { session: Session }).session = s;
    next();
  };
}

export const sessionOf = (req: Request) => (req as Request & { session: Session }).session;
