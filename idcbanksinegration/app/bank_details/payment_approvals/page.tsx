'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ApprovalSnapshot } from '@/app/lib/paymentApprovals';

type Decision = 'approve' | 'return' | 'reject';
type Fields = Record<string, string>;
type Payment = Record<string, unknown>;
type View = 'pending' | 'corrections' | 'history';

interface ApprovalItem {
  queueId: string;
  paymentId: string;
  bankCode: string;
  sourceBank?: string;
  status: string;
  payment: Payment;
  approval: ApprovalSnapshot | null;
  canDecide: boolean;
  canResubmit: boolean;
}

const button = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium disabled:opacity-50';
const primary = 'rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50';
const field = 'mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm';
const labels: Record<string, string> = {
  accountName: 'Beneficiary name', accountNumber: 'Account number', bankName: 'Beneficiary bank',
  branchCode: 'Branch code', swiftCode: 'SWIFT / BIC', sortCode: 'Sort code', tpin: 'TPIN',
  purposeCode: 'Purpose code', sectorCode: 'Sector code', email: 'Email', phoneNumber: 'Phone',
  countryOfOrigin: 'Country of origin', plotNo: 'Plot number', streetName: 'Street', town: 'Town',
};
const addressFields = ['plotNo', 'streetName', 'town'];
const statuses: Record<string, string> = {
  awaiting_approval: 'Awaiting approval', approval_returned: 'Returned for correction',
  approval_rejected: 'Rejected during approval', queued: 'Released to bank queue',
};
const money = new Intl.NumberFormat('en-ZM', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const timestamp = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Johannesburg' });

function display(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function readDetails(payment: Payment) {
  const address = payment.physicalAddress as Record<string, unknown> | undefined;
  return Object.fromEntries(Object.keys(labels).map(key => [
    key, display(addressFields.includes(key) ? address?.[key] : payment[key] ?? (key === 'tpin' ? payment.tpIn : undefined)),
  ]));
}

function paymentLines(item: ApprovalItem) {
  const meta = item.payment.meta as { payments?: Payment[]; paymentIds?: string[] } | undefined;
  return meta?.payments?.map((payment, index) => ({ payment, id: meta.paymentIds?.[index] ?? display(payment.paymentId) }))
    ?? [{ payment: item.payment, id: item.paymentId }];
}

function Value({ name, value }: { name: string; value: unknown }) {
  return <div className="min-w-0">
    <dt className="text-xs font-medium text-slate-600">{name}</dt>
    <dd className="mt-1 break-words text-sm text-slate-900">{display(value) || '—'}</dd>
  </div>;
}

function PaymentDetails({ payment }: { payment: Payment }) {
  const details = readDetails(payment);
  return <dl className="mt-3 grid gap-x-6 gap-y-3 rounded-lg bg-slate-50 p-4 sm:grid-cols-2 lg:grid-cols-3">
    <Value name="Vendor" value={payment.vendorName} />
    <Value name="Transaction type" value={payment.transactionType} />
    <Value name="Payment date" value={payment.transactionDate} />
    <Value name="Reference" value={payment.transactionReference ?? payment.transactionId} />
    <Value name="Description" value={payment.remarks} />
    {Object.entries(labels).filter(([key]) => details[key] || ['accountName', 'accountNumber', 'bankName'].includes(key))
      .map(([key, label]) => <Value key={key} name={label} value={details[key]} />)}
  </dl>;
}

function ResubmissionForm({ item, busy, onSubmit }: {
  item: ApprovalItem; busy: boolean;
  onSubmit: (reason: string, corrections: { paymentId: string; fields: Record<string, unknown> }[]) => Promise<void>;
}) {
  const lines = paymentLines(item);
  const [index, setIndex] = useState(0);
  const [edits, setEdits] = useState<Record<number, Fields>>({});
  const [reason, setReason] = useState('');
  const details = readDetails(lines[index].payment);

  return <form className="space-y-4 rounded-lg border border-slate-300 bg-slate-50 p-4" onSubmit={event => {
    event.preventDefault();
    const corrections = Object.entries(edits).flatMap(([lineIndex, values]) => {
      const line = lines[Number(lineIndex)];
      const original = readDetails(line.payment);
      const changed = Object.entries(values).filter(([key, value]) => value.trim() !== original[key]);
      if (!changed.length) return [];
      const fields: Record<string, unknown> = Object.fromEntries(changed.filter(([key]) => !addressFields.includes(key)));
      const address = changed.filter(([key]) => addressFields.includes(key));
      if (address.length) fields.physicalAddress = Object.fromEntries(address);
      return [{ paymentId: line.id, fields }];
    });
    void onSubmit(reason, corrections);
  }}>
    <h3 className="font-semibold">Review and resubmit</h3>
    <p className="text-sm text-slate-600">You can correct beneficiary and payment routing details. The Sage reference, amount, currency and source account stay the same. Resubmission starts approval again at stage one.</p>
    {lines.length > 1 && <label className="block text-sm font-medium">Payment to correct
      <select value={index} onChange={event => setIndex(Number(event.target.value))} className={field}>
        {lines.map((line, i) => <option value={i} key={line.id}>{line.id} · {display(line.payment.vendorName ?? line.payment.accountName)}</option>)}
      </select>
    </label>}
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {Object.entries(labels).map(([key, label]) => <label className="text-sm font-medium" key={key}>{label}
        <input className={field} maxLength={255} value={edits[index]?.[key] ?? details[key]}
          onChange={event => {
            const value = event.target.value;
            setEdits(current => ({ ...current, [index]: { ...current[index], [key]: value } }));
          }} />
      </label>)}
    </div>
    <label className="block text-sm font-medium">Resubmission note
      <textarea className={field} rows={2} required maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
    </label>
    <button className={primary} disabled={busy || !reason.trim()}>Resubmit for approval</button>
  </form>;
}

function ApprovalCard({ item, submit, busy }: {
  item: ApprovalItem;
  submit: (fields: Record<string, unknown>) => Promise<void>;
  busy: boolean;
}) {
  const [reason, setReason] = useState('');
  const [editing, setEditing] = useState(false);
  const approval = item.approval;
  const active = approval?.workflow.stages[approval.stage];
  const decisions = approval?.decisions ?? [];
  const count = decisions.filter(decision => decision.stage === approval?.stage && decision.action === 'approve' && decision.userId !== approval.creatorId).length;
  const batch = item.payment.request as { totalAmount?: number; currency?: string } | undefined;
  const amount = Number(item.payment.amount ?? batch?.totalAmount);
  const currency = display(item.payment.currency ?? item.payment.currencyCode ?? batch?.currency);
  const lines = paymentLines(item);

  function decide(action: Decision) {
    void submit({ action, reason, stage: approval?.stage, version: approval?.workflow.version });
  }

  return <article className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 className="text-lg font-semibold text-slate-900">{lines.length > 1 ? lines.length + ' payments' : display(item.payment.vendorName ?? item.payment.accountName) || item.paymentId}</h2>
        <p className="mt-1 text-sm text-slate-600">{item.paymentId} · {item.bankCode}{item.sourceBank && ' · Source ' + item.sourceBank}</p>
      </div>
      <div className="sm:text-right">
        {Number.isFinite(amount) && <p className="font-semibold tabular-nums text-slate-900">{currency} {money.format(amount)}</p>}
        <p className="text-sm text-slate-600">{statuses[item.status] ?? item.status.replaceAll('_', ' ')}{approval?.supersededBy && ' · Resubmitted'}</p>
      </div>
    </div>
    {active && item.status === 'awaiting_approval' && approval && <p className="border-l-2 border-blue-500 pl-3 text-sm text-slate-700">
      {approval.workflow.name} · Stage {approval.stage + 1} of {approval.workflow.stages.length} · {active.name} · {count} of {active.required} approved
    </p>}
    <details>
      <summary className="cursor-pointer text-sm font-semibold">Payment details</summary>
      {lines.map(line => <div key={line.id} className="mt-3">
        {lines.length > 1 && <p className="text-sm font-semibold">{line.id} · {display(line.payment.vendorName ?? line.payment.accountName)} · {display(line.payment.currency ?? line.payment.currencyCode)} {display(line.payment.amount)}</p>}
        <PaymentDetails payment={line.payment} />
      </div>)}
    </details>
    {decisions.length > 0 && <div className="border-t border-slate-200 pt-3">
      <h3 className="text-sm font-semibold">Decision history</h3>
      <ol className="mt-2 space-y-2 text-sm">
        {decisions.map((decision, i) => <li key={i} className="rounded-lg bg-slate-50 px-3 py-2">
          <span className="font-medium">{decision.action === 'approve' ? 'Approved' : decision.action === 'return' ? 'Returned for correction' : 'Rejected'}</span>
          {' · Stage ' + (decision.stage + 1) + ' · ' + decision.username + ' · ' + timestamp.format(new Date(decision.at))}
          {decision.reason && <p className="mt-1 whitespace-pre-wrap text-slate-700">{decision.reason}</p>}
        </li>)}
      </ol>
    </div>}
    {item.canDecide && <div className="space-y-3 border-t border-slate-200 pt-3">
      <label className="block text-sm font-medium">Decision note (required to return or reject)
        <textarea className={field} rows={2} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
      </label>
      <div className="flex flex-wrap gap-2">
        <button className={primary} disabled={busy} onClick={() => decide('approve')}>Approve stage</button>
        <button className={button} disabled={busy || !reason.trim()} onClick={() => decide('return')}>Return for correction</button>
        <button className={button + ' text-red-700'} disabled={busy || !reason.trim()} onClick={() => decide('reject')}>Reject payment</button>
      </div>
    </div>}
    {item.canResubmit && <>
      <button className={button} disabled={busy} aria-expanded={editing} onClick={() => setEditing(!editing)}>
        {editing ? 'Close correction form' : 'Review and resubmit'}
      </button>
      {editing && <ResubmissionForm item={item} busy={busy} onSubmit={(reason, corrections) => submit({ action: 'resubmit', reason, corrections })} />}
    </>}
  </article>;
}

const views: Record<View, string> = { pending: 'Pending approval', corrections: 'Returned / rejected', history: 'History' };

export default function PaymentApprovalsPage() {
  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [view, setView] = useState<View>('pending');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const query = new URLSearchParams({ page: String(page), history: view === 'history' ? '1' : '0', corrections: view === 'corrections' ? '1' : '0' });
      const response = await fetch('/api/v1/payment_approvals?' + query, { signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setItems(data.items);
      setTotal(data.total);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [view, page]);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch(error => {
      if (!controller.signal.aborted) setError(error.message);
    });
    return () => controller.abort();
  }, [load]);

  async function submit(item: ApprovalItem, fields: Record<string, unknown>) {
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const response = await fetch('/api/v1/payment_approvals', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queueId: item.queueId, ...fields }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      const messages: Record<string, string> = {
        resubmit: 'Payment resubmitted for approval at stage one.',
        return: 'Payment returned for correction.',
        reject: 'Payment rejected.',
        approve: data.status === 'queued' ? 'Final approval recorded. Payment released to the bank queue.' : 'Approval recorded.',
      };
      setMessage(messages[String(fields.action)]);
      await load();
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Unable to update this payment.');
    } finally {
      setBusy(false);
    }
  }

  return <section className="max-w-6xl space-y-5">
    <h1 className="text-2xl font-semibold text-slate-900">Payment Approvals</h1>
    <nav aria-label="Approval views" className="flex flex-wrap gap-2">
      {(Object.keys(views) as View[]).map(key => <button key={key} className={key === view ? primary : button}
        aria-pressed={key === view} disabled={busy} onClick={() => { setError(''); setView(key); setPage(1); }}>{views[key]}</button>)}
      <button className={button} disabled={busy || loading} onClick={() => { setError(''); void load().catch(error => setError(error.message)); }}>Refresh</button>
    </nav>
    {message && <p className="rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-900" role="status">{message}</p>}
    {error && <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">{error}</p>}
    {loading ? <p role="status" className="text-sm text-slate-600">Loading payments…</p> : <>
      {items.length === 0 && <p className="text-sm text-slate-600">No payments in this view.</p>}
      {items.map(item => <ApprovalCard key={item.queueId + ':' + item.approval?.stage} item={item} busy={busy} submit={fields => submit(item, fields)} />)}
    </>}
    <div className="flex items-center gap-3">
      <button className={button} disabled={page <= 1 || busy || loading} onClick={() => setPage(page - 1)}>Previous</button>
      <span className="text-sm text-slate-600">Page {page} of {Math.max(1, Math.ceil(total / 25))}</span>
      <button className={button} disabled={page * 25 >= total || busy || loading} onClick={() => setPage(page + 1)}>Next</button>
    </div>
  </section>;
}
