// Scanning-hub simulator. Generates a batch of answer sheets from a seed
// (the same seed always gives byte-identical sheets) and uploads it to the
// scanning service in chunks, like a hub on a poor network.
//
// POST /admin/upload
//   { hubId, seed, sheets, startApplicationNo, shift,
//     chunkBytes?,          size of each chunk
//     breakAfterBytes?,     the connection drops after this much: one torn
//                           chunk is sent (must be rejected), then the hub stops
//     resumeUploadId?,      continue an interrupted upload from the server's offset
//     unreadableRate?,      share of sheets with an unreadable mark ('?')
//     corruptCount? }       first N sheets are garbage (unparseable)
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { createApp, createLogger, encodeSheet, env, envInt, errorHandler, prng, QUESTIONS } from '@ph/shared';

const log = createLogger('sim-scan-hub');
const SCANNING = env('SCANNING_URL');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const UploadReq = z.object({
  hubId: z.string().default('hub-01'),
  seed: z.number().int().default(1),
  sheets: z.number().int().min(1).max(20_000).default(200),
  startApplicationNo: z.number().int().min(1).default(1),
  shift: z.number().int().min(1).max(3).default(1),
  chunkBytes: z.number().int().min(256).max(4 * 1024 * 1024).default(64 * 1024),
  breakAfterBytes: z.number().int().min(1).optional(),
  resumeUploadId: z.uuid().optional(),
  unreadableRate: z.number().min(0).max(1).default(0),
  corruptCount: z.number().int().min(0).default(0),
  /** Explicit roll numbers (instead of startApplicationNo..+sheets), e.g. real seated candidates of one shift. */
  applicationNos: z.array(z.number().int().positive()).max(20_000).optional(),
});
type UploadReq = z.infer<typeof UploadReq>;

/** Deterministic batch: same request fields -> same bytes. */
export function buildBatch(q: UploadReq) {
  const r = prng(q.seed);
  const files: { sheetId: string; bytes: Buffer }[] = [];
  const count = q.applicationNos?.length ?? q.sheets;
  for (let i = 0; i < count; i++) {
    const applicationNo = q.applicationNos ? q.applicationNos[i]! : q.startApplicationNo + i;
    const sheetId = `SH-${q.shift}-${applicationNo}`;
    let marks = Array.from({ length: QUESTIONS }, () => (r.chance(0.1) ? '-' : 'ABCD'[r.int(0, 3)]!)).join('');
    if (r.chance(q.unreadableRate)) {
      const at = r.int(0, QUESTIONS - 1);
      marks = marks.slice(0, at) + '?' + marks.slice(at + 1);
    }
    const bytes = i < q.corruptCount ? Buffer.from(`\x00\xffGARBAGE-${q.seed}-${i}`) : encodeSheet({ sheetId, applicationNo, shift: q.shift }, marks);
    files.push({ sheetId, bytes });
  }
  const blob = Buffer.concat(files.map((f) => f.bytes));
  return {
    blob,
    batchId: `${q.hubId}-shift${q.shift}-seed${q.seed}`,
    manifest: files.map((f) => ({ sheetId: f.sheetId, length: f.bytes.length, sha256: sha(f.bytes) })),
  };
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${SCANNING}${path}`, {
    method,
    headers: body instanceof Buffer ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : body instanceof Buffer ? new Uint8Array(body) : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: r.status, body: (await r.json()) as any };
}

const app = createApp('sim-scan-hub');

app.post('/admin/upload', async (req, res) => {
  const q = UploadReq.parse(req.body ?? {});
  const { blob, batchId, manifest } = buildBatch(q);

  let uploadId = q.resumeUploadId;
  let offset = 0;
  if (uploadId) {
    const st = await call('GET', `/uploads/${uploadId}`);
    offset = st.body.receivedBytes; // the server says where to resume
  } else {
    const created = await call('POST', '/uploads', { hubId: q.hubId, batchId, batchSha256: sha(blob), totalBytes: blob.length, manifest });
    if (created.body.status === 'duplicate_batch') return void res.json({ status: 'duplicate_batch', ...created.body });
    if (created.status !== 201) throw new Error(`declaring the batch failed: ${created.status} ${JSON.stringify(created.body)}`);
    uploadId = created.body.uploadId as string;
  }
  const resumedFrom = offset;

  let chunks = 0;
  let tornRejected: boolean | undefined;
  while (offset < blob.length) {
    const chunk = blob.subarray(offset, Math.min(blob.length, offset + q.chunkBytes));
    if (q.breakAfterBytes !== undefined && !q.resumeUploadId && offset >= q.breakAfterBytes) {
      // The network drops mid-chunk: half the bytes arrive, labelled as the full chunk.
      const torn = chunk.subarray(0, Math.floor(chunk.length / 2));
      const r = await call('PUT', `/uploads/${uploadId}?offset=${offset}`, torn, { 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha(chunk) });
      tornRejected = r.status === 400;
      log.warn({ uploadId, offset }, 'simulated connection drop');
      return void res.json({ status: 'interrupted', uploadId, sentBytes: offset, totalBytes: blob.length, tornChunkRejected: tornRejected });
    }
    const r = await call('PUT', `/uploads/${uploadId}?offset=${offset}`, chunk, { 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha(chunk) });
    if (r.status === 409 && typeof r.body.error === 'string') {
      const m = /(?:resume at|expected offset) (\d+)/.exec(r.body.error);
      if (m) {
        offset = Number(m[1]);
        continue;
      }
    }
    if (r.status >= 300) throw new Error(`chunk at ${offset} failed: ${r.status} ${JSON.stringify(r.body)}`);
    offset += chunk.length;
    chunks++;
  }
  res.json({ status: 'completed', uploadId, totalBytes: blob.length, resumedFrom, chunks, sheets: manifest.length });
});

app.use(errorHandler(log));
const port = envInt('PORT', 4000);
app.listen(port, () => log.info({ port }, 'scan hub simulator listening'));
