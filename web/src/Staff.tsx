import { useState } from 'react';
import { api } from './api.ts';
import { Alerts, Badge, Card, Explain, Intro, Msg, useAction, usePoll } from './ui.tsx';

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
      <Intro title="Examiner">
        <p>You do the parts of scoring that need a person: reading marks a machine could not read, and deciding objections to the answer key.</p>
      </Intro>
      <Msg text={act.msg?.text} error={act.msg?.error} />
      <Card title={`Sheets awaiting human review (${queue.data?.length ?? 0})`} right={<button onClick={queue.refresh}>Refresh</button>}>
        <Explain
          what="Answer sheets where the scanner could not read some bubbles (smudged or double-marked). For each listed question, choose what the sheet image shows, then Resolve; the sheet is scored straight away."
          why="Scoring of every other sheet carries on meanwhile. But a shift's marks cannot be normalised (and results cannot be published) until its review queue is empty, because one missing sheet changes that shift's average."
        />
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
        <Explain
          what="Questions candidates have objected to (each objection paid ₹100), grouped by question."
          why="Upholding a question refunds every objector's fee exactly once, even if you press it twice. The key itself is then revised by the controller (a new key version), which re-scores the shift."
        />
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
      <Intro title="Scanning hub">
        <p>You upload scanned answer sheets from your district, often over a poor network. Uploads resume where they broke off, and nothing is lost or counted twice.</p>
      </Intro>
      <Msg text={act.msg?.text} error={act.msg?.error} />
      <Alerts path="/hub/alerts" />
      <Card title="Upload a batch">
        <Explain
          what="Sends a batch of scanned sheets in small chunks. 'Drop connection after bytes' simulates the network failing halfway; then Resume continues from exactly the byte the server says it has."
          why="A broken upload must resume without losing or repeating sheets, and the same batch uploaded twice (even by two hubs at once) must record each sheet only once. Sheets the machine cannot read go to the examiner; corrupt ones raise an alert for you to rescan."
        />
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
        <Explain what="Each upload: receiving (bytes so far) → received → ingested, and what ingest found: new sheets, duplicates already on file, sheets sent for human review, corrupt sheets." />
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
  const intro = (
    <Intro title="Recruiting department">
      <p>You fill your posts from the published merit list. You also receive signed notices on your own server whenever your selection changes, even if your server was down at the time.</p>
    </Intro>
  );
  if (!data.published) return <div className="stack">{intro}<Card title="Merit list"><p className="muted">No result revision is live yet.</p></Card></div>;
  return (
    <div className="stack">
    {intro}
    <Card title={`Merit list: revision ${data.revision} (${data.total} candidates)`}>
      <Explain
        what="The live result revision in rank order: roll number, shift, marks, and the rank each candidate had in the previous revision. No personal details."
        why="If a result is corrected, ranks change in a new numbered revision with its reason. 'Previous rank' shows who moved."
      />
      <p className="muted small">Revision reason: {data.reason}</p>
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
    </div>
  );
}
