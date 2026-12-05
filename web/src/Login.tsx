import { useState } from 'react';
import { api, type Me } from './api.ts';
import { Card, Msg } from './ui.tsx';

const DEMO = [
  { user: 'controller', pass: 'controller-demo', what: 'Board / controller of examinations' },
  { user: 'reviewer', pass: 'reviewer-demo', what: 'Examiner: review queue, objections' },
  { user: 'hub', pass: 'hub-demo', what: 'Scanning hub operator' },
  { user: 'department', pass: 'department-demo', what: 'Recruiting department' },
];

export function Login({ onLogin }: { onLogin: (m: Me) => void }) {
  const [rollNo, setRollNo] = useState('');
  const [dob, setDob] = useState('');
  const [user, setUser] = useState('controller');
  const [pass, setPass] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const candidate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      onLogin(await api<Me>('/auth/candidate', { rollNo: Number(rollNo), dob }));
    } catch (x: any) {
      setErr(x.message);
    }
  };
  const staff = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      onLogin(await api<Me>('/auth/staff', { username: user, password: pass }));
    } catch (x: any) {
      setErr(x.message);
    }
  };

  return (
    <main className="login">
      <h1>ParikshaHub</h1>
      <p className="muted">Saptagiri State Recruitment Board: written examination 2027</p>
      <Msg text={err} error />
      <div className="grid2">
        <Card title="Candidate">
          <form onSubmit={candidate}>
            <label>
              Roll / application number
              <input value={rollNo} onChange={(e) => setRollNo(e.target.value)} inputMode="numeric" required />
            </label>
            <label>
              Date of birth
              <input type="date" value={dob} onChange={(e) => setDob(e.target.value)} required />
            </label>
            <button type="submit">Log in</button>
          </form>
          <p className="muted small">Demo candidates: see the README for a roll number and date of birth (e.g. from the demo data).</p>
        </Card>
        <Card title="Staff">
          <form onSubmit={staff}>
            <label>
              Username
              <input value={user} onChange={(e) => setUser(e.target.value)} required />
            </label>
            <label>
              Password
              <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} required />
            </label>
            <button type="submit">Log in</button>
          </form>
          <details>
            <summary className="small">Demo accounts (demo data only)</summary>
            <table>
              <tbody>
                {DEMO.map((d) => (
                  <tr key={d.user}>
                    <td>
                      <button className="link" type="button" onClick={() => (setUser(d.user), setPass(d.pass))}>
                        {d.user}
                      </button>
                    </td>
                    <td className="mono">{d.pass}</td>
                    <td className="muted small">{d.what}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </Card>
      </div>
    </main>
  );
}
