// Recruiting-department endpoints simulator (scenario 14). Plays every
// department's server:
//  - verifies the HMAC signature (constant-time) exactly as a real department
//    would (docs/events.md): a bad signature is rejected with 401
//  - records each delivery id once (re-deliveries are acknowledged, not
//    double-counted) and the sequence numbers, so gaps are visible
//  - fault switch: POST /admin/down {departments: [3]} makes those endpoints
//    answer 503 ("our server is down") until POST /admin/up
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { createApp, createLogger, envInt, errorHandler, type RawBodyRequest } from '@ph/shared';

const log = createLogger('sim-department');
const SEED = process.env.DEPT_SECRET_SEED ?? 'local-dept-secret-seed';
const secret = (id: number) => createHmac('sha256', SEED).update(`dept-${id}`).digest('hex');
const down = new Set<number>();
type Got = { deliveryId: string; seq: number; revision: number; verified: boolean; at: string; selected: number; changes: unknown };
const received = new Map<number, Got[]>();
let rejected = 0;
let redeliveries = 0;

const app = createApp('sim-department');

app.post('/hooks/:dept', (req, res) => {
  const dept = Number(req.params.dept);
  if (down.has(dept)) return void res.status(503).json({ error: 'department server is down' });
  const raw = (req as RawBodyRequest).rawBody ?? '';
  const sig = req.header('x-parikshahub-signature') ?? '';
  const expected = `sha256=${createHmac('sha256', secret(dept)).update(raw).digest('hex')}`;
  const ok = sig.length === expected.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  if (!ok) {
    rejected++;
    return void res.status(401).json({ error: 'bad signature' });
  }
  const id = req.header('x-parikshahub-delivery') ?? '';
  const list = received.get(dept) ?? [];
  if (list.some((g) => g.deliveryId === id)) {
    redeliveries++;
    return void res.json({ ok: true, duplicate: true });
  }
  list.push({ deliveryId: id, seq: Number(req.header('x-parikshahub-seq')), revision: req.body.revision, verified: true, at: new Date().toISOString(), selected: req.body.selected?.length ?? 0, changes: req.body.changes });
  received.set(dept, list);
  res.json({ ok: true });
});

app.get('/admin/received', (req, res) => {
  const { dept } = z.object({ dept: z.coerce.number().int().optional() }).parse(req.query);
  const out = [...received.entries()]
    .filter(([d]) => !dept || d === dept)
    .map(([d, list]) => {
      const seqs = list.map((g) => g.seq).sort((a, b) => a - b);
      const gaps = seqs.filter((s, i) => i > 0 && s !== seqs[i - 1]! + 1);
      return { department: d, count: list.length, seqs, gaps, items: list };
    });
  res.json({ departments: out, rejected, redeliveries, down: [...down] });
});
app.post('/admin/down', (req, res) => {
  for (const d of z.object({ departments: z.array(z.number().int()) }).parse(req.body).departments) down.add(d);
  res.json({ down: [...down] });
});
app.post('/admin/up', (_req, res) => {
  down.clear();
  res.json({ down: [] });
});

app.use(errorHandler(log));
app.listen(envInt('PORT', 4000), () => log.info('department endpoints simulator listening'));
