// Small shared UI pieces. The look lives in styles.css (an exam board's paperwork:
// ink for what is done, OMR red for what is still to fill in).
import { useEffect, useState, type ReactNode } from 'react';

export function Card({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="card">
      <header>
        <h2>{title}</h2>
        {right}
      </header>
      {children}
    </section>
  );
}

export function Badge({ ok, children }: { ok?: boolean | null; children: ReactNode }) {
  return <span className={`badge ${ok === true ? 'ok' : ok === false ? 'bad' : ''}`}>{children}</span>;
}

export function Msg({ text, error }: { text?: string | null; error?: boolean }) {
  if (!text) return null;
  return <p className={error ? 'msg error' : 'msg'}>{text}</p>;
}

/** Poll a loader every `ms` (and on demand). */
export function usePoll<T>(load: () => Promise<T>, ms: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    const run = () =>
      load()
        .then((d) => alive && (setData(d), setError(null)))
        .catch((e) => alive && setError(String(e.message ?? e)));
    run();
    const t = ms ? setInterval(run, ms) : undefined;
    return () => {
      alive = false;
      if (t) clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, tick]);
  return { data, error, refresh: () => setTick((x) => x + 1) };
}

/** Run an action, keeping its message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const run = async (fn: () => Promise<unknown>, success?: (r: any) => string) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fn();
      setMsg({ text: success ? success(r) : 'Done.', error: false });
    } catch (e: any) {
      setMsg({ text: String(e.message ?? e), error: true });
    } finally {
      setBusy(false);
    }
  };
  return { busy, msg, run };
}

/** Open operator alerts: newest first, the 5 latest shown, with acknowledge (one or all). */
export function Alerts({ path }: { path: string }) {
  const { data, refresh } = usePoll(() => fetch(`/api/gw${path}`).then((r) => r.json()), 5_000);
  const [all, setAll] = useState(false);
  const list: any[] = Array.isArray(data) ? data : [];
  const ack = (id: string) => fetch(`/api/gw/alerts/${id}/ack`, { method: 'POST' });
  const ackAll = async () => {
    for (const a of list) await ack(a.id);
    refresh();
  };
  const kinds = list.reduce<Record<string, number>>((m, a) => ((m[a.kind] = (m[a.kind] ?? 0) + 1), m), {});
  const label: Record<string, string> = { corrupt_sheet: 'unreadable sheets (rescan)', dead_letter_events: 'dead-lettered events', dead_letter_jobs: 'dead-lettered jobs' };
  return (
    <Card
      title={list.length ? `Alerts: ${list.length} need attention` : 'Alerts: nothing needs attention'}
      right={
        <span>
          {list.length > 0 && (
            <button className="small" onClick={ackAll}>
              Acknowledge all
            </button>
          )}{' '}
          <button onClick={refresh}>Refresh</button>
        </span>
      }
    >
      {list.length > 0 && (
        <p className="small muted">
          {Object.entries(kinds)
            .map(([k, n]) => `${n} ${label[k] ?? k}`)
            .join(' · ')}
        </p>
      )}
      <ul className="plain">
        {(all ? list : list.slice(0, 5)).map((a: any) => (
          <li key={a.id}>
            <Badge ok={false}>{a.severity}</Badge> {a.message} <span className="muted small">{new Date(a.createdAt).toLocaleString()}</span>{' '}
            <button className="small" onClick={() => ack(a.id).then(refresh)}>
              Acknowledge
            </button>
          </li>
        ))}
      </ul>
      {list.length > 5 && (
        <button className="link small" onClick={() => setAll(!all)}>
          {all ? 'Show only the latest 5' : `Show all ${list.length}`}
        </button>
      )}
    </Card>
  );
}

/** "What you see / why it matters" line under a panel title. */
export function Explain({ what, why }: { what: ReactNode; why?: ReactNode }) {
  return (
    <div className="explain">
      <p>
        <b>What you see:</b> {what}
      </p>
      {why && (
        <p>
          <b>Why it matters:</b> {why}
        </p>
      )}
    </div>
  );
}

/** A numbered section heading for a page that follows the exam's sequence. */
export function Section({ label, title, intro }: { label: string; title: string; intro?: ReactNode }) {
  return (
    <div className="section">
      <span className="section-label">{label}</span>
      <h3>{title}</h3>
      {intro && <p className="muted">{intro}</p>}
    </div>
  );
}

/** A one-paragraph introduction at the top of a role's page. */
export function Intro({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="intro">
      <h2>{title}</h2>
      <div>{children}</div>
    </section>
  );
}

export type Step = { name: string; detail?: ReactNode; state: 'done' | 'now' | 'todo' };

/** The exam as a row of OMR bubbles: a bubble fills with ink once its step has happened. */
export function Journey({ steps, label }: { steps: Step[]; label: string }) {
  return (
    <ol className="journey" aria-label={label} style={{ '--n': steps.length } as React.CSSProperties}>
      {steps.map((s, i) => (
        <li key={s.name} className={s.state} style={{ '--i': i } as React.CSSProperties} aria-current={s.state === 'now' ? 'step' : undefined}>
          <span className="bubble" aria-hidden="true">
            {i + 1}
          </span>
          <div>
            <div className="step-name">
              {s.name}
              <span className="sr-only">{s.state === 'done' ? ' (done)' : s.state === 'now' ? ' (in progress)' : ' (not yet)'}</span>
            </div>
            {s.detail && <div className="step-detail">{s.detail}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Indian digit grouping: 1,00,000 rather than 100,000. */
export const inr = (n?: number | null) => (n == null ? '—' : n.toLocaleString('en-IN'));
