import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, type Me } from './api.ts';
import { Candidate } from './Candidate.tsx';
import { Controller } from './Controller.tsx';
import { Login } from './Login.tsx';
import { Department, Hub, Reviewer } from './Staff.tsx';
import './styles.css';

const TITLES: Record<Me['role'], string> = {
  candidate: 'Candidate',
  controller: 'Controller of examinations',
  reviewer: 'Examiner',
  hub: 'Scanning hub',
  department: 'Recruiting department',
};

function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  useEffect(() => {
    api<Me>('/auth/me').then(setMe).catch(() => setMe(null));
  }, []);
  if (me === undefined) return <p className="pad">Loading…</p>;
  if (!me) return <Login onLogin={setMe} />;
  const logout = () => api('/auth/logout', {}).then(() => setMe(null));
  return (
    <>
      <nav>
        <b>ParikshaHub</b> <span className="muted">· {TITLES[me.role]}</span>
        <span className="spacer" />
        <span>{me.name}</span> <button onClick={logout}>Log out</button>
      </nav>
      <main>
        {me.role === 'candidate' && <Candidate />}
        {me.role === 'controller' && <Controller />}
        {me.role === 'reviewer' && <Reviewer />}
        {me.role === 'hub' && <Hub />}
        {me.role === 'department' && <Department />}
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
