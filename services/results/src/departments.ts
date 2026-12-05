// Recruiting departments (scenario 14). "We need the list of candidates
// selected for our posts, and we need to know at once if a selection changes,
// even if our server was down when it did."
//  - each department fills its posts from the merit list, in department order
//  - every revision records each department's selection
//  - a department whose selection CHANGED gets a signed notice (its own outbox
//    row, gap-free sequence number), delivered in sequence order
//  - delivery retries with exponential back-off on the platform clock, up to
//    7 days; a department that was down for a day receives it when it is back
import { createHmac, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, lt, lte, sql } from 'drizzle-orm';
import { clock, type Db, type Logger, type Tx } from '@ph/shared';
import { departments, deptNotifications, revisions, selections } from './schema.ts';

const SECRET_SEED = process.env.DEPT_SECRET_SEED ?? 'local-dept-secret-seed';
const WEBHOOK_BASE = process.env.DEPT_WEBHOOK_BASE ?? 'http://sim-department:4000';
const RETRY_BASE_MS = Number(process.env.DEPT_RETRY_BASE_MS ?? 30_000);
const MAX_AGE_MS = 7 * 24 * 3600_000;

export const departmentSecret = (id: number) => createHmac('sha256', SECRET_SEED).update(`dept-${id}`).digest('hex');
export const sign = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const SEED = [
  { id: 1, name: 'Revenue Department', posts: 20 },
  { id: 2, name: 'Police Department', posts: 20 },
  { id: 3, name: 'Health Department', posts: 20 },
  { id: 4, name: 'School Education', posts: 20 },
  { id: 5, name: 'Transport Department', posts: 20 },
];

export async function seedDepartments(db: Db) {
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(departments)) as [{ n: number }];
  if (n > 0) return;
  await db
    .insert(departments)
    .values(SEED.map((d) => ({ ...d, webhookUrl: `${WEBHOOK_BASE}/hooks/${d.id}`, secret: departmentSecret(d.id) })))
    .onConflictDoNothing();
}

/** Record who each department selects in this revision, and queue notices for changes. Inside the build transaction. */
export async function recordSelections(tx: Tx, revision: number, rows: { applicationNo: number; rank: number }[], meta: { reason: string; publishAt: Date }) {
  const depts = await tx.select().from(departments).orderBy(asc(departments.id)).for('update');
  const byRank = [...rows].sort((a, b) => a.rank - b.rank);
  let next = 0;
  const now = clock.now();
  const [prev] = await tx.select().from(revisions).where(and(lt(revisions.revision, revision), eq(revisions.status, 'ready'))).orderBy(desc(revisions.revision)).limit(1);
  let notices = 0;
  for (const d of depts) {
    const mine = byRank.slice(next, next + d.posts);
    next += d.posts;
    if (mine.length) await tx.insert(selections).values(mine.map((m) => ({ revision, departmentId: d.id, applicationNo: m.applicationNo, rank: m.rank })));
    const before = prev ? await tx.select().from(selections).where(and(eq(selections.revision, prev.revision), eq(selections.departmentId, d.id))) : [];
    const was = new Map(before.map((b) => [b.applicationNo, b.rank]));
    const is = new Map(mine.map((m) => [m.applicationNo, m.rank]));
    const added = mine.filter((m) => !was.has(m.applicationNo)).map((m) => m.applicationNo);
    const removed = before.filter((b) => !is.has(b.applicationNo)).map((b) => b.applicationNo);
    const reranked = mine.filter((m) => was.has(m.applicationNo) && was.get(m.applicationNo) !== m.rank).map((m) => m.applicationNo);
    if (prev && added.length === 0 && removed.length === 0 && reranked.length === 0) continue; // not affected
    const seq = d.lastSeq + 1;
    await tx.update(departments).set({ lastSeq: seq }).where(eq(departments.id, d.id));
    await tx.insert(deptNotifications).values({
      id: randomUUID(),
      departmentId: d.id,
      revision,
      seq,
      body: {
        department: { id: d.id, name: d.name, posts: d.posts },
        revision,
        previousRevision: prev?.revision ?? null,
        reason: meta.reason,
        publishAt: meta.publishAt.toISOString(),
        seq,
        selected: mine.map((m) => ({ applicationNo: m.applicationNo, rank: m.rank })),
        changes: { added, removed, reranked },
      },
      status: 'pending',
      nextAttemptAt: now,
      createdAt: now,
    });
    notices++;
  }
  return notices;
}

/** Deliver due notices, oldest sequence first per department; a failure stops that department (order kept). */
export async function deliverDue(db: Db, log: Logger) {
  const now = clock.now();
  const due = await db
    .select()
    .from(deptNotifications)
    .where(and(eq(deptNotifications.status, 'pending'), lte(deptNotifications.nextAttemptAt, now)))
    .orderBy(asc(deptNotifications.departmentId), asc(deptNotifications.seq))
    .limit(100);
  const blocked = new Set<number>();
  for (const n of due) {
    if (blocked.has(n.departmentId)) continue;
    // Never deliver seq N while an earlier one for the same department is undelivered.
    const [earlier] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(deptNotifications)
      .where(and(eq(deptNotifications.departmentId, n.departmentId), eq(deptNotifications.status, 'pending'), lt(deptNotifications.seq, n.seq)));
    if ((earlier?.n ?? 0) > 0) {
      blocked.add(n.departmentId);
      continue;
    }
    const [d] = await db.select().from(departments).where(eq(departments.id, n.departmentId));
    const body = JSON.stringify(n.body);
    let ok = false;
    let error = '';
    try {
      const r = await fetch(d!.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-parikshahub-signature': sign(d!.secret, body), 'x-parikshahub-delivery': n.id, 'x-parikshahub-seq': String(n.seq) },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      ok = r.ok;
      error = ok ? '' : `HTTP ${r.status}`;
    } catch (err) {
      error = String((err as Error).message);
    }
    if (ok) {
      await db.update(deptNotifications).set({ status: 'delivered', deliveredAt: clock.now(), attempts: n.attempts + 1, lastError: null }).where(eq(deptNotifications.id, n.id));
      continue;
    }
    blocked.add(n.departmentId);
    const attempts = n.attempts + 1;
    const giveUp = clock.nowMs() - n.createdAt.getTime() > MAX_AGE_MS;
    const backoff = Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts, 10), 6 * 3600_000);
    await db
      .update(deptNotifications)
      .set({ attempts, lastError: error, status: giveUp ? 'gave_up' : 'pending', nextAttemptAt: new Date(clock.nowMs() + backoff) })
      .where(eq(deptNotifications.id, n.id));
    log.warn({ department: n.departmentId, seq: n.seq, attempts, error, retryInMs: backoff }, 'department notice not delivered; will retry');
  }
}
