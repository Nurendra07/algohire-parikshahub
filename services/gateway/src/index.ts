import { randomUUID } from 'node:crypto';
// Gateway: the one entry point for the web UI. It serves the built React app
// (web/dist) and a small role-based API under /api/gw. Every route checks the
// session's role and calls the owning service's documented API, never a
// database. A candidate can only ever see their OWN data (invariant 10): their
// roll number and id come from the signed session, not from the request.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { createApp, createLogger, createRedis, env, envInt, errorHandler, HttpError, readTrace } from '@ph/shared';
import { checkStaff, COOKIE, cookieOf, issue, read, requireRole, sessionOf } from './auth.ts';

const log = createLogger('gateway');
const U = {
  applications: env('APPLICATIONS_URL'),
  payments: env('PAYMENTS_URL'),
  allocation: env('ALLOCATION_URL'),
  admitcards: env('ADMITCARDS_URL'),
  scanning: env('SCANNING_URL'),
  scoring: env('SCORING_URL'),
  results: env('RESULTS_URL'),
  resultsApi: env('RESULTS_API_URL'),
  notifications: env('NOTIFICATIONS_URL'),
  hub: env('SIM_HUB_URL'),
};
const SECURE = process.env.COOKIE_SECURE === 'true';
const redis = createRedis(env('REDIS_URL'));

/** Call a service; returns {status, body}. Never throws on 4xx. */
async function call(base: string, path: string, init: { method?: string; body?: unknown; traceId?: string } = {}) {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.traceId) headers['x-trace-id'] = init.traceId;
  const r = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await r.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  return { status: r.status, body };
}
/** The UUID one below `id` (as a 128-bit number), so "after it" starts exactly at `id`. */
function uuidBefore(id: string): string {
  const n = BigInt(`0x${id.replace(/-/g, '')}`) - 1n;
  const h = n.toString(16).padStart(32, '0');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const pass = (res: Response, r: { status: number; body: unknown }) => res.status(r.status).json(r.body);
const okOrNull = (r: { status: number; body: any }) => (r.status < 400 ? r.body : null);

const app = createApp('gateway');

// ---------- per-IP rate limits (public URL, public repo) ----------
// Token buckets in memory: generous for people, tight enough that one client
// cannot flood the platform. Logins are limited much harder (password guessing).
// The client IP comes from Cloudflare (cf-connecting-ip) or nginx (x-forwarded-for).
const buckets = new Map<string, { tokens: number; at: number }>();
function allow(key: string, perSecond: number, burst: number) {
  const now = performance.now();
  const b = buckets.get(key) ?? { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
  b.at = now;
  const ok = b.tokens >= 1;
  if (ok) b.tokens -= 1;
  buckets.set(key, b);
  if (buckets.size > 50_000) buckets.clear(); // bounded memory
  return ok;
}
const clientIp = (req: Request) => req.header('cf-connecting-ip') ?? req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? req.socket.remoteAddress ?? 'unknown';
app.use('/api/gw', (req, res, next) => {
  const ip = clientIp(req);
  const login = req.path.startsWith('/auth/') && req.method === 'POST' && req.path !== '/auth/logout';
  const ok = login ? allow(`login:${ip}`, 10 / 60, 10) : allow(`api:${ip}`, Number(process.env.RATE_PER_SECOND ?? 20), Number(process.env.RATE_BURST ?? 60));
  if (!ok) return void res.status(429).setHeader('retry-after', login ? '60' : '1').json({ error: login ? 'too many login attempts; wait a minute' : 'too many requests; slow down' });
  next();
});

// ---------- auth ----------
function setSession(res: Response, token: string) {
  res.setHeader('set-cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=28800${SECURE ? '; Secure' : ''}`);
}

app.post('/api/gw/auth/candidate', async (req, res) => {
  const { rollNo, dob } = z.object({ rollNo: z.coerce.number().int().positive(), dob: z.iso.date() }).parse(req.body);
  const r = await call(U.applications, '/applications/lookup-by-no', { body: { nos: [rollNo] } });
  const a = (r.body as { id: string; applicationNo: number; dob: string }[] | null)?.[0];
  // Same answer for "no such roll number" and "wrong date of birth": nothing to probe.
  if (!a || a.dob !== dob) throw new HttpError(401, 'roll number and date of birth do not match');
  setSession(res, issue({ role: 'candidate', name: `Roll ${rollNo}`, applicationNo: rollNo, applicationId: a.id, dob }));
  res.json({ role: 'candidate', name: `Roll ${rollNo}` });
});

app.post('/api/gw/auth/staff', async (req, res) => {
  const { username, password } = z.object({ username: z.string().min(1), password: z.string().min(1) }).parse(req.body);
  const role = checkStaff(username, password);
  if (!role) throw new HttpError(401, 'wrong username or password');
  setSession(res, issue({ role, name: username }));
  res.json({ role, name: username });
});

app.post('/api/gw/auth/logout', (_req, res) => {
  res.setHeader('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/gw/auth/me', (req, res) => {
  const s = read(cookieOf(req));
  if (!s) return void res.status(401).json({ error: 'not logged in' });
  res.json({ role: s.role, name: s.name, applicationNo: s.applicationNo });
});

// ---------- public: the admit-card QR check (no login; masked details only) ----------
app.get('/api/gw/verify/:cardId', async (req, res) => pass(res, await call(U.admitcards, `/verify/${z.uuid().parse(req.params.cardId)}`)));

// ---------- public: apply as a new candidate (demo) ----------
// The same two calls a real applicant makes: submit the application, then pay
// the Rs 500 fee through the payment gateway. Both carry one trace id, so the
// controller's Trace box shows the whole path (application -> payment ->
// gateway confirmation -> allocation). The new candidate is logged in at once.
// Limited to 3 per minute per IP: it writes to the database.
app.post('/api/gw/public/apply', async (req, res) => {
  if (!allow(`apply:${clientIp(req)}`, 3 / 60, 3)) return void res.status(429).setHeader('retry-after', '60').json({ error: 'too many applications from this address; wait a minute' });
  const b = z
    .object({
      name: z.string().trim().min(2).max(80),
      dob: z.iso.date(),
      phone: z.string().regex(/^[0-9]{10}$/, 'phone must be 10 digits'),
      category: z.enum(['GEN', 'OBC', 'SC', 'ST', 'EWS']),
      districtPrefs: z.array(z.number().int().min(1).max(30)).length(3),
      needsGroundFloor: z.boolean().default(false),
    })
    .parse(req.body);
  const traceId = `apply-${randomUUID().slice(0, 8)}`;
  const app_ = await call(U.applications, '/applications', { traceId, body: { ...b, email: `demo+${traceId}@example.test` } });
  if (app_.status !== 201) return void pass(res, app_);
  const { applicationId, applicationNo } = app_.body as { applicationId: string; applicationNo: number };
  // Payments learns about the applicant from the applications.submitted event, a
  // moment later: until then it answers 409 "try again shortly". Retry briefly;
  // if it is still not there, the candidate page offers the Pay button.
  let paid = await call(U.payments, '/payments', { traceId, body: { applicationId, purpose: 'exam_fee' } });
  for (let i = 0; i < 20 && paid.status === 409; i++) {
    await new Promise((r) => setTimeout(r, 1_000));
    paid = await call(U.payments, '/payments', { traceId, body: { applicationId, purpose: 'exam_fee' } });
  }
  setSession(res, issue({ role: 'candidate', name: `Roll ${applicationNo}`, applicationNo, applicationId, dob: b.dob }));
  res.status(201).json({ role: 'candidate', name: `Roll ${applicationNo}`, applicationNo, traceId, payment: paid.body });
});

// ---------- public: the landing page's live numbers (no login, cached 30 s) ----------
// Counts only, plus three demo candidate logins (fake seeded people from the
// live merit list) so a visitor can try the candidate view. Set
// PUBLIC_DEMO_LOGINS=false to hide those on a real exam.
let summary: { at: number; body: unknown } | null = null;
app.get('/api/gw/public/summary', async (_req, res) => {
  if (summary && Date.now() - summary.at < 30_000) return void res.json(summary.body);
  const [apps, alloc, live] = await Promise.all([call(U.applications, '/admin/stats'), call(U.allocation, '/allocation/runs'), call(U.resultsApi, '/results')]);
  let demoCandidates: { rollNo: number; dob: string; rank: number }[] = [];
  if (process.env.PUBLIC_DEMO_LOGINS !== 'false' && live.body?.published) {
    const merit = await call(U.results, `/admin/publications/${live.body.revision}/merit?limit=3`);
    const nos = (merit.body ?? []).map((m: any) => m.applicationNo);
    const people = nos.length ? okOrNull(await call(U.applications, '/applications/lookup-by-no', { body: { nos } })) : [];
    const dob = new Map<number, string>((people ?? []).map((p: any) => [p.applicationNo, p.dob]));
    demoCandidates = (merit.body ?? []).filter((m: any) => dob.has(m.applicationNo)).map((m: any) => ({ rollNo: m.applicationNo, dob: dob.get(m.applicationNo)!, rank: m.rank }));
  }
  const body = {
    applicants: apps.body?.applications ?? null,
    seated: (Array.isArray(alloc.body) ? alloc.body.find((r: any) => r.isCurrent)?.allocated : null) ?? null,
    result: live.body?.published ? { revision: live.body.revision, ranked: live.body.total, reason: live.body.reason, publishedAt: live.body.publishedAt } : null,
    demoCandidates,
    // Only on a local stack (no HTTPS) are the staff logins the public '-demo' ones.
    staffDemoPasswords: !SECURE,
  };
  summary = { at: Date.now(), body };
  res.json(body);
});

// ---------- candidate: only their own data ----------
const cand = requireRole('candidate');

app.get('/api/gw/me', cand, async (req, res) => {
  const s = sessionOf(req);
  const [application, payments, seat, card, marks, result] = await Promise.all([
    call(U.applications, `/applications/${s.applicationId}`),
    call(U.payments, `/payments/applications/${s.applicationId}`),
    call(U.allocation, `/allocation/candidates/${s.applicationId}`),
    call(U.admitcards, `/admit-cards/candidates/${s.applicationId}`),
    call(U.scoring, `/candidates/${s.applicationNo}/marks`),
    call(U.resultsApi, `/results/${s.applicationNo}?dob=${s.dob}`),
  ]);
  res.json({
    application: okOrNull(application),
    payments: okOrNull(payments),
    seat: okOrNull(seat),
    admitCard: card.body,
    marks: okOrNull(marks),
    result: result.body,
  });
});

app.get('/api/gw/me/admit-card.pdf', cand, async (req, res) => {
  const s = sessionOf(req);
  const r = await fetch(`${U.admitcards}/admit-cards/candidates/${s.applicationId}/pdf`);
  if (!r.ok) return void res.status(r.status).json(await r.json());
  res.setHeader('content-type', 'application/pdf');
  res.setHeader('content-disposition', r.headers.get('content-disposition') ?? 'inline');
  res.send(Buffer.from(await r.arrayBuffer()));
});

app.post('/api/gw/me/pay', cand, async (req, res) => {
  const s = sessionOf(req);
  pass(res, await call(U.payments, '/payments', { body: { applicationId: s.applicationId, purpose: 'exam_fee' } }));
});

app.post('/api/gw/me/objections', cand, async (req, res) => {
  const s = sessionOf(req);
  const o = z.object({ shift: z.number().int(), question: z.number().int(), proposed: z.array(z.string()).min(1), reason: z.string().min(1) }).parse(req.body);
  const filed = await call(U.scoring, '/objections', { body: { ...o, applicationId: s.applicationId, applicationNo: s.applicationNo } });
  if (filed.status >= 400) return void pass(res, filed);
  // Pay the Rs 100 fee (the charge appears once payments has the event; retry briefly).
  let paid = { status: 409, body: null as unknown };
  for (let i = 0; i < 20 && paid.status === 409; i++) {
    paid = await call(U.payments, '/payments', { body: { applicationId: s.applicationId, purpose: 'objection', reference: filed.body.objectionId } });
    if (paid.status === 409) await new Promise((r) => setTimeout(r, 300));
  }
  res.json({ objection: filed.body, payment: paid.body });
});

app.get('/api/gw/me/objections/:id', cand, async (req, res) => pass(res, await call(U.scoring, `/objections/${z.uuid().parse(req.params.id)}`)));

// ---------- controller (board operator) ----------
const ctl = requireRole('controller');

// The invariant checks are slow (they read whole tables), so they have their own
// endpoint: the controller page renders at once and the checks fill in.
app.get('/api/gw/ctl/invariants', ctl, async (_req, res) => {
  const inv = async (name: string, base: string) => {
    const t0 = performance.now();
    const r = await call(base, '/admin/invariants').catch((err) => ({ status: 503, body: { ok: false, error: String(err) } }));
    return { name, ok: r.body?.ok === true, ms: Math.round(performance.now() - t0) };
  };
  res.json(
    await Promise.all([
      inv('payments (1)', U.payments),
      inv('allocation (2, 3)', U.allocation),
      inv('admit cards (8)', U.admitcards),
      inv('scanning (4)', U.scanning),
      inv('scoring (4, 5)', U.scoring),
      inv('results (6, 7)', U.results),
      inv('notifications (9)', U.notifications),
    ]),
  );
});

app.get('/api/gw/ctl/overview', ctl, async (_req, res) => {
  const [runs, cardRuns, pubs, clock, norm, k1, k2, k3] = await Promise.all([
    call(U.allocation, '/allocation/runs'),
    call(U.admitcards, '/admin/card-runs'),
    call(U.results, '/admin/publications'),
    call(U.results, '/admin/clock'),
    call(U.scoring, '/normalisations/latest'),
    call(U.scoring, '/keys/1'),
    call(U.scoring, '/keys/2'),
    call(U.scoring, '/keys/3'),
  ]);
  const lastKey = (r: any) => (Array.isArray(r.body) && r.body.length ? { version: r.body.at(-1).version, status: r.body.at(-1).status } : null);
  // Can the latest normalisation be published? (same gate the results service applies)
  const readiness = norm.status < 300 ? okOrNull(await call(U.scoring, `/normalisations/${norm.body.version}/readiness`)) : null;
  res.json({
    readiness,
    clock: clock.body,
    allocationRuns: (runs.body ?? []).slice(0, 5),
    cardRuns: (cardRuns.body ?? []).slice(0, 5),
    publications: (pubs.body ?? []).slice(0, 5),
    normalisation: okOrNull(norm),
    keys: { 1: lastKey(k1), 2: lastKey(k2), 3: lastKey(k3) },
  });
});
app.get('/api/gw/ctl/alerts', ctl, async (_req, res) => pass(res, await call(U.notifications, '/admin/alerts?audience=controller&open=true')));
app.post('/api/gw/alerts/:id/ack', requireRole('controller', 'hub'), async (req, res) => {
  pass(res, await call(U.notifications, `/admin/alerts/${z.uuid().parse(req.params.id)}/ack`, { body: { by: sessionOf(req).name } }));
});
// One trace id across every service and worker (requests, events, jobs).
app.get('/api/gw/ctl/trace/:traceId', ctl, async (req, res) => res.json(await readTrace(redis, z.string().min(1).max(100).parse(req.params.traceId))));
app.get('/api/gw/ctl/centres', ctl, async (_req, res) => pass(res, await call(U.allocation, '/allocation/centres')));
app.post('/api/gw/ctl/allocation-runs', ctl, async (req, res) => pass(res, await call(U.allocation, '/allocation/runs', { body: { publish: z.object({ publish: z.boolean().default(true) }).parse(req.body ?? {}).publish } })));
app.post('/api/gw/ctl/card-runs', ctl, async (req, res) => {
  const b = z.object({ limit: z.number().int().positive().optional(), centreId: z.number().int().optional(), all: z.boolean().optional(), rollNo: z.number().int().positive().optional() }).parse(req.body ?? {});
  // rollNo: release ONE candidate's card (e.g. someone who just applied and was
  //      seated by a newly published allocation). Admit cards page through the
  //      allocation by application id, so "the one after the id just below theirs,
  //      limit 1" is exactly that candidate. We check they hold a seat first.
  if (b.rollNo) {
    const who = await call(U.applications, '/applications/lookup-by-no', { body: { nos: [b.rollNo] } });
    const a = (who.body as { id: string }[] | null)?.[0];
    if (!a) throw new HttpError(404, `no applicant with roll number ${b.rollNo}`);
    const seat = await call(U.allocation, `/allocation/candidates/${a.id}`);
    if (seat.status >= 400 || !seat.body) throw new HttpError(409, `roll ${b.rollNo} has no seat in the published allocation yet: publish a new allocation first`);
    return void pass(res, await call(U.admitcards, '/admin/card-runs', { body: { afterApplicationId: uuidBefore(a.id), limit: 1 } }));
  }
  // all: the real release, every candidate in the published allocation (those
  //      who already hold a valid card for their seat are skipped).
  // limit N: a demo release that starts at a random point in the candidate list,
  //      so it generates fresh cards (a window that already has cards would
  //      finish instantly with 0 new ones, and a worker-crash demo would show nothing).
  const body = b.all ? {} : b.limit && !b.centreId ? { ...b, afterApplicationId: randomUUID() } : b;
  pass(res, await call(U.admitcards, '/admin/card-runs', { body }));
});
app.post('/api/gw/ctl/centres/:id/cancel', ctl, async (req, res) => {
  pass(res, await call(U.allocation, `/admin/centres/${z.coerce.number().int().parse(req.params.id)}/cancel`, { body: { reason: 'centre_cancelled' } }));
});
app.post('/api/gw/ctl/keys/:shift/finalise', ctl, async (req, res) => {
  const shift = z.coerce.number().int().min(1).max(3).parse(req.params.shift);
  pass(res, await call(U.scoring, `/keys/${shift}/revisions`, { body: { status: 'final', reason: `final answer key, shift ${shift}` } }));
});
// Recompute normalisation now (e.g. after late sheets or reviews); queued in the scoring worker.
app.post('/api/gw/ctl/normalise', ctl, async (req, res) => {
  const { reason } = z.object({ reason: z.string().min(1).max(200).default('recomputed by the controller') }).parse(req.body ?? {});
  pass(res, await call(U.scoring, '/admin/normalise', { body: { reason } }));
});
app.post('/api/gw/ctl/publications', ctl, async (req, res) => {
  const b = z.object({ publishInMinutes: z.number().min(0).max(10_080).default(5), reason: z.string().min(1).default('Final result') }).parse(req.body ?? {});
  const now = new Date((await call(U.results, '/admin/clock')).body.now);
  pass(res, await call(U.results, '/admin/publications', { body: { publishAt: new Date(now.getTime() + b.publishInMinutes * 60_000).toISOString(), reason: b.reason } }));
});
app.post('/api/gw/ctl/clock', ctl, async (req, res) => {
  pass(res, await call(U.results, '/admin/clock', { body: { now: z.object({ now: z.iso.datetime().nullable() }).parse(req.body).now } }));
});
app.post('/api/gw/ctl/faults/admitcards', ctl, async (req, res) => {
  pass(res, await call(U.admitcards, '/admin/faults', { body: { crashAfter: z.object({ crashAfter: z.number().int().min(0) }).parse(req.body).crashAfter } }));
});

// ---------- reviewer (examiner) ----------
const rev = requireRole('reviewer');
app.get('/api/gw/rev/queue', rev, async (_req, res) => pass(res, await call(U.scoring, '/review')));
app.post('/api/gw/rev/queue/:sheetId', rev, async (req, res) => {
  const { marks } = z.object({ marks: z.string() }).parse(req.body);
  pass(res, await call(U.scoring, `/review/${encodeURIComponent(String(req.params.sheetId))}`, { body: { marks, reviewer: sessionOf(req).name } }));
});
app.get('/api/gw/rev/objections', rev, async (_req, res) => pass(res, await call(U.scoring, '/objections')));
app.post('/api/gw/rev/objections/decide', rev, async (req, res) => {
  const b = z.object({ shift: z.number().int(), question: z.number().int(), upheld: z.boolean() }).parse(req.body);
  pass(res, await call(U.scoring, '/objections/decisions', { body: b }));
});

// ---------- scanning hub operator ----------
const hub = requireRole('hub');
app.post('/api/gw/hub/upload', hub, async (req, res) => {
  const b = z
    .object({ sheets: z.number().int().min(1).max(20_000), shift: z.number().int().min(1).max(3), startApplicationNo: z.number().int().positive(), seed: z.number().int(), breakAfterBytes: z.number().int().positive().optional(), resumeUploadId: z.uuid().optional(), unreadableRate: z.number().min(0).max(1).default(0), chunkBytes: z.number().int().min(256).max(4_194_304).default(4_096) })
    .parse(req.body);
  pass(res, await call(U.hub, '/admin/upload', { body: { ...b, hubId: `hub-${sessionOf(req).name}` } }));
});
app.get('/api/gw/hub/alerts', hub, async (_req, res) => pass(res, await call(U.notifications, '/admin/alerts?audience=hub&open=true')));
app.get('/api/gw/hub/uploads', hub, async (_req, res) => pass(res, await call(U.scanning, '/uploads')));

// ---------- recruiting department ----------
const dept = requireRole('department');
app.get('/api/gw/dept/merit', dept, async (req, res) => {
  const { limit, offset } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
  const live = await call(U.resultsApi, '/results');
  if (!live.body?.published) return void res.json({ published: false });
  const merit = await call(U.results, `/admin/publications/${live.body.revision}/merit?limit=${limit}&offset=${offset}`);
  res.json({ published: true, revision: live.body.revision, reason: live.body.reason, total: live.body.total, rows: merit.body });
});

// ---------- the web app ----------
const dist = fileURLToPath(new URL('../../../web/dist', import.meta.url));
if (existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^(?!\/api\/).*/, (_req: Request, res: Response) => res.sendFile(`${dist}/index.html`));
} else {
  log.warn({ dist }, 'web/dist not built: only the API is served');
}

app.use(errorHandler(log));
const port = envInt('PORT', 3000);
app.listen(port, () => log.info({ port }, 'gateway listening'));
