'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import TransactionHealth from '@/app/components/TransactionHealth';
import type { BankQueueItem } from '@/app/lib/bankQueue';
import { bankResponseReferences } from '@/app/lib/bankResponseDetails';

const record = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
const labelFor = (key: string) => key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
function dateLabel(value: unknown) {
  const raw = String(value ?? ''), date = new Date(raw);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Johannesburg', dateStyle: 'medium',
    ...(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? {} : { timeStyle: 'medium' as const }),
  }).format(date) : 'Not supplied';
}
function Value({ children }: { children: ReactNode }) {
  return children === null || children === undefined || children === ''
    ? <span className="font-normal text-slate-500">Not supplied</span> : <>{children}</>;
}
function Detail({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return <div className="min-w-0"><dt className="text-xs font-medium text-slate-500">{label}</dt>
    <dd className={`mt-1 break-words text-sm font-semibold leading-6 text-slate-900 ${mono ? 'select-all font-mono [overflow-wrap:anywhere]' : ''}`}><Value>{value}</Value></dd></div>;
}
function Section({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return <section id={id} tabIndex={id ? -1 : undefined} className="min-w-0 scroll-mt-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
    <h3 className="mb-4 text-sm font-bold text-slate-900">{title}</h3>{children}</section>;
}
function hasSavedFields(value: unknown): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === 'object' && Object.keys(value).length > 0;
}

function SavedValue({ value }: { value: unknown }) {
  if (value === null || value === undefined || value === '') return <span className="text-slate-500">Not supplied</span>;
  if (typeof value === 'object') return <span className="text-slate-500">{Array.isArray(value) ? 'Empty list' : 'Empty object'}</span>;
  return <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{String(value)}</span>;
}

function SavedFields({ value, path = [] }: { value: unknown; path?: string[] }) {
  if (!hasSavedFields(value)) return <p className="text-sm text-slate-800"><SavedValue value={value} /></p>;

  const fields: [string, unknown][] = [];
  const nested: [string, unknown][] = [];
  for (const entry of Object.entries(value)) {
    (hasSavedFields(entry[1]) ? nested : fields).push(entry);
  }
  const fieldLabel = (key: string) => Array.isArray(value) ? `Item ${Number(key) + 1}` : labelFor(key);

  // Render descendant groups at the same width as their parent.
  return <>
    {fields.length > 0 && <div className="min-w-0">
      {path.length > 0 && <h4 className="mb-2 border-t border-slate-200 pt-3 text-sm font-semibold capitalize text-slate-700 [overflow-wrap:anywhere]">{path.join(' / ')}</h4>}
      <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {fields.map(([key, child]) => <div key={key} className="min-w-0 rounded-lg bg-slate-50 px-3 py-2.5">
          <dt className="text-xs font-semibold capitalize text-slate-600 [overflow-wrap:anywhere]">{fieldLabel(key)}</dt>
          <dd className="mt-1 select-text text-sm leading-5 text-slate-900"><SavedValue value={child} /></dd>
        </div>)}
      </dl>
    </div>}
    {nested.map(([key, child]) => <SavedFields key={key} value={child} path={[...path, fieldLabel(key)]} />)}
  </>;
}

export default function TransactionDetailsDialog({ item, onClose }: { item: BankQueueItem; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null), headingId = useId();
  useEffect(() => {
    const element = dialog.current;
    if (!element?.open) element?.showModal();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previousOverflow; if (element?.open) element.close(); };
  }, []);

  const payment = record(item.payment), request = record(payment.request), response = record(item.response);
  const original = record(payment.originalPayment), address = record(payment.physicalAddress || original.physicalAddress);
  const bulk = Array.isArray(request.items);
  const amountValue = payment.amount ?? request.totalAmount ?? request.amount;
  const amount = amountValue !== null && amountValue !== undefined && amountValue !== '' && Number.isFinite(Number(amountValue))
    ? Number(amountValue).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 6 }) : 'Not supplied';
  const currency = String(payment.currency || payment.currencyCode || payment.ccy || request.currency || request.ccy || '');
  const references = bankResponseReferences(item.response), bankReferences = references.filter(ref => ref.label.startsWith('Bank'));
  const healthy = ['success', 'paid'].includes(item.status) && !item.lastError;
  const attention = ['failed', 'rejected', 'needs_review', 'unknown', 'partially_completed'].includes(item.status) || Boolean(item.lastError);
  const statusStyle = healthy ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : attention ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-blue-200 bg-blue-50 text-blue-800';
  const { id: queueId, payment: savedPayment, response: savedResponse, ...metadata } = item;
  const sections = [
    ['overview', 'Overview'],
    ['payment', 'Saved payment'],
    ['response', 'Bank response'],
    ['queue', 'Queue metadata'],
  ];

  return <dialog ref={dialog} onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    aria-labelledby={headingId} className="m-auto max-h-[94dvh] w-[min(1120px,96vw)] max-w-none overflow-hidden rounded-2xl border border-slate-200 bg-slate-50 p-0 text-slate-900 shadow-2xl outline-none backdrop:bg-slate-950/60 [color-scheme:light]">
    <div className="flex min-w-0 max-h-[94dvh] flex-col">
      <header className="flex shrink-0 items-start justify-between gap-4 border-b border-slate-200 bg-white px-5 py-5 sm:px-8">
        <div className="flex min-w-0 items-start gap-3">
          <div className="hidden rounded-xl bg-blue-50 p-3 text-blue-700 sm:block" aria-hidden="true"><svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7}><path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3Z" /><path d="M9 7h6M9 11h6M9 15h3" /></svg></div>
          <div className="min-w-0"><p className="text-[10px] font-bold uppercase tracking-[0.2em] text-blue-700">Transaction record</p>
            <h2 id={headingId} className="mt-1 text-xl font-bold tracking-tight text-slate-900 sm:text-2xl">Payment details</h2>
            <p className="mt-1 break-all font-mono text-xs text-slate-500">{item.paymentId}</p></div>
        </div>
        <button autoFocus type="button" onClick={onClose} aria-label="Close transaction details" className="shrink-0 rounded-xl border border-slate-200 bg-white p-2.5 text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-600">
          <svg aria-hidden="true" className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" d="m6 6 12 12M18 6 6 18" /></svg>
        </button>
      </header>

      <div className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-3 py-4 sm:px-6">
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0"><p className="text-xs font-semibold text-slate-500">{bulk ? 'Batch amount' : 'Payment amount'}</p>
              <p className="mt-2 break-words text-3xl font-bold tracking-tight text-slate-950 sm:text-4xl">{amount} <span className="text-lg font-semibold text-slate-500">{currency}</span></p>
              <p className="mt-2 text-sm text-slate-600">{item.bankCode}<span className="mx-2 text-slate-300">/</span>{String(payment.transactionType || record(payment.meta).transactionType || payment.service || 'Bank payment')}</p>
            </div>
            <div className="sm:text-right"><span className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold capitalize ${statusStyle}`}><span className="h-1.5 w-1.5 rounded-full bg-current" />{item.status.replace(/_/g, ' ')}</span>
              <div className="mt-2 max-w-sm text-sm leading-6"><TransactionHealth status={item.status} error={item.lastError} /></div></div>
          </div>
          <div className="mt-5 border-t border-slate-100 pt-4"><p className="text-xs font-semibold text-slate-500">Bank reconciliation reference</p>
            {bankReferences.length ? <div className="mt-2 flex flex-wrap gap-2">{bankReferences.map(ref => <span key={`${ref.label}:${ref.value}`} className="inline-flex max-w-full flex-col rounded-lg border border-blue-100 bg-blue-50 px-3 py-2"><span className="text-[10px] font-semibold uppercase tracking-wide text-blue-700">{ref.label}</span><span className="mt-1 select-all break-all font-mono text-sm font-semibold text-blue-950">{ref.value}</span></span>)}</div>
              : <p className="mt-2 text-sm text-slate-600">No bank reference has been received.</p>}
          </div>
        </section>

        <nav aria-label="Transaction detail sections" className="flex flex-wrap gap-2">
          {sections.map(([key, title]) => <button key={key} type="button" aria-controls={`${headingId}-${key}`}
            onClick={() => {
              const section = document.getElementById(`${headingId}-${key}`);
              section?.focus({ preventScroll: true });
              section?.scrollIntoView({ block: 'start' });
            }}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:border-orange-300 hover:text-orange-800 focus-visible:outline-2 focus-visible:outline-orange-600">
            {title}
          </button>)}
        </nav>

        <div id={`${headingId}-overview`} tabIndex={-1} className="grid min-w-0 scroll-mt-4 gap-4 md:grid-cols-2">
            <Section title={bulk ? 'Batch information' : 'Beneficiary'}><dl className="grid gap-4 sm:grid-cols-2">
              <Detail label={bulk ? 'Batch name' : 'Account name'} value={payment.accountName || payment.name || payment.beneName || request.name || request.batchName} />
              <Detail label="Vendor ID" value={payment.vendorId || original.vendorId || request.vendorId} mono />
              <Detail label="Beneficiary account" value={payment.accountNumber || payment.creditAccount || request.creditAccount} mono />
              <Detail label="Beneficiary bank" value={payment.bankName || request.bankName} />
              <Detail label="Branch / sort code" value={[payment.branchCode, payment.sortCode || request.sortCode].filter(Boolean).join(' / ')} mono />
              <Detail label="SWIFT / BIC" value={payment.swiftCode || payment.bicCode || request.bicCode} mono />
            </dl></Section>
            <Section title="Payment instruction"><dl className="grid gap-4 sm:grid-cols-2">
              <Detail label="Source account code" value={item.sourceBank} mono />
              <Detail label="Debit account" value={payment.srcAcc || payment.debitAccount || request.debitAccount} mono />
              <Detail label="Source account name" value={payment.srcName || request.srcName} />
              <Detail label="Payment / value date" value={dateLabel(payment.transactionDate || payment.valueDate || request.valueDate)} />
              <Detail label="Sage bank code" value={payment.sageBankCode || original.sageBankCode} mono />
              <Detail label="Payment reference" value={payment.transactionId || payment.transactionReference || payment.externalTranRef || request.externalTranRef} mono />
            </dl></Section>
            <div className="md:col-span-2"><Section title="Description / narration"><p className="whitespace-pre-wrap break-words text-sm leading-6 text-slate-700"><Value>{payment.remarks || payment.description || payment.paymentDetails || request.description || request.paymentDetails || request.narration}</Value></p></Section></div>
            <Section title="Processing history"><dl className="grid gap-4 sm:grid-cols-2">
              <Detail label="Queued" value={dateLabel(item.createdAt)} />
              <Detail label="Payment processed (fixed)" value={item.processedAt ? dateLabel(item.processedAt) : 'Not recorded'} />
              <Detail label="Last updated" value={dateLabel(item.updatedAt)} />
              <Detail label="Processing attempts" value={item.attempts} />
              <Detail label="Bank status" value={String(response.bankStatus || response.rawStatus || response.bankStatusCode || '')} />
              <div className="sm:col-span-2"><Detail label="Queue reference" value={item.id} mono /></div>
              {payment.recoveryOf && !item.previousAttempts?.length ? <div className="sm:col-span-2"><Detail label="Previous attempt" value={String(payment.recoveryOf)} mono /></div> : null}
            </dl>
              {item.previousAttempts?.length ? <div className="mt-5 border-t border-slate-200 pt-4">
                <h4 className="text-sm font-semibold text-slate-900">Previous attempts</h4>
                <ol className="mt-3 space-y-3">
                  {item.previousAttempts.map(attempt => <li key={attempt.id} className="rounded-lg bg-slate-50 p-3">
                    <dl className="grid gap-2 sm:grid-cols-2">
                      <Detail label="Status" value={<span className="capitalize">{attempt.status.replace(/_/g, ' ')}</span>} />
                      <Detail label={attempt.processedAt ? 'Processed' : 'Last updated'} value={dateLabel(attempt.processedAt ?? attempt.updatedAt)} />
                      {attempt.lastError ? <div className="sm:col-span-2"><Detail label="Reason" value={attempt.lastError} /></div> : null}
                      <div className="sm:col-span-2"><Detail label="Queue reference" value={attempt.id} mono /></div>
                    </dl>
                  </li>)}
                </ol>
              </div> : null}
            </Section>
            <Section title="Contact and address"><dl className="grid gap-4 sm:grid-cols-2">
              <Detail label="Email" value={payment.email || original.email} />
              <Detail label="Phone number" value={payment.phoneNumber || original.phoneNumber} />
              <div className="sm:col-span-2"><Detail label="Address" value={[address.plotNo, address.streetName, address.town, payment.countryOfOrigin || original.countryOfOrigin].filter(Boolean).join(', ')} /></div>
              <Detail label="TPIN" value={payment.tpin || payment.tpIn || original.tpin} mono />
            </dl></Section>
        </div>
        <Section id={`${headingId}-payment`} title="Saved payment"><div className="space-y-3"><SavedFields value={savedPayment} /></div></Section>
        <Section id={`${headingId}-response`} title="Bank response"><div className="space-y-3"><SavedFields value={savedResponse} /></div></Section>
        <Section id={`${headingId}-queue`} title="Queue metadata"><div className="space-y-3"><SavedFields value={{ queueId, ...metadata }} /></div></Section>
      </div>

      <footer className="flex shrink-0 flex-col gap-3 border-t border-slate-200 bg-white px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-8">
        <p className="text-xs text-slate-500">Overview times use Africa/Johannesburg (UTC+2).</p>
        <button type="button" onClick={onClose} className="rounded-xl bg-slate-900 px-6 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-600">Done</button>
      </footer>
    </div>
  </dialog>;
}
