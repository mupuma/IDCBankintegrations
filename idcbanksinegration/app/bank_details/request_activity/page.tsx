'use client';

import { useEffect, useState } from 'react';

interface RequestRow {
  eventId: string;
  id: string;
  method: string;
  path: string;
  status: number | null;
  durationMs: number;
  timestamp: number;
  payload?: string;
}

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

export default function RequestActivityPage() {
  const [sources, setSources] = useState<string[]>([]);
  const [selected, setSelected] = useState('Portal');
  const [requests, setRequests] = useState<RequestRow[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [history, setHistory] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;

    async function refresh() {
      try {
        const params = new URLSearchParams({ source: selected, page: String(page), history: history ? '1' : '0' });
        const response = await fetch(`/api/v1/request_activity?${params}`, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error(response.status === 401 ? 'Sign in again to view request activity.'
          : response.status === 403 ? 'You do not have permission to view request activity.'
            : 'Unable to load request activity.');
        const data = await response.json();
        setSources(data.sources);
        setRequests(data.requests);
        setHasMore(data.hasMore);
        if (data.source !== selected) {
          setSelected(data.source);
          setPage(1);
        }
        setError('');
      } catch (cause) {
        if (controller.signal.aborted) return;
        setSources([]);
        setError(cause instanceof Error ? cause.message : 'Unable to load request activity.');
      } finally {
        if (!controller.signal.aborted && page === 1) timer = setTimeout(refresh, 10000);
      }
    }

    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [selected, page, history]);

  return (
    <section className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">Request Activity</h1>
        <p className="mt-1 text-sm text-slate-600">Saved incoming requests to the portal and agents.</p>
      </div>
      {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
      {sources.length > 0 ? (
        <>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={history} onChange={event => {
              setHistory(event.target.checked);
              setPage(1);
            }} />
            Include inactive agents
          </label>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Request source">
            {sources.map(item => (
              <button key={item} type="button" onClick={() => {
                setSelected(item);
                setPage(1);
              }}
                aria-pressed={item === selected}
                className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium aria-pressed:border-slate-800 aria-pressed:bg-slate-800 aria-pressed:text-white">
                {item === 'Portal' ? item : `${item} agent`}
              </button>
            ))}
          </div>
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full text-left text-sm" aria-label={`${selected} requests`}>
              <thead className="bg-slate-50 text-slate-600">
                <tr>
                  {['Time', 'Method', 'Path', 'Status', 'Duration', 'Correlation ID', 'Bank payload'].map(label => (
                    <th key={label} scope="col" className="px-4 py-3 font-medium">{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {requests.map(row => (
                  <tr key={row.eventId}>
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
                {requests.length === 0 && (
                  <tr><td colSpan={7} className="px-4 py-10 text-center text-slate-500">No incoming requests recorded yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="flex items-center gap-3 text-sm">
            <button type="button" className="rounded border px-3 py-2 disabled:opacity-40" disabled={page === 1}
              onClick={() => setPage(current => current - 1)}>Newer</button>
            <span>Page {page}</span>
            <button type="button" className="rounded border px-3 py-2 disabled:opacity-40" disabled={!hasMore}
              onClick={() => setPage(current => current + 1)}>Older</button>
          </div>
        </>
      ) : !error && <p role="status" className="text-sm text-slate-600">Loading request activity…</p>}
    </section>
  );
}
