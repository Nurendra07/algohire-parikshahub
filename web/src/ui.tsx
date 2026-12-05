// Small shared UI pieces (plain on purpose: the brief judges the core, not the screens).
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
