import { useState } from 'react';
import { api, fmt } from './api.ts';
import { Badge, Card, Explain, Intro, Msg, useAction, usePoll } from './ui.tsx';

export function Candidate() {
  const { data, error, refresh } = usePoll(() => api('/me'), 10_000);
  const act = useAction();
  const [q, setQ] = useState('');
  const [proposed, setProposed] = useState('A');
  const [reason, setReason] = useState('');

  if (error) return <Msg text={error} error />;
  if (!data) return <p>Loading…</p>;
  const { application: a, payments: p, seat, admitCard: card, marks, result } = data;
  const fee = p?.charges?.find((c: any) => c.purpose === 'exam_fee');

  return (
    <div className="stack">
      <Intro title="Your exam, from application to result">
        <p>Everything about your exam in one place: your fee, your centre, your admit card, your marks and your result. You only ever see your own details.</p>
      </Intro>
      <Card title="Your application" right={<button onClick={refresh}>Refresh</button>}>
        <Explain what="Your application and whether the ₹500 exam fee is paid." why="You are charged the fee once, even if the payment gateway times out or confirms twice; any extra charge is refunded automatically." />
        {a ? (
          <dl>
            <dt>Name</dt>
            <dd>{a.name}</dd>
            <dt>Roll / application no.</dt>
            <dd>{a.applicationNo}</dd>
            <dt>Applied</dt>
            <dd>{fmt(a.appliedAt)}</dd>
            <dt>Exam fee</dt>
            <dd>
              <Badge ok={a.feeStatus !== 'due'}>{a.feeStatus}</Badge>{' '}
              {a.feeStatus === 'due' && (
                <button disabled={act.busy} onClick={() => act.run(() => api('/me/pay', {}).then(refresh), () => 'Payment started; it is confirmed through the gateway status query.')}>
                  Pay ₹500
                </button>
              )}
              {fee && <span className="muted small"> {fee.attempts?.length ?? 0} attempt(s), {fee.refunds?.length ?? 0} refund(s)</span>}
            </dd>
          </dl>
        ) : (
          <p>No application found.</p>
        )}
        <Msg text={act.msg?.text} error={act.msg?.error} />
      </Card>

      <div className="grid2">
        <Card title="Exam centre">
          <Explain what="Where and when you sit the exam." />
          {seat ? (
            <dl>
              <dt>Centre</dt>
              <dd>
                {seat.centreName} (district {seat.district})
              </dd>
              <dt>Shift</dt>
              <dd>{seat.shift}</dd>
              <dt>Seat</dt>
              <dd>
                {seat.seatNo} {seat.groundFloor && <Badge>ground floor</Badge>}
              </dd>
            </dl>
          ) : (
            <p className="muted">Not allocated yet.</p>
          )}
        </Card>
        <Card title="Admit card">
          <Explain what="Your admit card: still being generated (with how many are ahead of yours), or ready to download. The QR check shows anyone whether a card is valid." why="If your card is reissued (new photo, or your centre changed), the old one shows INVALID everywhere." />
          {card?.status === 'ready' ? (
            <>
              <p>
                <Badge ok>ready</Badge> version {card.version}, {card.centre}, shift {card.shift} ({card.shiftTime}), seat {card.seatNo}
              </p>
              <p>
                <a href="/api/gw/me/admit-card.pdf" target="_blank" rel="noreferrer">
                  Download PDF
                </a>{' '}
                ·{' '}
                <a href={`/api/gw/verify/${card.cardId}`} target="_blank" rel="noreferrer">
                  QR check
                </a>
              </p>
            </>
          ) : card?.status === 'queued' ? (
            <p>
              <Badge>being generated</Badge> {card.aheadOfYou ?? 0} card(s) ahead of yours.
            </p>
          ) : (
            <p className="muted">{card?.message ?? 'Not released yet.'}</p>
          )}
        </Card>
      </div>

      <Card title="Result">
        <Explain what="Your rank and marks in the published result revision." why="Results go live at the announced minute for everyone at once. A correction is a new numbered revision with its reason, and you see what changed." />
        {result?.revision ? (
          <>
            <p className="big">
              Rank <b>{result.rank}</b> of {result.of} · normalised <b>{result.normalised.toFixed(2)}</b> · raw {result.raw}
            </p>
            <p className="muted">
              Revision {result.revision}: {result.revisionReason} · published {fmt(result.publishedAt)}
            </p>
            {result.changedSincePrevious && (
              <p>
                Changed since revision {result.changedSincePrevious.revision}: rank {result.changedSincePrevious.rank ?? '—'} → {result.rank}, normalised {result.changedSincePrevious.normalised ?? '—'} → {result.normalised}
              </p>
            )}
          </>
        ) : (
          <p className="muted">{result?.message ?? 'Results have not been published yet.'}</p>
        )}
      </Card>

      <Card title="Your marks and why they changed">
        <Explain what="Every version of your marks, and when the answer key changed, exactly which questions changed your score and by how much." why="Your marks are never changed silently: each one traces to your answer sheet, the key version and the normalisation version." />
        {marks ? (
          <>
            <table>
              <thead>
                <tr>
                  <th>Normalisation</th>
                  <th>Key version</th>
                  <th>Raw</th>
                  <th>Normalised</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {marks.history.map((h: any) => (
                  <tr key={h.normVersion}>
                    <td>v{h.normVersion}</td>
                    <td>v{h.keyVersion}</td>
                    <td>{h.raw}</td>
                    <td>{h.normalised.toFixed(2)}</td>
                    <td className="small">{h.normalisationReason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {marks.changes
              .filter((c: any) => c.answerKey)
              .slice(-3)
              .map((c: any, i: number) => (
                <div key={i} className="change">
                  <b>
                    Key v{c.from.keyVersion} → v{c.to.keyVersion}: raw {c.from.raw} → {c.to.raw}
                  </b>
                  {c.answerKey.questions.length === 0 && <p className="muted small">None of your answers were affected by this revision; only the normalisation changed.</p>}
                  <ul>
                    {c.answerKey.questions.map((q: any) => (
                      <li key={q.q}>
                        Q{q.q}: {q.why} ({q.before.points} → {q.after.points})
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            <p className="muted small">
              Trace: sheet {marks.trace.sheetId}, image {marks.trace.imageKey}, key v{marks.trace.keyVersion}, normalisation v{marks.trace.normVersion}
            </p>
          </>
        ) : (
          <p className="muted">No marks yet.</p>
        )}
      </Card>

      <Card title="Object to an answer (₹100 per question, refunded if upheld)">
        <Explain what="If you believe an answer in the key is wrong, object to it. The ₹100 fee is paid through the same safe payment flow." why="If experts uphold your objection, the fee is refunded exactly once." />
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            act.run(
              () => api('/me/objections', { shift: seat?.shift ?? 1, question: Number(q), proposed: proposed.split('|'), reason }),
              (r) => `Objection ${r.objection.objectionId.slice(0, 8)} ${r.objection.duplicate ? 'already exists' : 'filed'}; payment ${r.payment?.status ?? '—'}.`,
            );
          }}
        >
          <label>
            Question
            <input value={q} onChange={(e) => setQ(e.target.value)} inputMode="numeric" required />
          </label>
          <label>
            Correct answer(s)
            <select value={proposed} onChange={(e) => setProposed(e.target.value)}>
              {['A', 'B', 'C', 'D', 'A|C', 'B|D'].map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          </label>
          <label className="grow">
            Reason
            <input value={reason} onChange={(e) => setReason(e.target.value)} required />
          </label>
          <button disabled={act.busy}>File and pay</button>
        </form>
      </Card>
    </div>
  );
}
