// The public front page: what ParikshaHub is, the exam as nine steps (with how
// far this exam has got, live), and a way in for each kind of user.
import { useEffect, useState } from 'react';
import { api, type Me } from './api.ts';
import { Card, inr, Journey, Msg, type Step } from './ui.tsx';

type Summary = {
  applicants: number | null;
  seated: number | null;
  result: { revision: number; ranked: number; reason: string; publishedAt: string } | null;
  demoCandidates: { rollNo: number; dob: string; rank: number }[];
  staffDemoPasswords: boolean;
};

const ROLES = [
  { user: 'controller', title: 'Controller', what: 'Runs the exam: seats, admit cards, answer keys, publishing results.' },
  { user: 'reviewer', title: 'Examiner', what: 'Reads answer bubbles a scanner could not, and decides objections.' },
  { user: 'hub', title: 'Scanning hub', what: 'Uploads scanned answer sheets, even over a poor connection.' },
  { user: 'department', title: 'Department', what: 'Sees the merit list it fills its posts from.' },
];

export function Login({ onLogin }: { onLogin: (m: Me) => void }) {
  const [s, setS] = useState<Summary | null>(null);
  const [rollNo, setRollNo] = useState('');
  const [dob, setDob] = useState('');
  const [user, setUser] = useState('controller');
  const [pass, setPass] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<Summary>('/public/summary').then(setS).catch(() => setS(null));
  }, []);

  const go = async (fn: () => Promise<Me>) => {
    setErr(null);
    setBusy(true);
    try {
      onLogin(await fn());
    } catch (x: any) {
      setErr(x.message);
    } finally {
      setBusy(false);
    }
  };
  const asCandidate = (no: number, d: string) => go(() => api<Me>('/auth/candidate', { rollNo: no, dob: d }));
  const [form, setForm] = useState({ name: '', dob: '', phone: '', category: 'GEN', d1: '5', d2: '12', d3: '20', groundFloor: false });
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm({ ...form, [k]: e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value });
  const apply = () =>
    go(async () => {
      const r = await api<Me & { traceId: string; applicationNo: number }>('/public/apply', {
        name: form.name,
        dob: form.dob,
        phone: form.phone,
        category: form.category,
        districtPrefs: [Number(form.d1), Number(form.d2), Number(form.d3)],
        needsGroundFloor: form.groundFloor,
      });
      // The candidate page shows this, so the journey can be followed in the controller's Trace box.
      sessionStorage.setItem('ph-apply', JSON.stringify({ traceId: r.traceId, applicationNo: r.applicationNo }));
      return r;
    });
  const districts = Array.from({ length: 30 }, (_, i) => i + 1);

  const published = !!s?.result;
  const seated = (s?.seated ?? 0) > 0;
  const applied = (s?.applicants ?? 0) > 0;
  const st = (done: boolean, now = false): Step['state'] => (done ? 'done' : now ? 'now' : 'todo');
  const steps: Step[] = [
    { name: 'Apply', detail: 'Fill in the form online', state: st(applied) },
    { name: 'Pay the fee', detail: '₹500, never charged twice', state: st(applied) },
    { name: 'Get a seat', detail: 'A centre near your district', state: st(seated, applied) },
    { name: 'Admit card', detail: 'A PDF with a QR code that proves it is real', state: st(published, seated) },
    { name: 'Sit the exam', detail: 'Answers marked on an OMR sheet', state: st(published) },
    { name: 'Sheets scanned', detail: 'No sheet lost or counted twice', state: st(published) },
    { name: 'Answer key', detail: 'Provisional, objections, then final', state: st(published) },
    { name: 'Result', detail: 'Marks evened out across shifts, then ranked', state: st(published) },
    { name: 'Selection', detail: 'Departments hire from the merit list', state: st(published) },
  ];

  return (
    <>
      <header className="landing-top">
        <b>ParikshaHub</b>
        <span className="muted">Saptagiri State Recruitment Board, written examination 2027</span>
      </header>
      <main>
        <section className="hero">
          <h1>One recruitment exam, from application form to job offer.</h1>
          <p className="lede">
            Up to nine lakh people apply, pay a fee, get a seat and an admit card, sit the exam on OMR answer sheets, and receive a ranked
            result that government departments hire from. ParikshaHub runs every step, and makes sure each happens exactly once: no fee
            charged twice, no seat given twice, no answer sheet lost, no mark changed without a reason.
          </p>
          {s && (
            <ul className="facts" aria-label="This exam so far">
              <li>
                <span className="n">{inr(s.applicants)}</span>
                <span className="l">people applied</span>
              </li>
              <li>
                <span className="n">{inr(s.seated)}</span>
                <span className="l">have an exam seat</span>
              </li>
              <li>
                <span className="n">{s.result ? inr(s.result.ranked) : 'Not yet'}</span>
                <span className="l">{s.result ? `ranked in result revision ${s.result.revision}` : 'results published'}</span>
              </li>
            </ul>
          )}
        </section>

        <section className="block">
          <h2>How the exam works</h2>
          <p>Nine steps, in order. A filled bubble means this exam has reached that step.</p>
          <Journey label="The exam, step by step" steps={steps} />
        </section>

        <section className="block" id="apply">
          <h2>Apply as a new candidate</h2>
          <p>
            Fill in the form and pay the ₹500 fee, exactly as an applicant would. You are then logged in to your own page, with a roll
            number. Use a made-up name and phone number.
          </p>
          <Card title="Application form">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                apply();
              }}
            >
              <div className="row">
                <label className="grow">
                  Full name
                  <input value={form.name} onChange={set('name')} minLength={2} maxLength={80} required />
                </label>
                <label>
                  Date of birth
                  <input type="date" value={form.dob} onChange={set('dob')} min="1960-01-01" max="2008-12-31" required />
                </label>
                <label>
                  Phone (10 digits)
                  <input value={form.phone} onChange={set('phone')} inputMode="numeric" pattern="[0-9]{10}" required />
                </label>
                <label>
                  Category
                  <select value={form.category} onChange={set('category')}>
                    {['GEN', 'OBC', 'SC', 'ST', 'EWS'].map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="row">
                {(['d1', 'd2', 'd3'] as const).map((k, i) => (
                  <label key={k}>
                    District choice {i + 1}
                    <select value={form[k]} onChange={set(k)}>
                      {districts.map((d) => (
                        <option key={d} value={d}>
                          District {d}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
                <label className="inline">
                  <input type="checkbox" checked={form.groundFloor} onChange={set('groundFloor')} /> I need a ground-floor seat
                </label>
              </div>
              <button type="submit" disabled={busy}>
                {busy ? 'Submitting and paying…' : 'Submit and pay ₹500'}
              </button>
            </form>
            <p className="muted small">
              {s?.seated
                ? 'Seats for this exam were already allocated before you applied, so your page will stop at "Fee paid" until the controller runs the next allocation. Everything up to there happens for real: the application, the payment through the gateway, and its confirmation.'
                : 'Your seat comes when the controller runs the allocation.'}
            </p>
          </Card>
        </section>

        <section className="block" id="try">
          <h2>Try it</h2>
          <p>Everything here is demo data: the people, marks and payments are generated, not real.</p>
          <Msg text={err} error />
          <div className="try">
            <Card title="As a candidate">
              <p className="muted small" style={{ marginTop: 0 }}>
                See one person's exam: their fee, seat, admit card, marks and rank.
              </p>
              {!!s?.demoCandidates.length && (
                <div className="demo-list">
                  {s.demoCandidates.map((c) => (
                    <button key={c.rollNo} type="button" disabled={busy} onClick={() => asCandidate(c.rollNo, c.dob)}>
                      Roll {c.rollNo}, rank {c.rank}
                    </button>
                  ))}
                </div>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  asCandidate(Number(rollNo), dob);
                }}
              >
                <div className="row">
                  <label className="grow">
                    Roll number
                    <input value={rollNo} onChange={(e) => setRollNo(e.target.value)} inputMode="numeric" required />
                  </label>
                  <label className="grow">
                    Date of birth
                    <input type="date" value={dob} onChange={(e) => setDob(e.target.value)} required />
                  </label>
                </div>
                <button type="submit" disabled={busy}>
                  Log in as candidate
                </button>
              </form>
            </Card>

            <Card title="As exam staff">
              <ul className="roles">
                {ROLES.map((r) => (
                  <li key={r.user}>
                    <b>{r.title}</b>
                    <span className="muted">{r.what}</span>
                  </li>
                ))}
              </ul>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  go(() => api<Me>('/auth/staff', { username: user, password: pass }));
                }}
              >
                <div className="row">
                  <label className="grow">
                    Role
                    <select value={user} onChange={(e) => setUser(e.target.value)}>
                      {ROLES.map((r) => (
                        <option key={r.user} value={r.user}>
                          {r.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="grow">
                    Password
                    <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} required />
                  </label>
                </div>
                <button type="submit" disabled={busy}>
                  Log in as staff
                </button>
              </form>
              <p className="muted small">
                {s?.staffDemoPasswords ? (
                  <>
                    Local demo: the password is the role name plus <span className="mono">-demo</span>, e.g.{' '}
                    <button type="button" className="link" onClick={() => setPass(`${user}-demo`)}>
                      fill it in
                    </button>
                    .
                  </>
                ) : (
                  'Staff passwords are shared with reviewers separately.'
                )}
              </p>
            </Card>
          </div>
        </section>

        <footer className="landing-foot">
          Built as an event-driven system: nine services that each own their data, background workers with retries, Postgres, Redis and
          S3-compatible file storage.{' '}
          <a href="https://github.com/Nurendra07/algohire-parikshahub" target="_blank" rel="noreferrer">
            Source code and design documents
          </a>
          .
        </footer>
      </main>
    </>
  );
}
