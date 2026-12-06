// Controller of examinations: runs the exam and watches its guarantees.
// Laid out in the exam's own order: A) is everything safe right now,
// B) the exam step by step (seats -> admit cards -> answer keys -> results),
// C) tools (platform clock, tracing). Every panel says what it shows and why.
import { useState } from 'react';
import { api, fmt } from './api.ts';
import { Alerts, Badge, Card, Explain, Intro, Msg, Section, useAction, usePoll } from './ui.tsx';

/** The brief's invariants, in plain words, keyed by the service that checks them. */
const GUARANTEES: Record<string, { text: string; inv: string }> = {
  payments: { text: 'No applicant is charged the fee twice; an upheld objection is refunded exactly once', inv: 'Invariant 1' },
  allocation: { text: 'No centre or shift is overfilled; every candidate holds exactly one seat; a re-run gives the same result', inv: 'Invariants 2, 3' },
  'admit cards': { text: 'Every candidate has at most one valid admit card; no card is missing from a completed release', inv: 'Invariant 8' },
  scanning: { text: 'No answer sheet is lost or recorded twice, however often it is uploaded', inv: 'Invariant 4' },
  scoring: { text: 'No sheet is scored twice against one key; every mark traces to its sheet, key and normalisation', inv: 'Invariants 4, 5' },
  results: { text: 'Results are published only from final keys, as numbered revisions with a reason', inv: 'Invariants 6, 7' },
  notifications: { text: 'Every candidate is reached on at least one channel, never twice on the same channel', inv: 'Invariant 9' },
};
const guarantee = (name: string) => GUARANTEES[Object.keys(GUARANTEES).find((k) => name.startsWith(k)) ?? ''] ?? { text: name, inv: '' };

const short = (id?: string | null) => (id ? id.slice(0, 8) : '—');

export function Controller() {
  const { data: o, error, refresh } = usePoll(() => api('/ctl/overview'), 5_000);
  const checks = usePoll(() => api<any[]>('/ctl/invariants'), 15_000);
  const act = useAction();
  const [cardLimit, setCardLimit] = useState('2000');
  const [crashAfter, setCrashAfter] = useState('300');
  const [centreId, setCentreId] = useState('');
  // Prefilled with the roll number applied for in this browser tab (landing page form), if any.
  const [rollNo, setRollNo] = useState(() => {
    try {
      return String(JSON.parse(sessionStorage.getItem('ph-apply') ?? 'null')?.applicationNo ?? '');
    } catch {
      return '';
    }
  });
  const [minutes, setMinutes] = useState('5');
  const [reason, setReason] = useState('Final result');
  const [jumpTo, setJumpTo] = useState('');
  const [traceId, setTraceId] = useState('');
  const [trace, setTrace] = useState<any[] | null>(null);

  const doIt = (fn: () => Promise<unknown>, ok: (r: any) => string) => act.run(() => fn().then((r) => (refresh(), r)), ok);
  if (error) return <Msg text={error} error />;
  if (!o) return <p>Loading the exam's state…</p>;

  const inv = checks.data;
  const allPass = inv ? inv.every((i: any) => i.ok) : null;
  const current = o.allocationRuns.find((r: any) => r.isCurrent);
  const finalKeys = [1, 2, 3].filter((s) => o.keys[s]?.status === 'final').length;
  const livePub = o.publications.find((p: any) => p.status === 'ready' && new Date(p.publishAt).getTime() <= new Date(o.clock?.now).getTime());

  return (
    <div className="stack">
      <Intro title="Controller of examinations">
        <p>You run the exam. This page follows the exam in the order it happens: seats, admit cards, answer keys, results. At the top it shows whether the system's guarantees hold right now.</p>
        <p className="muted small">Each panel says what it shows and why. Buttons marked "resilience demo" deliberately cause a failure, so you can watch the system recover.</p>
      </Intro>
      <Msg text={act.msg?.text} error={act.msg?.error} />

      {/* ---------------- A. Health ---------------- */}
      <Section label="Now" title="Is everything safe?" intro="Checked live against every service, every 15 seconds." />
      <div className="grid2">
        <Card title={allPass === null ? 'Checking the guarantees…' : allPass ? 'All guarantees hold' : 'A guarantee is broken'} right={<button onClick={checks.refresh}>Recheck</button>}>
          <Explain
            what="Each line is one of the brief's invariants, checked by the service that owns that data, through its own API."
            why="These are the promises that must hold at every moment, under retries, crashes and duplicates. Green means it holds right now; red names what broke."
          />
          {!inv && <p className="muted small">Each service is reading its own data to check; this takes a few seconds.</p>}
          {(inv ?? []).map((i: any) => {
            const g = guarantee(i.name);
            return (
              <div className="inv-row" key={i.name}>
                <Badge ok={i.ok}>{i.ok ? 'HOLDS' : 'BROKEN'}</Badge>
                <span>{g.text}</span>
                <span className="muted small">
                  {g.inv}, {i.ms} ms
                </span>
              </div>
            );
          })}
        </Card>
        <Alerts path="/ctl/alerts" />
      </div>
      <p className="muted small">
        Alerts appear when something needs a person: a sheet that cannot be read (the hub must rescan it), or messages that kept failing and were set aside in a dead-letter queue so the rest could keep flowing.
      </p>

      {/* ---------------- B. The exam, step by step ---------------- */}
      <Section label="Step 1" title="Seat allocation" />
      <Card title="Who sits where">
        <Explain
          what="Each allocation run places every confirmed applicant in a seat: accessibility needs first (ground floor, scribe beside them), then by district preference and application time. The published run is marked current."
          why="A centre must never get more candidates than seats, and running it again on the same data must give exactly the same result. The hash proves that: two runs with the same hash are identical, seat for seat."
        />
        <p className="summary">
          {current ? (
            <>
              Published allocation: <b>{current.allocated?.toLocaleString()}</b> candidates seated (run {short(current.id)}
              {current.resultHash ? `, hash ${current.resultHash.slice(0, 12)}` : ''}).
              {current.amendsRunId && ' It is an amendment: a centre was cancelled and only its candidates moved.'}
            </>
          ) : (
            'No allocation published yet (the demo data creates one on start-up).'
          )}
        </p>
        <div className="row">
          <button disabled={act.busy} onClick={() => doIt(() => api('/ctl/allocation-runs', { publish: false }), (r) => `Re-run ${short(r.runId)} queued. When it completes, compare its hash with the published run's.`)}>
            Re-run to prove it is deterministic
          </button>
          <button
            className="ghost"
            disabled={act.busy}
            onClick={() => {
              if (!window.confirm('Publish a new allocation? Everyone who applied and paid since the last one gets a seat. Candidates already seated keep their seats unless the rules move them; if a seat changes, that admit card is reissued on the next release.')) return;
              void doIt(() => api('/ctl/allocation-runs', { publish: true }), (r) => `New allocation ${short(r.runId)} queued; it is published when it completes. Then release cards for anyone new (below).`);
            }}
          >
            Publish a new allocation (seats new applicants)
          </button>
          <label>
            Centre id
            <input value={centreId} onChange={(e) => setCentreId(e.target.value)} inputMode="numeric" placeholder="e.g. 12" />
          </label>
          <button className="danger" disabled={!centreId || act.busy} onClick={() => doIt(() => api(`/ctl/centres/${centreId}/cancel`, {}), (r) => `Centre ${centreId} cancelled: amendment run ${short(r.runId)}. Only its candidates move; their cards are reissued and they are notified once.`)}>
            Cancel this centre
          </button>
        </div>
        <table>
          <thead>
            <tr>
              <th>Run</th>
              <th>State</th>
              <th>Seated</th>
              <th>Result hash</th>
            </tr>
          </thead>
          <tbody>
            {o.allocationRuns.map((r: any) => (
              <tr key={r.id}>
                <td className="mono">{short(r.id)}</td>
                <td>
                  {r.isCurrent ? <Badge ok>published (current)</Badge> : r.amendsRunId ? <Badge>earlier amendment</Badge> : r.status === 'completed' ? <Badge>completed, not published</Badge> : <Badge>{r.status}</Badge>}
                  {r.amendsRunId && <span className="muted small"> centre {r.cancelledCentreId} cancelled</span>}
                </td>
                <td>{r.allocated?.toLocaleString() ?? '—'}</td>
                <td className="mono small">{r.resultHash ? r.resultHash.slice(0, 12) : 'n/a (amendment)'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Section label="Step 2" title="Admit cards" />
      <Card title="Releasing admit cards">
        <Explain
          what="A release generates one PDF admit card (with a QR check) per candidate, in the background, in chunks of 250. Each row is one release: planning → generating → completed."
          why="Lakhs of cards are generated by workers that can crash. A completed release must have no gaps and no duplicates, and a replaced card must show INVALID everywhere."
        />
        <div className="row">
          <label>
            Cards to release
            <input value={cardLimit} onChange={(e) => setCardLimit(e.target.value)} inputMode="numeric" />
          </label>
          <button disabled={act.busy} onClick={() => doIt(() => api('/ctl/card-runs', { limit: Number(cardLimit) }), (r) => `Release ${short(r.cardRunId)} started.`)}>
            Release
          </button>
          <button
            disabled={act.busy || !current}
            onClick={() => {
              const n = current?.allocated ?? 0;
              const minutes = Math.max(1, Math.round(n / 217 / 60));
              if (!window.confirm(`Release admit cards for ALL ${n.toLocaleString()} seated candidates?

Candidates who already have a valid card are skipped. Generation runs in the background: about ${minutes} min with 3 workers (about 217 cards/s), longer with fewer.`)) return;
              void doIt(() => api('/ctl/card-runs', { all: true }), (r) => `Full release ${short(r.cardRunId)} started for every seated candidate. Watch it below; candidates see "being generated", then "ready".`);
            }}
          >
            Release all seated candidates
          </button>
        </div>
        <div className="row">
          <label>
            Roll number
            <input value={rollNo} onChange={(e) => setRollNo(e.target.value)} inputMode="numeric" placeholder="e.g. 900002" />
          </label>
          <button className="ghost" disabled={!rollNo || act.busy} onClick={() => doIt(() => api('/ctl/card-runs', { rollNo: Number(rollNo) }), (r) => `Release ${short(r.cardRunId)} started for roll ${rollNo}. Their card is ready in a few seconds: log in as them, or open the QR check.`)}>
            Release this candidate's card
          </button>
        </div>
        <p className="muted small">"Release" with a number is a demo-sized release. "Release all" is the real one: every candidate in the published allocation. "Release this candidate's card" makes one card, e.g. for someone who just applied (publish a new allocation first, so they have a seat).</p>
        <div className="row">
          <label>
            Resilience demo: kill a worker after N cards
            <input value={crashAfter} onChange={(e) => setCrashAfter(e.target.value)} inputMode="numeric" />
          </label>
          <button className="danger" disabled={act.busy} onClick={() => doIt(() => api('/ctl/faults/admitcards', { crashAfter: Number(crashAfter) }), () => `Armed: the next worker to make ${crashAfter} more cards will exit mid-chunk. Release cards and watch it still complete.`)}>
            Arm the crash
          </button>
        </div>
        <table>
          <thead>
            <tr>
              <th>Release</th>
              <th>State</th>
              <th>Cards</th>
              <th>Time taken</th>
            </tr>
          </thead>
          <tbody>
            {o.cardRuns.map((r: any) => (
              <tr key={r.id}>
                <td className="mono">{short(r.id)}</td>
                <td>
                  <Badge ok={r.status === 'completed'}>{r.status}</Badge>
                  {r.limitN === 1 && <span className="muted small"> single-card reissue</span>}
                </td>
                <td>{r.total ?? '—'}</td>
                <td>{r.durationMs ? `${(r.durationMs / 1000).toFixed(1)} s` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small">"Single-card reissue" rows are urgent regenerations (a new photo, or a cancelled centre). They jump ahead of bulk releases.</p>
      </Card>

      <Section label="Step 3" title="Answer keys" />
      <Card title="Answer key per shift">
        <Explain
          what="Each shift has its own paper and its own versioned answer key: provisional first (candidates may object), then final."
          why="Results can only be published once every shift's key is final and every sheet is scored against it. Finalising re-scores the shift and recomputes normalisation."
        />
        <p className="summary">
          {finalKeys === 3 ? 'All three shifts have a final key.' : `${finalKeys} of 3 shifts have a final key.`} Latest normalisation: {o.normalisation ? `v${o.normalisation.version}: ${o.normalisation.reason} (${(o.normalisation.stats?.overall?.n ?? 0).toLocaleString()} candidates)` : 'none yet'}.
        </p>
        <p>
          {[1, 2, 3].map((s) => {
            const k = o.keys[s];
            return (
              <span key={s} className="keychip">
                Shift {s}: {k ? `version ${k.version}` : 'no key'} {k && <Badge ok={k.status === 'final'}>{k.status}</Badge>}{' '}
                {k && k.status !== 'final' && (
                  <button className="small" disabled={act.busy} onClick={() => doIt(() => api(`/ctl/keys/${s}/finalise`, {}), (r) => `Shift ${s}: key v${r.version} is final; re-scoring started.`)}>
                    Make final
                  </button>
                )}
              </span>
            );
          })}
        </p>
      </Card>

      <Card title="Normalisation (marks across shifts)">
        <Explain
          what="Normalisation puts the three shifts on one scale: (raw − shift mean) / shift SD × overall SD + overall mean. Each run is a new numbered version; the merit list is built from one version."
          why="It runs by itself after a key changes. Sheets that arrive or are reviewed later are scored at once, but they only reach a result after a new normalisation, so publishing is refused until then."
        />
        <p className="summary">
          {o.readiness ? (
            o.readiness.ready ? (
              <>
                v{o.readiness.version} is <Badge ok>ready to publish</Badge>
              </>
            ) : (
              <>
                v{o.readiness.version} is <Badge ok={false}>not ready</Badge> {o.readiness.reasons.join('; ')}.
              </>
            )
          ) : (
            'No normalisation yet.'
          )}
        </p>
        <button disabled={act.busy} onClick={() => doIt(() => api('/ctl/normalise', { reason: 'recomputed by the controller' }), () => 'Normalisation queued. A new version appears here in a few seconds.')}>
          Recompute normalisation
        </button>
      </Card>

      <Section label="Step 4" title="Results" />
      <Card title="Publishing results">
        <Explain
          what="Each publication is a numbered revision with a reason, scheduled for an announced minute. Before that minute nobody can see it; at that minute everyone sees it at once."
          why="A published result never changes silently: a correction is a new revision with its reason, and candidates and departments see what changed. Publishing is refused unless every key is final and every sheet is scored."
        />
        <p className="summary">{livePub ? <>Live now: revision <b>{livePub.revision}</b>, "{livePub.reason}", {livePub.entries?.toLocaleString()} candidates.</> : 'No revision is live yet.'}</p>
        <div className="row">
          <label>
            Goes live in (minutes)
            <input value={minutes} onChange={(e) => setMinutes(e.target.value)} inputMode="numeric" />
          </label>
          <label className="grow">
            Reason (shown to candidates)
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <button disabled={act.busy} onClick={() => doIt(() => api('/ctl/publications', { publishInMinutes: Number(minutes), reason }), (r) => `Revision ${r.revision} scheduled for ${fmt(r.publishAt)}. Use the platform clock below to jump to that minute.`)}>
            Publish
          </button>
        </div>
        <table>
          <thead>
            <tr>
              <th>Revision</th>
              <th>State</th>
              <th>Goes live</th>
              <th>Candidates</th>
              <th>Changed vs previous</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {o.publications.map((p: any) => {
              const isLive = livePub?.revision === p.revision;
              const future = new Date(p.publishAt).getTime() > new Date(o.clock?.now).getTime();
              return (
                <tr key={p.revision}>
                  <td>{p.revision}</td>
                  <td>{isLive ? <Badge ok>live</Badge> : p.status !== 'ready' ? <Badge>{p.status}</Badge> : future ? <Badge>scheduled</Badge> : <Badge>superseded</Badge>}</td>
                  <td>{fmt(p.publishAt)}</td>
                  <td>{p.entries?.toLocaleString() ?? '—'}</td>
                  <td>{p.changedFromPrevious ?? '—'}</td>
                  <td className="small">{p.reason}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>

      {/* ---------------- C. Tools ---------------- */}
      <Section label="Tools" title="Platform clock and tracing" />
      <div className="grid2">
        <Card title="Platform clock">
          <Explain
            what="The time every service believes it is."
            why="The publication minute and deadlines are tested by moving this clock instead of waiting. Jump to a result's minute, check it goes live for everyone at once, then go back to real time."
          />
          <p>
            Now: <b>{fmt(o.clock?.now)}</b> {o.clock?.offsetMs ? <Badge ok={false}>moved {Math.round(o.clock.offsetMs / 60000)} min from real time</Badge> : <Badge ok>real time</Badge>}
          </p>
          <div className="row">
            <input type="datetime-local" value={jumpTo} onChange={(e) => setJumpTo(e.target.value)} />
            <button disabled={!jumpTo || act.busy} onClick={() => doIt(() => api('/ctl/clock', { now: new Date(jumpTo).toISOString() }), () => 'Platform clock moved.')}>
              Jump to
            </button>
            <button disabled={act.busy} onClick={() => doIt(() => api('/ctl/clock', { now: null }), () => 'Back to real time.')}>
              Back to real time
            </button>
          </div>
        </Card>
        <Card title="Trace one request across services">
          <Explain
            what="Every step a request causes, in every service and worker: the HTTP call, each event published and handled, each background job."
            why="One id follows a candidate (application → payment → seat) or a bulk job (release → plan → chunks) across the whole system, so a problem can be followed end to end."
          />
          <div className="row">
            <label className="grow">
              Trace id (send x-trace-id with a request, or copy one from the logs)
              <input value={traceId} onChange={(e) => setTraceId(e.target.value)} />
            </label>
            <button disabled={!traceId} onClick={() => act.run(async () => setTrace(await api(`/ctl/trace/${encodeURIComponent(traceId.trim())}`)), () => 'Trace loaded.')}>
              Show
            </button>
          </div>
          {trace && (
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Where</th>
                  <th>What happened</th>
                </tr>
              </thead>
              <tbody>
                {trace.slice(0, 300).map((s, i) => (
                  <tr key={i}>
                    <td className="small">{new Date(s.at).toLocaleTimeString()}</td>
                    <td>{s.service}</td>
                    <td className="small">
                      <Badge>{s.kind}</Badge> <span className="mono">{s.name}</span>
                    </td>
                  </tr>
                ))}
                {trace.length === 0 && (
                  <tr>
                    <td colSpan={3} className="muted">
                      No steps recorded for this id (traces are kept for a day).
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  );
}
