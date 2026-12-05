import { useState } from 'react';
import { api, fmt } from './api.ts';
import { Badge, Card, Msg, useAction, usePoll } from './ui.tsx';

export function Controller() {
  const { data: o, error, refresh } = usePoll(() => api('/ctl/overview'), 5_000);
  const act = useAction();
  const [cardLimit, setCardLimit] = useState('2000');
  const [crashAfter, setCrashAfter] = useState('300');
  const [centreId, setCentreId] = useState('');
  const [minutes, setMinutes] = useState('5');
  const [reason, setReason] = useState('Final result');
  const [jumpTo, setJumpTo] = useState('');

  const doIt = (fn: () => Promise<unknown>, ok: (r: any) => string) => act.run(() => fn().then((r) => (refresh(), r)), ok);
  if (error) return <Msg text={error} error />;
  if (!o) return <p>Loading…</p>;

  return (
    <div className="stack">
      <Msg text={act.msg?.text} error={act.msg?.error} />
      <div className="grid2">
        <Card title="Invariants (live)" right={<button onClick={refresh}>Refresh</button>}>
          <ul className="plain">
            {o.invariants.map((i: any) => (
              <li key={i.name}>
                <Badge ok={i.ok}>{i.ok ? 'PASS' : 'FAIL'}</Badge> {i.name} <span className="muted small">{i.ms} ms</span>
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Platform clock">
          <p>
            Now: <b>{fmt(o.clock?.now)}</b>{' '}
            {o.clock?.offsetMs ? <Badge ok={false}>moved {Math.round(o.clock.offsetMs / 60000)} min</Badge> : <Badge ok>real time</Badge>}
          </p>
          <div className="row">
            <input type="datetime-local" value={jumpTo} onChange={(e) => setJumpTo(e.target.value)} />
            <button disabled={!jumpTo || act.busy} onClick={() => doIt(() => api('/ctl/clock', { now: new Date(jumpTo).toISOString() }), () => 'Platform clock moved.')}>
              Jump to
            </button>
            <button disabled={act.busy} onClick={() => doIt(() => api('/ctl/clock', { now: null }), () => 'Back to real time.')}>
              Real time
            </button>
          </div>
        </Card>
      </div>

      <Card title="Answer keys and results">
        <p>
          {[1, 2, 3].map((s) => {
            const k = o.keys[s];
            return (
              <span key={s} className="keychip">
                Shift {s}: {k ? `v${k.version} ` : 'none '}
                {k && <Badge ok={k.status === 'final'}>{k.status}</Badge>}{' '}
                {k && k.status !== 'final' && (
                  <button className="small" disabled={act.busy} onClick={() => doIt(() => api(`/ctl/keys/${s}/finalise`, {}), (r) => `Shift ${s}: key v${r.version} final; re-score run ${r.runId.slice(0, 8)} started.`)}>
                    Finalise
                  </button>
                )}
              </span>
            );
          })}
        </p>
        <p className="muted small">Latest normalisation: {o.normalisation ? `v${o.normalisation.version} (${o.normalisation.reason})` : 'none'}</p>
        <div className="row">
          <label>
            Publish in (minutes)
            <input value={minutes} onChange={(e) => setMinutes(e.target.value)} inputMode="numeric" />
          </label>
          <label className="grow">
            Reason
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <button disabled={act.busy} onClick={() => doIt(() => api('/ctl/publications', { publishInMinutes: Number(minutes), reason }), (r) => `Revision ${r.revision} scheduled for ${fmt(r.publishAt)}.`)}>
            Publish results
          </button>
        </div>
        <table>
          <thead>
            <tr>
              <th>Revision</th>
              <th>Status</th>
              <th>Goes live</th>
              <th>Entries</th>
              <th>Changed</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {o.publications.map((p: any) => (
              <tr key={p.revision}>
                <td>{p.revision}</td>
                <td>
                  <Badge ok={p.status === 'ready'}>{p.status}</Badge>
                </td>
                <td>{fmt(p.publishAt)}</td>
                <td>{p.entries ?? '—'}</td>
                <td>{p.changedFromPrevious ?? '—'}</td>
                <td className="small">{p.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <div className="grid2">
        <Card title="Admit cards">
          <div className="row">
            <label>
              Cards to release
              <input value={cardLimit} onChange={(e) => setCardLimit(e.target.value)} inputMode="numeric" />
            </label>
            <button disabled={act.busy} onClick={() => doIt(() => api('/ctl/card-runs', { limit: Number(cardLimit) }), (r) => `Card run ${r.cardRunId.slice(0, 8)} started.`)}>
              Release
            </button>
          </div>
          <div className="row">
            <label>
              Kill a worker after N cards
              <input value={crashAfter} onChange={(e) => setCrashAfter(e.target.value)} inputMode="numeric" />
            </label>
            <button className="danger" disabled={act.busy} onClick={() => doIt(() => api('/ctl/faults/admitcards', { crashAfter: Number(crashAfter) }), () => `Armed: the worker exits after ${crashAfter} more cards.`)}>
              Arm crash
            </button>
          </div>
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th>Total</th>
                <th>Duration</th>
              </tr>
            </thead>
            <tbody>
              {o.cardRuns.map((r: any) => (
                <tr key={r.id}>
                  <td className="mono">{r.id.slice(0, 8)}</td>
                  <td>
                    <Badge ok={r.status === 'completed'}>{r.status}</Badge>
                  </td>
                  <td>{r.total ?? '—'}</td>
                  <td>{r.durationMs ? `${(r.durationMs / 1000).toFixed(1)} s` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <Card title="Seat allocation">
          <div className="row">
            <button disabled={act.busy} onClick={() => doIt(() => api('/ctl/allocation-runs', { publish: false }), (r) => `Run ${r.runId.slice(0, 8)} queued (not published): compare its hash.`)}>
              Re-run (check determinism)
            </button>
          </div>
          <div className="row">
            <label>
              Cancel centre id
              <input value={centreId} onChange={(e) => setCentreId(e.target.value)} inputMode="numeric" />
            </label>
            <button className="danger" disabled={!centreId || act.busy} onClick={() => doIt(() => api(`/ctl/centres/${centreId}/cancel`, {}), (r) => `Amendment run ${r.runId.slice(0, 8)}: only centre ${centreId}'s candidates move.`)}>
              Cancel centre
            </button>
          </div>
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th>Seated</th>
                <th>Result hash</th>
              </tr>
            </thead>
            <tbody>
              {o.allocationRuns.map((r: any) => (
                <tr key={r.id}>
                  <td className="mono">
                    {r.id.slice(0, 8)} {r.isCurrent && <Badge ok>current</Badge>} {r.amendsRunId && <Badge>amendment</Badge>}
                  </td>
                  <td>{r.status}</td>
                  <td>{r.allocated ?? '—'}</td>
                  <td className="mono small">{r.resultHash ? r.resultHash.slice(0, 12) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>
    </div>
  );
}
