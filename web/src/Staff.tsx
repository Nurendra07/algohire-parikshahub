import { useState } from 'react';
import { api } from './api.ts';
import { Badge, Card, Msg, useAction, usePoll } from './ui.tsx';

/** Examiner: resolve unreadable sheets; decide objections. */
export function Reviewer() {
  const queue = usePoll(() => api<any[]>('/rev/queue'), 10_000);
  const obj = usePoll(() => api<any[]>('/rev/objections'), 10_000);
  const act = useAction();
  const [picks, setPicks] = useState<Record<string, Record<number, string>>>({});

  const resolve = (s: any) => {
    const chosen = picks[s.sheetId] ?? {};
    const marks = [...s.marks].map((m: string, i: number) => (m === '?' ? chosen[i + 1] ?? '-' : m)).join('');
    act.run(() => api(`/rev/queue/${encodeURIComponent(s.sheetId)}`, { marks }).then(() => queue.refresh()), () => `${s.sheetId} resolved and scored.`);
  };
  const filed = (obj.data ?? []).filter((r: any) => r.status === 'filed');

  return (
    <div className="stack">
      <Msg text={act.msg?.text} error={act.msg?.error} />
      <Card title={`Sheets awaiting human review (${queue.data?.length ?? 0})`} right={<button onClick={queue.refresh}>Refresh</button>}>
        <p className="muted small">A shift's normalisation waits until its review queue is empty; other scoring never waits.</p>
        <table>
          <thead>
            <tr>
              <th>Sheet</th>
              <th>Shift</th>
              <th>Unreadable questions: what does the image show?</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(queue.data ?? []).slice(0, 50).map((s: any) => (
              <tr key={s.sheetId}>
                <td className="mono">{s.sheetId}</td>
                <td>{s.shift}</td>
                <td>
                  {s.unreadable.map((q: number) => (
                    <label key={q} className="inline">
                      Q{q}{' '}
                      <select value={picks[s.sheetId]?.[q] ?? '-'} onChange={(e) => setPicks({ ...picks, [s.sheetId]: { ...picks[s.sheetId], [q]: e.target.value } })}>
                        {['-', 'A', 'B', 'C', 'D'].map((o) => (
                          <option key={o}>{o}</option>
                        ))}
                      </select>
                    </label>
                  ))}
                </td>
                <td>
                  <button disabled={act.busy} onClick={() => resolve(s)}>
                    Resolve
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card title="Objections (paid, awaiting a decision)" right={<button onClick={obj.refresh}>Refresh</button>}>
        <table>
          <thead>
            <tr>
              <th>Shift</th>
              <th>Question</th>
              <th>Objections</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {filed.map((r: any) => (
              <tr key={`${r.shift}-${r.question}`}>
                <td>{r.shift}</td>
                <td>Q{r.question}</td>
                <td>{r.n}</td>
                <td>
                  <button disabled={act.busy} onClick={() => act.run(() => api('/rev/objections/decide', { shift: r.shift, question: r.question, upheld: true }).then(() => obj.refresh()), (x) => `Upheld ${x.decided}: each fee refunded once.`)}>
                    Uphold
                  </button>{' '}
                  <button className="danger" disabled={act.busy} onClick={() => act.run(() => api('/rev/objections/decide', { shift: r.shift, question: r.question, upheld: false }).then(() => obj.refresh()), (x) => `Rejected ${x.decided}.`)}>
                    Reject
                  </button>
                </td>
              </tr>
            ))}
            {filed.length === 0 && (
              <tr>
                <td colSpan={4} className="muted">
                  Nothing awaiting a decision.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

/** Scanning hub operator: upload batches over a "poor network" (break and resume). */
export function Hub() {
  const uploads = usePoll(() => api<any[]>('/hub/uploads'), 3_000);
  const act = useAction();
  const [f, setF] = useState({ sheets: '500', shift: '1', start: String(100_000 + Math.floor(Math.random() * 700_000)), seed: String(Math.floor(Math.random() * 1e6)), breakAfter: '', unreadable: '0.02' });
  const [last, setLast] = useState<any>(null);
  const body = () => ({ sheets: Number(f.sheets), shift: Number(f.shift), startApplicationNo: Number(f.start), seed: Number(f.seed), unreadableRate: Number(f.unreadable), ...(f.breakAfter ? { breakAfterBytes: Number(f.breakAfter) } : {}) });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  return (
    <div className="stack">
      <Msg text={act.msg?.text} error={act.msg?.error} />
      <Card title="Upload a batch">
        <div className="row">
          <label>Sheets<input value={f.sheets} onChange={set('sheets')} /></label>
          <label>Shift<input value={f.shift} onChange={set('shift')} /></label>
          <label>First roll no.<input value={f.start} onChange={set('start')} /></label>
          <label>Seed<input value={f.seed} onChange={set('seed')} /></label>
          <label>Unreadable share<input value={f.unreadable} onChange={set('unreadable')} /></label>
          <label>Drop connection after bytes<input value={f.breakAfter} onChange={set('breakAfter')} placeholder="(none)" /></label>
        </div>
        <div className="row">
          <button disabled={act.busy} onClick={() => act.run(async () => setLast(await api('/hub/upload', body())), () => 'Upload call returned.')}>
            Upload
          </button>
          {last?.status === 'interrupted' && (
            <button disabled={act.busy} onClick={() => act.run(async () => setLast(await api('/hub/upload', { ...body(), breakAfterBytes: undefined, resumeUploadId: last.uploadId })), () => 'Resumed from the server offset.')}>
              Resume upload {last.uploadId.slice(0, 8)}
            </button>
          )}
        </div>
        {last && <pre className="small">{JSON.stringify(last, null, 2)}</pre>}
      </Card>
      <Card title="Recent uploads" right={<button onClick={uploads.refresh}>Refresh</button>}>
        <table>
          <thead>
            <tr>
              <th>Upload</th>
              <th>Hub</th>
              <th>Status</th>
              <th>Bytes</th>
              <th>Ingest result</th>
            </tr>
          </thead>
          <tbody>
            {(uploads.data ?? []).map((u: any) => (
              <tr key={u.id}>
                <td className="mono">{u.id.slice(0, 8)}</td>
                <td>{u.hubId}</td>
                <td>
                  <Badge ok={u.status === 'ingested'}>{u.status}</Badge>
                </td>
                <td>
                  {u.receivedBytes}/{u.totalBytes}
                </td>
                <td className="small">{u.ingestResult ? `new ${u.ingestResult.new}, duplicates ${u.ingestResult.duplicates}, review ${u.ingestResult.needsReview}, corrupt ${u.ingestResult.corrupt}` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

/** Recruiting department: the published merit list (no personal details). */
export function Department() {
  const [page, setPage] = useState(0);
  const { data, error } = usePoll(() => api(`/dept/merit?limit=50&offset=${page * 50}`), 0);
  if (error) return <Msg text={error} error />;
  if (!data) return <p>Loading…</p>;
  if (!data.published) return <Card title="Merit list"><p className="muted">No result revision is live yet.</p></Card>;
  return (
    <Card title={`Merit list: revision ${data.revision} (${data.total} candidates)`}>
      <p className="muted small">{data.reason}</p>
      <table>
        <thead>
          <tr>
            <th>Rank</th>
            <th>Roll no.</th>
            <th>Shift</th>
            <th>Normalised</th>
            <th>Raw</th>
            <th>Previous rank</th>
          </tr>
        </thead>
        <tbody>
          {data.rows.map((r: any) => (
            <tr key={r.rank}>
              <td>{r.rank}</td>
              <td>{r.applicationNo}</td>
              <td>{r.shift}</td>
              <td>{r.normalised.toFixed(2)}</td>
              <td>{r.raw}</td>
              <td>{r.previousRank ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        <button disabled={page === 0} onClick={() => setPage(page - 1)}>
          Previous
        </button>
        <button disabled={data.rows.length < 50} onClick={() => setPage(page + 1)}>
          Next
        </button>
      </div>
    </Card>
  );
}
