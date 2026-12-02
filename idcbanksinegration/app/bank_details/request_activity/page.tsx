'use client';

import { useEffect, useState } from 'react';

interface RequestRow {
  id: string;
  method: string;
  path: string;
  status: number | null;
  durationMs: number;
  timestamp: number;
  payload?: string;
}

interface Source {
  source: string;
  requests: RequestRow[];
}

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

export default function RequestActivityPage() {
  const [sources, setSources] = useState<Source[]>([]);
  const [selected, setSelected] = useState('Portal');
  const [error, setError] = useState('');
  const activeSource = sources.find(item => item.source === selected) ?? sources[0];

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;

    async function refresh() {
      try {
        const response = await fetch('/api/v1/request_activity', { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error(response.status === 401 ? 'Sign in again to view request activity.'
          : response.status === 403 ? 'You do not have permission to view request activity.'
            : 'Unable to load request activity.');
        const data = await response.json();
        setSources(data.sources);
        setSelected(current => data.sources.some((item: Source) => item.source === current) ? current : 'Portal');
        setError('');
      } catch (cause) {
        if (controller.signal.aborted) return;
        setSources([]);
        setError(cause instanceof Error ? cause.message : 'Unable to load request activity.');
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 10000);
      }
    }

    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  return (
    <section className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">Request Activity</h1>
        <p className="mt-1 text-sm text-slate-600">Recent incoming requests to the portal and connected agents. Refreshes every 10 seconds.</p>
      </div>
      {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
      {activeSource ? (
        <>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Request source">
            {sources.map(item => (
              <button key={item.source} type="button" onClick={() => setSelected(item.source)}
                aria-pressed={item.source === activeSource.source}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium aria-pressed:border-slate-800 aria-pressed:bg-slate-800 aria-pressed:text-white">
                {item.source === 'Portal' ? item.source : `${item.source} agent`}
              </button>
            ))}
          </div>
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full text-left text-sm" aria-label={`${activeSource.source} requests`}>
              <thead className="bg-slate-50 text-slate-600">
                <tr>
                  {['Time', 'Method', 'Path', 'Status', 'Duration', 'Correlation ID', 'Bank payload'].map(label => (
                    <th key={label} scope="col" className="px-4 py-3 font-medium">{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {activeSource.requests.map((row, index) => (
                  <tr key={`${row.id}:${row.timestamp}:${index}`}>
                    <td className="whitespace-nowrap px-4 py-3">{timeFormat.format(row.timestamp)}</td>
                    <td className="px-4 py-3 font-mono text-xs">{row.method}</td>
                    <td className="min-w-48 break-all px-4 py-3 font-mono text-xs">{row.path}</td>
                    <td className={`whitespace-nowrap px-4 py-3 font-medium ${row.status === null || row.status >= 400 ? 'text-rose-700' : 'text-slate-700'}`}>
                      {row.status ?? 'Closed'}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 tabular-nums">{row.durationMs} ms</td>
                    <td className="break-all px-4 py-3 font-mono text-xs text-slate-600">{row.id}</td>
                    <td className="px-4 py-3">
                      {row.payload ? (
                        <details>
                          <summary className="cursor-pointer whitespace-nowrap font-medium text-blue-700">View payload</summary>
                          <pre className="mt-2 max-h-80 min-w-56 max-w-sm overflow-auto rounded bg-slate-50 p-3 font-mono text-xs">
                            {JSON.stringify(JSON.parse(row.payload), null, 2)}
                          </pre>
                        </details>
                      ) : <span className="text-slate-400" aria-label="Payload unavailable">—</span>}
                    </td>
                  </tr>
                ))}
                {activeSource.requests.length === 0 && (
                  <tr><td colSpan={7} className="px-4 py-10 text-center text-slate-500">No incoming requests recorded yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      ) : !error && <p role="status" className="text-sm text-slate-600">Loading request activity…</p>}
    </section>
  );
}
