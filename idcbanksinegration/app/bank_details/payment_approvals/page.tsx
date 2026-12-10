'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ApprovalSnapshot } from '@/app/lib/paymentApprovals';

type Decision = 'approve' | 'return' | 'reject';
type Confirmation = {
  action: Decision | 'resubmit';
  reason: string;
  stage?: number;
  version?: string;
  corrections?: { paymentId: string; fields: Record<string, unknown> }[];
};
type Fields = Record<string, string>;
type Payment = Record<string, unknown>;
type View = 'pending' | 'corrections' | 'history';

interface ApprovalItem {
  queueId: string;
  paymentId: string;
  bankCode: string;
  sourceBank?: string;
  status: string;
  dispatchNotBefore?: string | null;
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
  approval_rejected: 'Rejected during approval', queued: 'Queued for dispatch',
  rejected: 'Dispatch rejected', failed: 'Processing failed', paid: 'Paid', success: 'Completed',
  submitting: 'Submitting to bank', processing: 'Processing', accepted: 'Accepted by bank',
  pulled: 'Retrieved by bank', needs_review: 'Needs review', unknown: 'Bank status unconfirmed',
};
function statusTone(status: string, scheduled: boolean) {
  if (scheduled || ['queued', 'awaiting_approval', 'processing', 'submitting', 'pulled', 'accepted'].includes(status)) {
    return 'bg-blue-50 text-blue-800 ring-blue-200';
  }
  if (['approved', 'paid', 'success'].includes(status)) return 'bg-emerald-50 text-emerald-800 ring-emerald-200';
  if (['approval_rejected', 'rejected', 'failed'].includes(status)) return 'bg-rose-50 text-rose-800 ring-rose-200';
  if (['approval_returned', 'needs_review', 'unknown'].includes(status)) return 'bg-amber-50 text-amber-900 ring-amber-200';
  return 'bg-slate-100 text-slate-700 ring-slate-200';
}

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

function ApprovalCard({ item, submit, busy, compact, selection }: {
  item: ApprovalItem;
  submit: (fields: Record<string, unknown>) => Promise<void>;
  busy: boolean;
  compact: boolean;
  selection?: { checked: boolean; toggle: () => void };
}) {
  const [reason, setReason] = useState('');
  const [editing, setEditing] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const approval = item.approval;
  const active = approval?.workflow.stages[approval.stage];
  const decisions = approval?.decisions ?? [];
  const count = decisions.filter(decision => decision.stage === approval?.stage && decision.action === 'approve' && decision.userId !== approval.creatorId).length;
  const batch = item.payment.request as { totalAmount?: number; currency?: string } | undefined;
  const amount = Number(item.payment.amount ?? batch?.totalAmount);
  const currency = display(item.payment.currency ?? item.payment.currencyCode ?? batch?.currency);
  const lines = paymentLines(item);

  const scheduled = item.status === 'queued' && !!item.dispatchNotBefore && Date.parse(item.dispatchNotBefore) > Date.now();
  const action = confirmation?.action;
  const releasesPayment = !!approval && active && approval.stage === approval.workflow.stages.length - 1
    && count + 1 >= active.required;
  const confirmationText = {
    approve: { title: 'Approve this payment?', button: 'Confirm approval', description: releasesPayment
      ? 'This decision completes approval. The payment will be sent according to its bank dispatch schedule.'
      : 'This decision records your approval. The payment is released only after all required approvals are complete.' },
    return: { title: 'Return this payment for correction?', button: 'Confirm return',
      description: 'The current approval stops. A Payment Operator can review your note, make corrections and resubmit.' },
    reject: { title: 'Reject this payment?', button: 'Confirm rejection',
      description: 'The current approval ends and the payment stays out of the bank queue. The reason is recorded in history.' },
    resubmit: { title: 'Resubmit this payment for approval?', button: 'Confirm resubmission',
      description: 'The payment starts a fresh approval at stage one. The earlier decision remains in history.' },
  };
  const prompt = action ? confirmationText[action] : null;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (confirmation && dialog && !dialog.open) {
      dialog.showModal();
      cancelRef.current?.focus();
    }
  }, [confirmation]);

  function decide(action: Decision) {
    setConfirmation({ action, reason: reason.trim(), stage: approval?.stage, version: approval?.workflow.version });
  }

  function confirm() {
    if (!confirmation || busy || !dialogRef.current?.open) return;
    dialogRef.current.close();
    void submit(confirmation);
  }

  return <article className="min-w-0 space-y-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0">
        <h2 className="break-words text-base font-semibold text-slate-900">{lines.length > 1 ? lines.length + ' payments' : display(item.payment.vendorName ?? item.payment.accountName) || item.paymentId}</h2>
        {selection && <label className="mt-2 inline-flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={selection.checked} disabled={busy} onChange={selection.toggle} />
          Select {item.paymentId}
        </label>}
        <p className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs text-slate-600">
          <span className="break-all font-mono tabular-nums text-slate-700">{item.paymentId}</span>
          <span>{item.bankCode}</span>
          {item.sourceBank && <span>Source {item.sourceBank}</span>}
        </p>
      </div>
      <div className="flex min-w-0 flex-col items-start gap-1.5 sm:items-end">
        {Number.isFinite(amount) && <p className="text-base font-semibold tabular-nums text-slate-900">{currency} {money.format(amount)}</p>}
        <span className={'inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ring-inset ' + statusTone(item.status, scheduled)}>
          {scheduled ? 'Scheduled for dispatch' : statuses[item.status] ?? item.status.replaceAll('_', ' ')}
        </span>
        {scheduled && <p className="text-xs leading-5 text-slate-600">
          Eligible {timestamp.format(new Date(item.dispatchNotBefore!))} (Lusaka)
        </p>}
        {approval?.supersededBy && <p className="text-xs font-medium text-slate-600">Resubmitted</p>}
      </div>
    </div>
    {active && item.status === 'awaiting_approval' && approval && <p className="border-l-2 border-blue-500 pl-3 text-sm text-slate-700">
      {approval.workflow.name} · Stage {approval.stage + 1} of {approval.workflow.stages.length} · {active.name} · {count} of {active.required} approved
    </p>}
    <details className="rounded-lg border border-slate-200 px-3 py-2.5">
      <summary className="cursor-pointer text-sm font-semibold text-slate-800">Payment details</summary>
      {lines.map(line => <div key={line.id} className="mt-3">
        {lines.length > 1 && <p className="text-sm font-semibold">{line.id} · {display(line.payment.vendorName ?? line.payment.accountName)} · {display(line.payment.currency ?? line.payment.currencyCode)} {display(line.payment.amount)}</p>}
        <PaymentDetails payment={line.payment} />
      </div>)}
    </details>
    {decisions.length > 0 && <details open={!compact} className="rounded-lg border border-slate-200 px-3 py-2.5">
      <summary className="cursor-pointer text-sm font-semibold text-slate-800">
        Decision history <span className="ml-1 font-normal text-slate-600">({decisions.length})</span>
      </summary>
      <ol className="mt-2 space-y-2 text-sm">
        {decisions.map((decision, i) => <li key={i} className="rounded-lg bg-slate-50 px-3 py-2">
          <span className="font-medium">{decision.action === 'approve' ? 'Approved' : decision.action === 'return' ? 'Returned for correction' : 'Rejected'}</span>
          {' · Stage ' + (decision.stage + 1) + ' · ' + decision.username + ' · ' + timestamp.format(new Date(decision.at))}
          {decision.reason && <p className="mt-1 whitespace-pre-wrap text-slate-700">{decision.reason}</p>}
        </li>)}
      </ol>
    </details>}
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
      {editing && <ResubmissionForm item={item} busy={busy} onSubmit={async (reason, corrections) => { setConfirmation({ action: 'resubmit', reason: reason.trim(), corrections }); }} />}
    </>}
    <dialog ref={dialogRef} onClose={() => setConfirmation(null)} aria-labelledby={titleId} aria-describedby={descriptionId}
      className="m-auto max-h-[90vh] w-[calc(100%_-_2rem)] max-w-lg overflow-y-auto rounded-xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl backdrop:bg-slate-900/50">
      {prompt && <div className="space-y-4 p-5 sm:p-6">
        <div>
          <h3 id={titleId} className="text-lg font-semibold">{prompt.title}</h3>
          <p id={descriptionId} className="mt-2 text-sm leading-6 text-slate-700">{prompt.description}</p>
        </div>
        <dl className="grid gap-3 rounded-lg bg-slate-50 p-4 sm:grid-cols-2">
          <Value name="Payment reference" value={item.paymentId} />
          <Value name="Bank" value={item.bankCode} />
          {Number.isFinite(amount) && <Value name="Amount" value={currency + ' ' + money.format(amount)} />}
          {active && action !== 'resubmit' && <Value name="Approval stage" value={active.name} />}
          {confirmation?.reason && <div className="sm:col-span-2">
            <Value name={action === 'resubmit' ? 'Resubmission note' : 'Decision note'} value={confirmation.reason} />
          </div>}
        </dl>
        <div className="flex flex-wrap justify-end gap-2">
          <button ref={cancelRef} type="button" className={button} onClick={() => dialogRef.current?.close()}>Cancel</button>
          <button type="button" disabled={busy} onClick={confirm}
            className={action === 'reject' ? 'rounded-lg bg-red-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50' : primary}>
            {prompt.button}
          </button>
        </div>
      </div>}
    </dialog>
  </article>;
}

const views: Record<View, string> = { pending: 'Pending approval', corrections: 'Returned / rejected', history: 'History' };

const emptyStates: Record<View, { title: string; description: string; action: string; destination: View }> = {
  pending: {
    title: 'No payments awaiting approval',
    description: 'Payments submitted for approval will appear here when they reach their first approval stage.',
    action: 'View approval history',
    destination: 'history',
  },
  corrections: {
    title: 'No returned or rejected payments',
    description: 'Payments returned for correction or rejected during approval will appear here with the approver?s reason.',
    action: 'View pending approvals',
    destination: 'pending',
  },
  history: {
    title: 'No approval history yet',
    description: 'Payments appear here once their workflow is approved, returned or rejected.',
    action: 'View pending approvals',
    destination: 'pending',
  },
};

function EmptyApprovals({ view, page, onNavigate }: {
  view: View;
  page: number;
  onNavigate: (view: View) => void;
}) {
  const state = emptyStates[view];
  const beyondFirstPage = page > 1;

  return (
    <section aria-labelledby="empty-approvals-title" className="flex min-h-72 flex-col items-center justify-center rounded-xl border border-slate-200 bg-white px-6 py-12 text-center shadow-sm sm:px-10">
      <div aria-hidden="true" className="mb-5 flex h-14 w-14 items-center justify-center rounded-xl border border-blue-100 bg-blue-50">
        <span className="flex h-7 w-5 flex-col gap-1 rounded border-2 border-blue-700 bg-white px-0.5 pt-1">
          <span className="h-0.5 rounded-full bg-blue-600" />
          <span className="h-0.5 rounded-full bg-blue-500" />
          <span className="h-0.5 w-2 rounded-full bg-blue-400" />
        </span>
      </div>
      <h2 id="empty-approvals-title" className="text-lg font-semibold tracking-tight text-slate-900">
        {beyondFirstPage ? 'No payments on this page' : state.title}
      </h2>
      <p className="mt-2 max-w-sm text-sm leading-6 text-slate-600">
        {beyondFirstPage ? 'Return to the first page to see the latest results.' : state.description}
      </p>
      <button type="button" className={button + ' mt-5 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-700'}
        onClick={() => onNavigate(beyondFirstPage ? view : state.destination)}>
        {beyondFirstPage ? 'Back to first page' : state.action}
      </button>
    </section>
  );
}

export default function PaymentApprovalsPage() {
  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [view, setView] = useState<View>('pending');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const bulkDialog = useRef<HTMLDialogElement>(null);
  const bulkTitleId = useId();
  const eligible = view === 'pending' ? items.filter(item => item.canDecide && item.approval) : [];
  const reviewed = eligible.filter(item => selected.includes(item.queueId));

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setLoadError('');
    setSelected([]);
    try {
      const query = new URLSearchParams({ page: String(page), history: view === 'history' ? '1' : '0', corrections: view === 'corrections' ? '1' : '0' });
      const response = await fetch('/api/v1/payment_approvals?' + query, { signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setItems(data.items);
      setTotal(data.total);
    } catch {
      if (!signal?.aborted) setLoadError('Payment approvals could not be loaded. Refresh to try again.');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [view, page]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  function navigate(nextView: View) {
    if (nextView === view && page === 1) return;
    setError('');
    setLoading(true);
    setView(nextView);
    setPage(1);
  }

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
        approve: data.status === 'queued'
          ? data.dispatchNotBefore && Date.parse(data.dispatchNotBefore) > Date.now()
            ? 'Final approval recorded. Bank dispatch scheduled for ' + timestamp.format(new Date(data.dispatchNotBefore)) + ' (Lusaka time).'
            : 'Final approval recorded. Payment released to the bank queue.'
          : 'Approval recorded.',
      };
      setMessage(messages[String(fields.action)]);
      await load();
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Unable to update this payment.');
    } finally {
      setBusy(false);
    }
  }

  async function approveSelected() {
    if (busy || !reviewed.length) return;
    bulkDialog.current?.close();
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const response = await fetch('/api/v1/payment_approvals', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve_bulk', items: reviewed.map(({ queueId, approval }) => ({
          queueId, version: approval!.workflow.version, stage: approval!.stage,
        })) }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      const results: { queueId: string; status?: string; error?: string }[] = data.results;
      const approved = results.filter(result => !result.error);
      const queued = approved.filter(result => result.status === 'queued').length;
      if (approved.length) setMessage(`Approved ${approved.length} of ${reviewed.length} selected entries at their current stage. ${queued} queued for bank dispatch.`);
      setError(results.filter(result => result.error).map(result =>
        `${reviewed.find(item => item.queueId === result.queueId)?.paymentId ?? result.queueId} — ${result.error}`).join('\n'));
      await load();
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Bulk approval could not be confirmed. Refresh before retrying.');
      await load();
    } finally {
      setBusy(false);
    }
  }

  return <section className="w-full min-w-0 space-y-5">
    <h1 className="text-2xl font-semibold text-slate-900">Payment Approvals</h1>
    <nav aria-label="Approval views" className="flex flex-wrap gap-2">
      {(Object.keys(views) as View[]).map(key => <button key={key} className={key === view ? primary : button}
        aria-pressed={key === view} disabled={busy} onClick={() => navigate(key)}>{views[key]}</button>)}
      <button className={button} disabled={busy || loading} onClick={() => { setError(''); void load(); }}>Refresh</button>
    </nav>
    {message && <p className="rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-900" role="status">{message}</p>}
    {error && <p className="whitespace-pre-line rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">{error}</p>}
    {!loading && !loadError && eligible.length > 0 && <div className="flex flex-wrap items-center gap-3">
      <button type="button" className={button} disabled={busy} onClick={() =>
        setSelected(reviewed.length === eligible.length ? [] : eligible.map(item => item.queueId))}>
        {reviewed.length === eligible.length ? 'Clear selection' : 'Select eligible on this page'}
      </button>
      <button type="button" className={primary} disabled={busy || !reviewed.length} onClick={() => bulkDialog.current?.showModal()}>
        Approve selected ({reviewed.length})
      </button>
    </div>}
    <dialog ref={bulkDialog} aria-labelledby={bulkTitleId}
      className="m-auto w-[min(30rem,calc(100%-2rem))] rounded-xl border border-slate-200 bg-white p-6 text-slate-900 shadow-xl backdrop:bg-slate-950/50">
      <h2 id={bulkTitleId} className="text-lg font-semibold">Approve {reviewed.length} selected entries?</h2>
      <p className="mt-2 text-sm text-slate-600">Each approval applies to the current stage. Final approvals release payments according to their bank dispatch schedules.</p>
      <ul className="my-4 max-h-48 space-y-1 overflow-auto rounded-lg bg-slate-50 p-3 text-sm">
        {reviewed.map(item => <li key={item.queueId} className="break-words">
          {item.paymentId} · {item.bankCode} · Stage {item.approval!.stage + 1}
        </li>)}
      </ul>
      <div className="flex justify-end gap-2">
        <button type="button" autoFocus className={button} onClick={() => bulkDialog.current?.close()}>Cancel</button>
        <button type="button" className={primary} disabled={busy || !reviewed.length} onClick={() => void approveSelected()}>Confirm approvals</button>
      </div>
    </dialog>
    {loading ? (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-600" role="status">Loading payments?</div>
    ) : loadError ? (
      <div className="rounded-xl border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-800" role="alert">{loadError}</div>
    ) : items.length === 0 ? (
      <EmptyApprovals view={view} page={page} onNavigate={navigate} />
    ) : (
      <div className={view === 'history' ? 'grid items-start gap-4 xl:grid-cols-2' : 'grid gap-4'}>
        {items.map(item => <ApprovalCard key={item.queueId + ':' + item.approval?.stage} item={item}
          busy={busy} compact={view === 'history'} submit={fields => submit(item, fields)}
          selection={view === 'pending' && item.canDecide ? {
            checked: selected.includes(item.queueId),
            toggle: () => setSelected(ids => ids.includes(item.queueId) ? ids.filter(id => id !== item.queueId) : [...ids, item.queueId]),
          } : undefined} />)}
      </div>
    )}
    {!loading && !loadError && items.length > 0 && (page > 1 || total > 25) && (
      <div className="flex items-center gap-3">
        <button className={button} disabled={page <= 1 || busy} onClick={() => { setLoading(true); setPage(page - 1); }}>Previous</button>
        <span className="text-sm text-slate-600">Page {page} of {Math.max(1, Math.ceil(total / 25))}</span>
        <button className={button} disabled={page * 25 >= total || busy} onClick={() => { setLoading(true); setPage(page + 1); }}>Next</button>
      </div>
    )}
  </section>;
}
