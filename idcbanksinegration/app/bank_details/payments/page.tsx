'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { paymentErrors } from '../../../../shared/zicb-h2h';
import { useAdaptiveQueuePolling } from '@/app/lib/useAdaptiveQueuePolling';
import { motion, AnimatePresence } from 'framer-motion';
import TransactionHealth from '@/app/components/TransactionHealth';
import { bankResponseReferences } from '@/app/lib/bankResponseDetails';
import { usePortalUser } from '@/app/lib/usePortalUser';
import { PERMISSIONS } from '@/app/lib/permissions';
import type { PaymentsResponse, BankCode } from '@/app/models/dtos';
import { sourceAccountsForBank, sourceSelectionError } from '@/app/lib/sourceAccountSelection';
import type { BankQueueItem } from '@/app/lib/bankQueue';
import { BANK_CODES } from '@/app/lib/enabledBanks';
import Pagination from '@/app/components/Pagination';
import { formatAmount } from '@/app/lib/formatAmount';
import { buildIzbPayload, buildZanacoPayload, buildZicbPayload, validateZanacoPaymentSelection } from '@/app/lib/banks/payloadBuilders';

const TRANSACTION_TYPES: PaymentsResponse['transactionType'][] = ['RTGS', 'DDACCT', 'INT'];
const BANK_TRANSACTION_TYPES: Record<BankCode, PaymentsResponse['transactionType'][]> = {
  IZB: [],
  ZANACO: [],
  ZICB: ['RTGS', 'DDACCT', 'INT'],
};
const BANKS_WITH_BULK_UPLOAD = new Set<BankCode>();
const ACTIVE_POST_STATUSES = new Set(['awaiting_approval', 'approval_rejected', 'approval_returned', 'queued', 'processing', 'success', 'pulled', 'submitting', 'accepted', 'unknown', 'paid', 'rejected', 'needs_review']);
const preventsPosting = (status: string, bank: string) => ACTIVE_POST_STATUSES.has(status) || bank === 'ZICB';
const IZB_DDACC_LIMIT = 500000;
const IZB_RULE_HELP = [
  'INT: internal transfer to an Indo Zambia Bank beneficiary account.',
  'DDACC: other commercial banks from ZMW 1 to ZMW 500,000.',
  'RTGS: other commercial banks from ZMW 500,001 and above.',
];

function postKey(paymentId: string, bankCode: string) {
  return `${paymentId}:${bankCode}`;
}

type QueueStatus = BankQueueItem['status'] | 'pulled';

type PostedPaymentRecord = {
  bankCode: BankCode;
  queueId: string;
  status: QueueStatus;
  lastError?: string;
  response?: unknown;
};

type QueueStatusRecord = {
  queueId: string;
  status: QueueStatus;
  lastError?: string;
  response?: unknown;
};

interface EnrichedPayment extends PaymentsResponse {
  vendorName?: string;
  bank: any;
  entries: any;
  paymentId: string;
  bankDetailsFound: boolean;
  missingBankFields?: string[];
  bankDetailsStatus?: 'complete' | 'incomplete';
}

interface ValidationResult {
  valid: boolean;
  errors: string[];
}

interface ProcessedTransactionRecord {
  transactionId: string;
  bankCode: string;
  description: string;
  noEntries: number;
  creditAmount: number;
  debitAmount: number;
  statusCode: number;
  statusMessage?: string;
  processedDate: string;
  createdAt: string;
  updatedAt: string;
}

type BankValidationRule = {
  required: Array<keyof PaymentsResponse>;
  transactionTypeRules?: Partial<Record<PaymentsResponse['transactionType'], Array<keyof PaymentsResponse>>>;
  customValidators?: Array<(payment: EnrichedPayment) => string | null>;
};

const ZICB_FIELD_LABELS: Record<string, string> = {
  userName: 'ZICB user name',
  customerId: 'customer/vendor ID',
  ipAddress: 'sender IP address',
  srcAcc: 'source account',
  destAcc: 'beneficiary account',
  destCurrency: 'beneficiary currency',
  srcCurrency: 'source currency',
  payCurrency: 'payment currency',
  transferTyp: 'transfer type',
  destBranch: 'beneficiary branch',
  srcBranch: 'source branch',
  bankName: 'beneficiary bank name',
  sortCode: 'bank sort code',
  remarks: 'payment remarks',
  payDate: 'payment date',
  beneName: 'beneficiary name',
  senderName: 'sender name',
  senderAddress1: 'sender street address',
  senderAddress2: 'sender town/area',
  senderAddress3: 'sender plot or additional address',
};

function formatZicbValidationIssue(issue: unknown) {
  const message = String(issue ?? '').trim();
  const match = message.match(/^request\.([A-Za-z0-9_]+)\s+(.*)$/);
  if (!match) return message;
  const label = ZICB_FIELD_LABELS[match[1]] || match[1];
  return `${label.charAt(0).toUpperCase()}${label.slice(1)} ${match[2]}.`;
}

const BANK_VALIDATION_CONFIG: Record<BankCode, BankValidationRule> = {
  IZB: {
    required: [
      'accountNumber',
      'accountName',
      'branchCode',
      'sortCode',
      'vendorId',
      'amount',
      'currency',
      'transactionReference',
      'transactionDate',
      'transactionType',
      'bankName',
    ],
    transactionTypeRules: {
      RTGS: ['swiftCode', 'transactionDate', 'transactionReference'],
      INT: ['transactionReference', 'transactionDate'],
      DDACCT: ['sortCode', 'branchCode', 'transactionReference'],
    },
  },
  ZANACO: {
    required: [
      'accountNumber',
      'accountName',
      'vendorId',
      'amount',
      'currency',
      'transactionReference',
      'transactionDate',
      'transactionType',
      'bankName',
    ],
    transactionTypeRules: {
      RTGS: ['swiftCode', 'transactionReference'],
      INT: ['transactionReference'],
      TT: ['swiftCode'],
      DDACCT: ['sortCode'],
    },
  },
  ZICB: {
    required: [
      'accountNumber',
      'accountName',
      'branchCode',
      'sortCode',
      'vendorId',
      'amount',
      'currency',
      'transactionReference',
      'transactionDate',
      'transactionType',
      'bankName',
    ],
    transactionTypeRules: {
      RTGS: ['swiftCode', 'transactionReference'],
      INT: ['transactionReference'],
      TT: ['swiftCode', 'transactionDate'],
      DDACCT: ['sortCode', 'transactionReference'],
    },
  },
};

function formatDate(value: string | Date) {
  const date = new Date(value);
  return isNaN(date.getTime()) ? 'N/A' : date.toISOString().slice(0, 10);
}

function formatPayload(
  payment: EnrichedPayment,
  bankCode?: BankCode,
  transactionType?: PaymentsResponse['transactionType'],
  source?: string | null,
) {
  const effectiveType = transactionType ?? payment.transactionType;

  let raw: any = null;

  if (bankCode === 'IZB') {
    const res = buildIzbPayload(payment, effectiveType, source || undefined);
    raw = res?.request ?? res;
  } else if (bankCode === 'ZANACO') {
    const res = buildZanacoPayload(payment, effectiveType, source || undefined);
    raw = res?.request ?? res;
  } else if (bankCode === 'ZICB') {
    const res = buildZicbPayload(payment, effectiveType, source || undefined);
    raw = res?.request ?? res;
  }

  // Normalize payload keys so PayloadView can read common fields
  const merged = {
    ...payment,
    transactionType: effectiveType,
    // prefer explicit bank payload values when present
    amount: raw && raw.amount !== undefined ? Number(raw.amount) : Number(payment.amount ?? 0),
    currency: raw?.payCurrency || raw?.currency || payment.currency || payment.currencyCode || '',
    transactionReference: raw?.transferRef || raw?.transactionReference || payment.transactionReference || '',
    transactionDate: raw?.payDate || payment.transactionDate || formatDate(payment.transactionDate),
    accountName: raw?.accountName || payment.accountName || '',
    accountNumber: raw?.accountNumber || payment.accountNumber || '',
    bankName: raw?.bankName || payment.bankName || raw?.bank || payment.bank || '',
    entries: raw?.entries || payment.entries || [],
    // include other raw fields for debugging/visibility
    _raw: raw,
  };

  return merged;
}

function PayloadView({ payload }: { payload: any }) {
  const p = payload || {};
  const amount = p.amount ?? p.creditAmount ?? p.debitAmount ?? 0;
  const currency = p.currency || p.currencyCode || '';
  const reference = p.transactionReference || p.referenceNo || p.Reference || p.Description || '';
  const vendor = p.vendorId || p.accountName || p.accountNumber || 'N/A';
  const date = p.transactionDate || p.date || p.transactionDate;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-xl border border-slate-100 p-4">
          <p className="text-xs text-slate-500">Reference</p>
          <p className="mt-1 text-sm font-semibold text-slate-900">{reference}</p>
        </div>
        <div className="rounded-xl border border-slate-100 p-4">
          <p className="text-xs text-slate-500">Vendor / Account</p>
          <p className="mt-1 text-sm font-semibold text-slate-900">{vendor}</p>
        </div>
        <div className="rounded-xl border border-slate-100 p-4">
          <p className="text-xs text-slate-500">Amount</p>
          <p className="mt-1 text-sm font-semibold text-slate-900">{Number(amount).toFixed(2)} {currency}</p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-xl border border-slate-100 p-4">
          <p className="text-xs text-slate-500">Transaction Type</p>
          <p className="mt-1 text-sm text-slate-900">{p.transactionType || p.type || 'N/A'}</p>
        </div>
        <div className="rounded-xl border border-slate-100 p-4">
          <p className="text-xs text-slate-500">Bank</p>
          <p className="mt-1 text-sm text-slate-900">{p.bankName || p.bankCode || 'N/A'}</p>
        </div>
        <div className="rounded-xl border border-slate-100 p-4">
          <p className="text-xs text-slate-500">Transaction Date</p>
          <p className="mt-1 text-sm text-slate-900">{date ? new Date(date).toLocaleString() : 'N/A'}</p>
        </div>
      </div>

      {Array.isArray(p.entries) && p.entries.length > 0 ? (
        <div className="rounded-xl border border-slate-100 p-4">
          <p className="text-xs text-slate-500">Entries</p>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="text-slate-500 text-xs">
                  <th className="px-2 py-2">#</th>
                  <th className="px-2 py-2">Reference</th>
                  <th className="px-2 py-2">Customer</th>
                  <th className="px-2 py-2">Amount</th>
                  <th className="px-2 py-2">Currency</th>
                </tr>
              </thead>
              <tbody>
                {p.entries.map((e: any, idx: number) => (
                  <tr key={idx} className="border-t border-slate-100">
                    <td className="px-2 py-2 text-slate-700">{e.entryNo ?? idx + 1}</td>
                    <td className="px-2 py-2 text-slate-700">{e.referenceNo || e.reference || '—'}</td>
                    <td className="px-2 py-2 text-slate-700">{e.customerNo || e.customer || '—'}</td>
                    <td className="px-2 py-2 text-slate-700">{Number(e.amount || 0).toFixed(2)}</td>
                    <td className="px-2 py-2 text-slate-700">{e.currency || currency || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {p.entries.map((e: any, idx: number) => (
            Array.isArray(e.details) && e.details.length > 0 ? (
              <div key={`d-${idx}`} className="mt-3">
                <p className="text-xs text-slate-500">Details for entry {e.entryNo ?? idx + 1}</p>
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="text-slate-500 text-xs">
                        <th className="px-2 py-2">Detail #</th>
                        <th className="px-2 py-2">Account</th>
                        <th className="px-2 py-2">Description</th>
                        <th className="px-2 py-2">Dr/Cr</th>
                        <th className="px-2 py-2">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {e.details.map((d: any, j: number) => (
                        <tr key={j} className="border-t border-slate-100">
                          <td className="px-2 py-2 text-slate-700">{d.detailNo ?? j + 1}</td>
                          <td className="px-2 py-2 text-slate-700">{d.accountId || d.account || '—'}</td>
                          <td className="px-2 py-2 text-slate-700">{d.entryDescription || d.description || '—'}</td>
                          <td className="px-2 py-2 text-slate-700">{d.DrCr || d.drcr || '—'}</td>
                          <td className="px-2 py-2 text-slate-700">{Number(d.amount || 0).toFixed(2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-slate-100 p-4">
          <p className="text-sm text-slate-700">No structured entries available to preview.</p>
        </div>
      )}
    </div>
  );
}

function isTransactionTypeAllowed(payment: EnrichedPayment, bankCode?: BankCode | '', transactionType?: PaymentsResponse['transactionType']) {
  if (!bankCode || !transactionType) return true;
  return BANK_TRANSACTION_TYPES[bankCode]?.includes(transactionType) ?? false;
}

function getEffectiveTransactionType(payment: EnrichedPayment, transactionOverrides: Record<string, PaymentsResponse['transactionType']>) {
  return transactionOverrides[payment.paymentId] ?? payment.transactionType;
}

function isIndoZambiaBeneficiary(payment: EnrichedPayment) {
  const bankName = String(payment.bankName || '').trim().toLowerCase();
  return bankName.includes('indo zambia') || bankName === 'izb' || bankName.includes('indo-zambia');
}

function transactionTypeLabel(bankCode: BankCode | '', type: PaymentsResponse['transactionType']) {
  if (bankCode === 'IZB' && type === 'DDACCT') return 'DDACC';
  if (bankCode === 'ZANACO' && type === 'TT') return 'SWIFT';
  return type;
}

function getZmwEquivalent(payment: EnrichedPayment) {
  const currency = String(payment.currency || payment.currencyCode || '').toUpperCase();
  if (currency === 'ZMW') return Number(payment.amount ?? 0);
  const amountZmw = Number(payment.amountZmw);
  return Number.isFinite(amountZmw) && amountZmw > 0 ? amountZmw : null;
}

function validatePayment(payment: EnrichedPayment, bankCode: BankCode, transactionType: PaymentsResponse['transactionType'], h2h = false, scale = 2): ValidationResult {
  if (bankCode === 'ZICB' && h2h) {
    const errors = paymentErrors({ ...payment, transactionType }, scale);
    if (!payment.bankDetailsFound) errors.push('Vendor bank details are not available for this payment');
    return { valid: errors.length === 0, errors };
  }
  const errors: string[] = [];
  const rule = BANK_VALIDATION_CONFIG[bankCode];
  const amount = Number(payment.amount ?? 0);

  rule.required.forEach((field: keyof PaymentsResponse) => {
    const value = (payment as any)[field];
    if (value === undefined || value === null || String(value).trim() === '') {
      errors.push(`Missing required ${field} for ${bankCode}`);
    }
  });

  const transactionSpecific = rule.transactionTypeRules?.[transactionType];
  if (transactionSpecific) {
    transactionSpecific.forEach((field: keyof PaymentsResponse) => {
      const value = (payment as any)[field];
      if (value === undefined || value === null || String(value).trim() === '') {
        errors.push(`Missing ${field} for ${bankCode} ${transactionType} payment`);
      }
    });
  }

  const currency = String(payment.currency || payment.currencyCode || '').toUpperCase();
  const isForex = currency === 'USD' || currency === 'ZAR';

  if ((bankCode === 'IZB' && transactionType === 'RTGS') || (bankCode !== 'IZB' && transactionType === 'INT')) {
    if (!payment.swiftCode || !String(payment.swiftCode).trim()) {
      errors.push('SWIFT code is required for RTGS and International payments.');
    }
    if (!payment.physicalAddress?.streetName?.trim() || !payment.physicalAddress?.town?.trim() || !payment.physicalAddress?.plotNo?.trim()) {
      errors.push('Physical address (Plot no, Street name, Town) is required for IZB RTGS and International payments.');
    }
    if (!payment.countryOfOrigin || !String(payment.countryOfOrigin).trim()) {
      errors.push('Recipient country is required for IZB RTGS and International payments.');
    }
  }

  if (transactionType === 'DDACCT') {
    if (!payment.sortCode || !String(payment.sortCode).trim()) {
      errors.push('Sort code is required for DDACC payments.');
    }
  }

  if (bankCode === 'IZB') {
    const zmwEquivalent = getZmwEquivalent(payment);
    if (currency !== 'ZMW' && zmwEquivalent === null) {
      errors.push(`Sage exchange rate is required to validate IZB ${currency} payments against ZMW thresholds.`);
    }
    if (transactionType === 'DDACCT' && (zmwEquivalent === null || zmwEquivalent < 1 || zmwEquivalent > IZB_DDACC_LIMIT)) {
      errors.push('IZB DDACC is only allowed for other commercial bank payments from ZMW 1 to ZMW 500,000 equivalent.');
    }
    if (transactionType === 'RTGS' && (zmwEquivalent === null || zmwEquivalent < IZB_DDACC_LIMIT + 1)) {
      errors.push('IZB RTGS is only allowed for other commercial bank payments from ZMW 500,001 equivalent and above.');
    }
    if (transactionType === 'INT' && !isIndoZambiaBeneficiary(payment)) {
      errors.push('IZB INT is only allowed when the beneficiary account is held at Indo Zambia Bank.');
    }
    if ((transactionType === 'DDACCT' || transactionType === 'RTGS') && isIndoZambiaBeneficiary(payment)) {
      errors.push('Use IZB INT for beneficiary accounts held at Indo Zambia Bank.');
    }
  }

  if (bankCode === 'ZANACO' && transactionType === 'TT') {
    if (!(payment as any).tpin && !(payment as any).tpIn) {
      errors.push('Add the vendor TPIN in Vendor bank details, then fetch payments again for Zanaco SWIFT.');
    }
    if (!(payment as any).purposeCode) {
      errors.push('Add the Zanaco SWIFT purpose code in Vendor bank details, then fetch payments again.');
    }
    if (!(payment as any).sectorCode) {
      errors.push('Add the Zanaco SWIFT sector code in Vendor bank details, then fetch payments again.');
    }
  }

  if (isForex) {
    if (!payment.physicalAddress?.streetName?.trim() || !payment.physicalAddress?.town?.trim() || !payment.physicalAddress?.plotNo?.trim()) {
      errors.push('For forex payments (USD, ZAR), beneficiary address information is required: Plot no, Street name, and Town.');
    }
    if (!payment.countryOfOrigin || !String(payment.countryOfOrigin).trim()) {
      errors.push('Recipient country is required for forex payments.');
    }
  }

  rule.customValidators?.forEach((validator) => {
    const error = validator(payment);
    if (error) {
      errors.push(error);
    }
  });

  if (!payment.bankDetailsFound) {
    errors.push('Vendor bank details are not available for this payment');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export default function PaymentQueueDashboard() {
  const { hasPermission } = usePortalUser();
  const canPost = hasPermission(PERMISSIONS.PAYMENTS_POST);
  const [startDate, setStartDate] = useState(() => {
    const date = new Date();
    date.setDate(date.getDate() - 7);
    return date.toISOString().slice(0, 10);
  });
  const [endDate, setEndDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [payments, setPayments] = useState<EnrichedPayment[]>([]);
  const [selectedQueues, setSelectedQueues] = useState<Record<string, BankCode | ''>>({});
  const [transactionOverrides, setTransactionOverrides] = useState<Record<string, PaymentsResponse['transactionType']>>({});
  const [selectedPaymentIds, setSelectedPaymentIds] = useState<Record<string, boolean>>({});
  const [bulkBank, setBulkBank] = useState<BankCode | ''>('');
  const [bulkTransactionType, setBulkTransactionType] = useState<PaymentsResponse['transactionType'] | ''>('');
  const [bulkSource, setBulkSource] = useState('');
  const [bulkSubmitting, setBulkSubmitting] = useState(false);
  const [queueStatuses, setQueueStatuses] = useState<Record<string, QueueStatusRecord>>({});
  const [postedPayments, setPostedPayments] = useState<Record<string, PostedPaymentRecord>>({});
  const [bankQueueItems, setBankQueueItems] = useState<BankQueueItem[]>([]);
  const [h2hConfig, setH2hConfig] = useState<{ enabled: boolean; profiles: Record<string, { amountScale: number }> }>({ enabled: false, profiles: {} });
  useEffect(() => {
    let active = true;
    fetch('/api/v1/zicb/h2h/config').then(r => r.ok ? r.json() : null).then(data => { if (active && data) setH2hConfig(data); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const [sourceBanks, setSourceBanks] = useState<Array<any>>([]);
  const [selectedSources, setSelectedSources] = useState<Record<string, string>>({});
  const [selectedBankTab, setSelectedBankTab] = useState<BankCode | 'ALL'>('ALL');
  const [queueLoading, setQueueLoading] = useState(false);
  const [validationResults, setValidationResults] = useState<Record<string, ValidationResult>>({});
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [submissionErrors, setSubmissionErrors] = useState<Record<string, string>>({});
  const [submittingPayments, setSubmittingPayments] = useState<Record<string, boolean>>({});
  const [previewPaymentId, setPreviewPaymentId] = useState<string | null>(null);
  const [processedTransactions, setProcessedTransactions] = useState<ProcessedTransactionRecord[]>([]);
  const [processedLoading, setProcessedLoading] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [paymentSearch, setPaymentSearch] = useState('');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState<'all' | 'processed' | 'unprocessed'>('all');
  const searchTerm = paymentSearch.trim().toLowerCase();

  const previewPayment = useMemo(
    () => payments.find((row) => row.paymentId === previewPaymentId) ?? null,
    [previewPaymentId, payments],
  );

  const visiblePayments = useMemo(() => {
    const normalizedAmount = searchTerm.replace(/[,\s]/g, '');
    const amount = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalizedAmount) ? Number(normalizedAmount) : null;
    return payments.filter(payment => {
      const posted = postedPayments[payment.paymentId];
      const isProcessed = posted?.status === 'success' || posted?.status === 'paid';
      if (paymentStatusFilter === 'processed' && !isProcessed) return false;
      if (paymentStatusFilter === 'unprocessed' && isProcessed) return false;
      if (!searchTerm) return true;

      return Number(payment.amount) === amount || [
        payment.vendorId,
        payment.vendorName,
        payment.accountName,
        payment.remarks,
        payment.bankName,
        posted?.bankCode,
        payment.transactionId,
        payment.transactionReference,
        payment.paymentId,
        payment.accountNumber,
        formatAmount(payment.amount, payment.currency),
      ].some(value => String(value ?? '').toLowerCase().includes(searchTerm));
    });
  }, [payments, postedPayments, paymentStatusFilter, searchTerm]);
  const totalPages = Math.max(1, Math.ceil(visiblePayments.length / pageSize));
  const effectivePage = Math.min(currentPage, totalPages);
  const pagedPayments = visiblePayments.slice((effectivePage - 1) * pageSize, effectivePage * pageSize);
  const selectablePagePayments = pagedPayments.filter((payment) => {
    const posted = postedPayments[payment.paymentId];
    return !posted || !preventsPosting(posted.status, posted.bankCode);
  });
  const filteredQueueItems = selectedBankTab === 'ALL'
    ? bankQueueItems
    : bankQueueItems.filter((item) => item.bankCode === selectedBankTab);
  const selectedPayments = useMemo(
    () => visiblePayments.filter((payment) => selectedPaymentIds[payment.paymentId]),
    [visiblePayments, selectedPaymentIds],
  );
  const bulkAllowedTypes = bulkBank ? BANK_TRANSACTION_TYPES[bulkBank] : TRANSACTION_TYPES;

  const syncPostedStatusesFromQueueItems = (items: BankQueueItem[]) => {
    const postedByPayment: Record<string, PostedPaymentRecord> = {};

    setQueueStatuses((prev) => {
      const next = { ...prev };
      for (const item of [...items].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
        if (!item.paymentId || !item.bankCode || !preventsPosting(item.status, item.bankCode)) {
          continue;
        }
        const key = postKey(item.paymentId, item.bankCode);
        next[key] = {
          queueId: item.id,
          status: item.status,
          lastError: item.lastError,
          response: item.response,
        };
        postedByPayment[item.paymentId] = {
          bankCode: item.bankCode,
          queueId: item.id,
          status: item.status,
          lastError: item.lastError,
          response: item.response,
        };
      }
      return next;
    });

    setPostedPayments(postedByPayment);
  };

  const loadQueueItems = useCallback(async (): Promise<BankQueueItem[]> => {
    setQueueLoading(true);
    try {
      const response = await fetch('/api/v1/posted_payments');
      const data = await response.json();
      if (!response.ok || !data?.success) {
        throw new Error(data?.error || 'Could not fetch queue items.');
      }

      const items: BankQueueItem[] = Array.isArray(data.items)
        ? (data.items as BankQueueItem[])
        : [];
      syncPostedStatusesFromQueueItems(items);
      setBankQueueItems(
        selectedBankTab === 'ALL'
          ? items
          : items.filter((item: BankQueueItem) => item.bankCode === selectedBankTab),
      );
      return items;
    } catch (error: any) {
      console.error('Failed to load queue items', error);
      return [];
    } finally {
      setQueueLoading(false);
    }
  }, [selectedBankTab]);

  const { refresh: refreshQueueItems } = useAdaptiveQueuePolling(loadQueueItems, [selectedBankTab]);

  const fetchProcessedTransactions = async () => {
    setProcessedLoading(true);
    try {
      const response = await fetch('/api/v1/processed_transactions');
      const data = await response.json();
      if (!response.ok || !data?.success) {
        throw new Error(data?.error || 'Failed to load processed transactions');
      }
      setProcessedTransactions(Array.isArray(data.items) ? data.items : []);
    } catch (error: any) {
      console.error('Failed to load processed transactions', error);
    } finally {
      setProcessedLoading(false);
    }
  };

  const fetchPayments = async () => {
    setLoading(true);
    setMessage(null);

    try {
      const body = {
        startDate: Number(startDate.replace(/-/g, '')),
        endDate: Number(endDate.replace(/-/g, '')),
      };

      const response = await fetch('/api/v1/payments_by_date', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        let errorMessage = 'Failed to load payments';
        try {
          const error = await response.json();
          errorMessage = error?.error || errorMessage;
        } catch {
          errorMessage = await response.text();
        }
        throw new Error(errorMessage);
      }

      const data = await response.json();
      const rows = (data.data || []).map((payment: any) => ({
        ...payment,
        transactionDate: payment.transactionDate ? new Date(payment.transactionDate).toISOString() : '',
      })) as EnrichedPayment[];

      setPayments(rows);
      setCurrentPage(1);
      setSelectedQueues({});
      setSelectedSources({});
      setTransactionOverrides({});
      setSelectedPaymentIds({});
      setValidationResults({});
      await refreshQueueItems();
      setMessage(`Loaded ${rows.length} payment records.`);
    } catch (error: any) {
      console.error(error);
      setMessage(error?.message || 'Unable to load payments.');
    } finally {
      setLoading(false);
    }
  };

  const fetchSourceBanks = async () => {
    try {
      const res = await fetch('/api/v1/source_banks');
      const data = await res.json();
      if (!res.ok || !data?.success) {
        console.warn('Failed to load source banks', data?.error);
        return;
      }
      setSourceBanks(Array.isArray(data.items) ? data.items : []);
    } catch (err) {
      console.error('Error fetching source banks', err);
    }
  };

  const handleQueueChange = (paymentId: string, value: BankCode | '') => {
    setSelectedQueues((prev) => ({ ...prev, [paymentId]: value }));
    setSelectedSources(prev => ({ ...prev, [paymentId]: '' }));
    setTransactionOverrides(prev => { const next = { ...prev }; delete next[paymentId]; return next; });
    setValidationResults((prev) => {
      const next = { ...prev };
      delete next[paymentId];
      return next;
    });
  };

  const selectedSourceFor = (paymentId: string) => {
    const selected = selectedSources[paymentId];
    if (!selected) return undefined;
    return sourceBanks.find(
      (source: { bank?: string }) =>
        (source.bank || '').toString().toUpperCase() === selected.toString().toUpperCase(),
    );
  };

  const validateZanacoSelection = (
    payment: EnrichedPayment,
    transactionType: PaymentsResponse['transactionType'],
  ): ValidationResult => {
    return validateZanacoPaymentSelection(payment, transactionType, selectedSourceFor(payment.paymentId));
  };

  const togglePaymentSelection = (paymentId: string, checked: boolean) => {
    setSelectedPaymentIds((prev) => ({ ...prev, [paymentId]: checked }));
  };

  const togglePageSelection = (checked: boolean) => {
    setSelectedPaymentIds((prev) => {
      const next = { ...prev };
      for (const payment of selectablePagePayments) {
        next[payment.paymentId] = checked;
      }
      return next;
    });
  };

  const applyBulkSettings = () => {
    if (!selectedPayments.length) {
      setMessage('Select at least one payment first.');
      return;
    }
    if (!bulkBank) {
      setMessage('Choose a bank to apply to the selected payments.');
      return;
    }
    const sourceError = sourceSelectionError(sourceBanks.find(source => source.bank === bulkSource), bulkBank);
    if (sourceError || !bulkTransactionType) {
      setMessage(sourceError || 'Select a transaction type after choosing a source account.');
      return;
    }
    if (!BANK_TRANSACTION_TYPES[bulkBank].includes(bulkTransactionType)) {
      setMessage(`${bulkTransactionType} is not supported for ${bulkBank}.`);
      return;
    }

    setSelectedQueues((prev) => {
      const next = { ...prev };
      for (const payment of selectedPayments) next[payment.paymentId] = bulkBank;
      return next;
    });
    setTransactionOverrides((prev) => {
      const next = { ...prev };
      for (const payment of selectedPayments) next[payment.paymentId] = bulkTransactionType;
      return next;
    });
    if (bulkSource) {
      setSelectedSources((prev) => {
        const next = { ...prev };
        for (const payment of selectedPayments) next[payment.paymentId] = bulkSource;
        return next;
      });
    }
    setValidationResults((prev) => {
      const next = { ...prev };
      for (const payment of selectedPayments) delete next[payment.paymentId];
      return next;
    });
    setMessage(`Applied ${bulkBank} ${transactionTypeLabel(bulkBank, bulkTransactionType)} settings to ${selectedPayments.length} selected payment${selectedPayments.length === 1 ? '' : 's'}.`);
  };

  const handleSourceChange = (paymentId: string, value: string) => {
    setSelectedSources((prev) => ({ ...prev, [paymentId]: value }));
    setTransactionOverrides(prev => { const next = { ...prev }; delete next[paymentId]; return next; });
    setValidationResults((prev) => {
      const next = { ...prev };
      delete next[paymentId];
      return next;
    });
  };

  const validateSelectedPayment = (payment: EnrichedPayment): ValidationResult => {
    const bankCode = selectedQueues[payment.paymentId];
    if (!bankCode) return { valid: false, errors: ['Select a bank before validating this payment.'] };
    const posted = postedPayments[payment.paymentId];
    if (posted && preventsPosting(posted.status, posted.bankCode)) {
      return { valid: false, errors: [`Payment already posted to ${posted.bankCode}.`] };
    }
    const sourceError = sourceSelectionError(selectedSourceFor(payment.paymentId), bankCode);
    if (sourceError) return { valid: false, errors: [sourceError] };
    const effectiveType = transactionOverrides[payment.paymentId];
    if (!effectiveType) return { valid: false, errors: ['Select a transaction type after choosing a source account.'] };
    if (!isTransactionTypeAllowed(payment, bankCode, effectiveType)) {
      return { valid: false, errors: [`${effectiveType} is not supported for ${bankCode}.`] };
    }
    const effectivePayment = { ...payment, transactionType: effectiveType };
    return bankCode === 'ZANACO'
      ? validateZanacoSelection(effectivePayment, effectiveType)
      : validatePayment(effectivePayment, bankCode, effectiveType, h2hConfig.enabled, h2hConfig.profiles[selectedSources[payment.paymentId]]?.amountScale ?? 2);
  };

  const handleValidate = (payment: EnrichedPayment) => {
    const result = validateSelectedPayment(payment);
    setValidationResults(prev => ({ ...prev, [payment.paymentId]: result }));
    setMessage(result.valid ? 'Payload is valid for selected queue.' : `Validation found ${result.errors.length} issue${result.errors.length === 1 ? '' : 's'}: ${result.errors.join('; ')}`);
  };

  const handleBulkValidate = () => {
    if (!selectedPayments.length) {
      setMessage('Select at least one payment to validate.');
      return;
    }
    const results: Record<string, ValidationResult> = {};
    const issues: string[] = [];
    let ready = 0;
    for (const payment of selectedPayments) {
      const result = validateSelectedPayment(payment);
      results[payment.paymentId] = result;
      if (result.valid) ready += 1;
      else issues.push(`${payment.transactionReference || payment.paymentId}: ${result.errors.join('; ')}`);
    }
    setValidationResults(prev => ({ ...prev, ...results }));
    setMessage(`Validated ${selectedPayments.length} selected payments: ${ready} ready, ${issues.length} need attention.`
      + (issues.length ? ` ${issues.slice(0, 3).join(' | ')}${issues.length > 3 ? ` and ${issues.length - 3} more. See each payment's validation details.` : ''}` : ''));
  };

  const handlePush = async (payment: EnrichedPayment) => {
    if (!canPost) return;
    if (submittingPayments[payment.paymentId]) return;
    setSubmissionErrors((prev) => ({ ...prev, [payment.paymentId]: '' }));
    const bankCode = selectedQueues[payment.paymentId];
    if (!bankCode) {
      setMessage('Select a target queue before pushing payment.');
      return;
    }

    const existingPost = postedPayments[payment.paymentId];
    if (existingPost && preventsPosting(existingPost.status, existingPost.bankCode)) {
      setMessage(`Payment already posted to ${existingPost.bankCode}. Each payment can only be sent to one bank.`);
      return;
    }

    const sourceError = sourceSelectionError(selectedSourceFor(payment.paymentId), bankCode);
    if (sourceError || !transactionOverrides[payment.paymentId]) {
      setMessage(sourceError || 'Select a transaction type after choosing a source account.');
      return;
    }

    const effectiveType = getEffectiveTransactionType(payment, transactionOverrides);
    const effectivePayment = { ...payment, transactionType: effectiveType };
    const validation = bankCode === 'ZANACO'
      ? validateZanacoSelection(effectivePayment, effectiveType)
      : validatePayment(effectivePayment, bankCode, effectiveType, h2hConfig.enabled, h2hConfig.profiles[selectedSources[payment.paymentId]]?.amountScale ?? 2);
    if (!validation.valid) {
      setValidationResults((prev) => ({ ...prev, [payment.paymentId]: validation }));
      setMessage(`Payment cannot be submitted: ${validation.errors.join('; ')}`);
      return;
    }

    setSubmittingPayments((prev) => ({ ...prev, [payment.paymentId]: true }));
    try {
      const payload = effectivePayment;
      const response = await fetch('/api/v1/posted_payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bankCode, payment: payload, sourceBank: selectedSources[payment.paymentId] || null }),
      });

      const result = await response.json();
      if (response.status === 409 && result?.alreadyPosted) {
        const postedBankCode = (result.postedBankCode || bankCode) as BankCode;
        const statusKey = postKey(payment.paymentId, postedBankCode);
        const postedRecord: PostedPaymentRecord = {
          bankCode: postedBankCode,
          queueId: String(result.queueId || ''),
          status: (result.existingStatus as QueueStatus | undefined) || 'queued',
        };
        setPostedPayments((prev) => ({ ...prev, [payment.paymentId]: postedRecord }));
        setQueueStatuses((prev) => ({
          ...prev,
          [statusKey]: {
            queueId: postedRecord.queueId,
            status: postedRecord.status,
            lastError: undefined,
          },
        }));
        setSelectedQueues((prev) => ({ ...prev, [payment.paymentId]: postedBankCode }));
        setMessage(result?.error || 'Payment has already been posted.');
        return;
      }

      if (!response.ok || !result.success) {
        const validationErrors = Array.isArray(result?.validationErrors)
          ? result.validationErrors.map((issue: unknown) => bankCode === 'ZICB' ? formatZicbValidationIssue(issue) : String(issue))
          : [];
        if (validationErrors.length) {
          setValidationResults((prev) => ({
            ...prev,
            [payment.paymentId]: { valid: false, errors: validationErrors },
          }));
          throw new Error(`${bankCode} transfer cannot be submitted: ${validationErrors.join(' ')}`);
        }
        throw new Error(result?.error || 'The payment could not be submitted to the selected bank queue.');
      }

      const queueId = String(result.queueId || '');
      const queueItem = result.item;
      const status = (result.status ?? 'awaiting_approval') as QueueStatus;
      const statusKey = postKey(payment.paymentId, bankCode);
      const postedRecord: PostedPaymentRecord = {
        bankCode,
        queueId,
        status,
        response: queueItem?.response,
      };
      setPostedPayments((prev) => ({ ...prev, [payment.paymentId]: postedRecord }));
      setQueueStatuses((prev) => ({
        ...prev,
        [statusKey]: {
          queueId,
          status,
          lastError: undefined,
          response: queueItem?.response,
        },
      }));

      if (queueItem) {
        setBankQueueItems((prev) => [queueItem, ...prev.filter((item) => item.id !== queueItem.id)]);
      }

      void refreshQueueItems();
      setMessage('Payment submitted for approval.');
    } catch (error: any) {
      const reason = error?.message || 'Failed to push payment.';
      setMessage(reason);
      setSubmissionErrors((prev) => ({ ...prev, [payment.paymentId]: reason }));
    } finally {
      setSubmittingPayments((prev) => ({ ...prev, [payment.paymentId]: false }));
    }
  };

  const handleBulkPush = async () => {
    if (!canPost) return;
    if (!selectedPayments.length) {
      setMessage('Select at least one payment to send.');
      return;
    }

    const groups = new Map<string, {
      bankCode: BankCode;
      transactionType: PaymentsResponse['transactionType'];
      sourceBank: string | null;
      payments: EnrichedPayment[];
    }>();
    const nextValidationResults: Record<string, ValidationResult> = {};
    const validationErrors: string[] = [];

    for (const payment of selectedPayments) {
      const bankCode = selectedQueues[payment.paymentId];
      if (!bankCode) {
        validationErrors.push(`${payment.transactionReference || payment.paymentId}: target bank is missing`);
        continue;
      }

      const existingPost = postedPayments[payment.paymentId];
      if (existingPost && preventsPosting(existingPost.status, existingPost.bankCode)) {
        validationErrors.push(`${payment.transactionReference || payment.paymentId}: already posted to ${existingPost.bankCode}`);
        continue;
      }

      const sourceError = sourceSelectionError(selectedSourceFor(payment.paymentId), bankCode);
      if (sourceError || !transactionOverrides[payment.paymentId]) {
        validationErrors.push(`${payment.transactionReference || payment.paymentId}: ${sourceError || 'select a transaction type'}`);
        continue;
      }

      const transactionType = getEffectiveTransactionType(payment, transactionOverrides);
      if (!isTransactionTypeAllowed(payment, bankCode, transactionType)) {
        validationErrors.push(`${payment.transactionReference || payment.paymentId}: ${transactionType} is not supported for ${bankCode}`);
        continue;
      }

      const effectivePayment = { ...payment, transactionType };
      const validation = bankCode === 'ZANACO'
        ? validateZanacoSelection(effectivePayment, transactionType)
        : validatePayment(effectivePayment, bankCode, transactionType, h2hConfig.enabled, h2hConfig.profiles[selectedSources[payment.paymentId]]?.amountScale ?? 2);
      nextValidationResults[payment.paymentId] = validation;
      if (!validation.valid) {
        validationErrors.push(`${payment.transactionReference || payment.paymentId}: ${validation.errors.join('; ')}`);
        continue;
      }

      const sourceBank = selectedSources[payment.paymentId] || null;
      const zanacoRequest = bankCode === 'ZANACO'
        ? buildZanacoPayload(effectivePayment, transactionType, selectedSourceFor(payment.paymentId)).request
        : undefined;
      const key = `${bankCode}:${transactionType}:${sourceBank || ''}:${zanacoRequest?.ccy || ''}:${zanacoRequest?.valueDate || ''}`;
      const group = groups.get(key) ?? { bankCode, transactionType, sourceBank, payments: [] };
      group.payments.push(effectivePayment);
      groups.set(key, group);
    }

    setValidationResults((prev) => ({ ...prev, ...nextValidationResults }));

    if (validationErrors.length) {
      setMessage(`Cannot send selected payments: ${validationErrors.slice(0, 3).join(' | ')}${validationErrors.length > 3 ? ` and ${validationErrors.length - 3} more` : ''}`);
      return;
    }

    setBulkSubmitting(true);
    let queuedCount = 0;
    let failedCount = 0;
    const submissionErrors: string[] = [];

    try {
      for (const group of groups.values()) {
        const useBulk = BANKS_WITH_BULK_UPLOAD.has(group.bankCode) && group.payments.length > 1;
        const requests = useBulk
          ? [{
              bankCode: group.bankCode,
              transactionType: group.transactionType,
              payments: group.payments,
              sourceBank: group.sourceBank,
            }]
          : group.payments.map((payment) => ({
              bankCode: group.bankCode,
              payment,
              sourceBank: group.sourceBank,
            }));

        for (const body of requests) {
          const requestPayments = 'payments' in body ? body.payments : [body.payment];
          setSubmissionErrors((prev) => {
            const next = { ...prev };
            for (const payment of requestPayments) delete next[payment.paymentId];
            return next;
          });
          const response = await fetch('/api/v1/posted_payments', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const result = await response.json();

          if (!response.ok || !result.success) {
            const affectedCount = 'payments' in body ? body.payments.length : 1;
            const errorText = result?.error || result?.message || `Request failed with status ${response.status}`;
            const validationText = result?.validationByPayment && typeof result.validationByPayment === 'object'
              ? Object.entries(result.validationByPayment as Record<string, string[]>)
                  .map(([paymentId, errors]) => `${paymentId}: ${Array.isArray(errors) ? errors.join('; ') : String(errors)}`)
                  .join(' | ')
              : Array.isArray(result?.validationErrors) ? result.validationErrors.join('; ') : '';

            failedCount += affectedCount;
            submissionErrors.push(validationText ? `${errorText}: ${validationText}` : errorText);
            setSubmissionErrors((prev) => ({
              ...prev,
              ...Object.fromEntries(requestPayments.map((payment) => [
                payment.paymentId,
                validationText ? `${errorText}: ${validationText}` : errorText,
              ])),
            }));
            continue;
          }

          const affectedPaymentIds = Array.isArray(result.paymentIds)
            ? result.paymentIds
            : ['payment' in body ? body.payment.paymentId : undefined].filter(Boolean);
          queuedCount += affectedPaymentIds.length;

          const queueId = String(result.queueId || '');
          const queueStatus = (result.status as QueueStatus | undefined) || 'awaiting_approval';
          for (const paymentId of affectedPaymentIds) {
            const statusKey = postKey(String(paymentId), group.bankCode);
            const postedRecord: PostedPaymentRecord = {
              bankCode: group.bankCode,
              queueId,
              status: queueStatus,
              response: result.item?.response,
            };
            setPostedPayments((prev) => ({ ...prev, [String(paymentId)]: postedRecord }));
            setQueueStatuses((prev) => ({
              ...prev,
              [statusKey]: {
                queueId,
                status: queueStatus,
                lastError: undefined,
                response: result.item?.response,
              },
            }));
          }

          if (result.item) {
            setBankQueueItems((prev) => [result.item, ...prev.filter((item) => item.id !== result.item.id)]);
          }
        }
      }

      setSelectedPaymentIds({});
      void refreshQueueItems();
      const errorSummary = submissionErrors.length
        ? ` ${submissionErrors.slice(0, 2).join(' | ')}${submissionErrors.length > 2 ? ` and ${submissionErrors.length - 2} more` : ''}`
        : '';
      setMessage(`Submitted ${queuedCount} payment${queuedCount === 1 ? '' : 's'}${failedCount ? `; ${failedCount} failed to submit.${errorSummary}` : '.'}`);
    } catch (error: any) {
      setMessage(error?.message || 'Failed to send selected payments.');
    } finally {
      setBulkSubmitting(false);
    }
  };

  useEffect(() => {
    fetchPayments();
    fetchProcessedTransactions();
    fetchSourceBanks();
  }, []);

  return (
    <div className="min-h-screen">
      <div className="rounded-3xl border border-slate-200 bg-white p-8 shadow-sm">
        <div className="flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
          <div>
            <p className="text-[10px] uppercase tracking-[0.28em] text-slate-500">Posted Payments Dashboard</p>
            <h1 className="mt-2 text-3xl font-bold text-slate-900">Payment Queue Control</h1>
            <p className="mt-2 max-w-2xl text-sm text-slate-600">
              Fetch posted Sage payments, enrich each record with vendor bank details, validate queue-specific payloads, and push only when the payload is ready.
            </p>
            <p className="mt-2 text-sm text-slate-600">For existing failed or uncertain instructions, use <a href="/bank_details/payment_queues" className="font-semibold underline">Bank Queue Processing recovery controls</a>.</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-2 text-sm text-slate-600">
              Start date
              <input
                type="date"
                value={startDate}
                onChange={(event) => setStartDate(event.target.value)}
                className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
              />
            </label>
            <label className="space-y-2 text-sm text-slate-600">
              End date
              <input
                type="date"
                value={endDate}
                onChange={(event) => setEndDate(event.target.value)}
                className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
              />
            </label>
            <button
              onClick={fetchPayments}
              disabled={loading}
              className="inline-flex items-center justify-center rounded-2xl bg-slate-900 px-5 py-3 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
            >
              {loading ? 'Loading...' : 'Fetch Payments'}
            </button>
          </div>
        </div>

        {message ? (
          <div role="status" className="mt-6 flex items-start justify-between gap-4 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
            <span>{message}</span>
            <button type="button" onClick={() => setMessage(null)} className="shrink-0 font-semibold">Dismiss</button>
          </div>
        ) : null}

        <div className="mt-6 grid gap-3 border-t border-slate-100 pt-6 lg:grid-cols-3 xl:grid-cols-[1fr_1fr_1fr_auto_auto_auto]">
          <label className="space-y-2 text-sm text-slate-600">
            Bank
            <select
              value={bulkBank}
              onChange={(event) => {
                const nextBank = event.target.value as BankCode | '';
                setBulkBank(nextBank);
                setBulkSource('');
                setBulkTransactionType('');
              }}
              className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
            >
              <option value="">Select bank</option>
              {BANK_CODES.map((code) => (
                <option key={code} value={code}>{code}</option>
              ))}
            </select>
          </label>
          <label className="space-y-2 text-sm text-slate-600">
            Source account
            <select
              value={bulkSource}
              onChange={(event) => { setBulkSource(event.target.value); setBulkTransactionType(''); }}
              disabled={!bulkBank}
              className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
            >
              <option value="">Select source account</option>
              {sourceAccountsForBank(sourceBanks, bulkBank).map((b) => (
                <option key={`${b.bank}-${b.accountNumber || ''}`} value={b.bank}>
                  {b.bank} - {b.name || 'Unnamed'} {b.accountNumber ? `(${b.accountNumber})` : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-2 text-sm text-slate-600">
            Transaction type
            <select
              value={bulkTransactionType}
              onChange={(event) => setBulkTransactionType(event.target.value as PaymentsResponse['transactionType'])}
              disabled={!bulkBank || !bulkSource}
              className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200 disabled:opacity-60"
            >
              <option value="">Select transaction type</option>
              {bulkAllowedTypes.map((type) => (
                <option key={type} value={type}>{transactionTypeLabel(bulkBank, type)}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={applyBulkSettings}
            disabled={!selectedPayments.length || !bulkBank || !bulkSource || !bulkTransactionType}
            className="inline-flex items-center justify-center rounded-2xl border border-slate-200 bg-white px-5 py-3 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
          >
            Apply
          </button>
          <button
            type="button"
            onClick={handleBulkValidate}
            disabled={!selectedPayments.length || loading || bulkSubmitting}
            className="inline-flex items-center justify-center rounded-2xl border border-blue-300 bg-blue-50 px-5 py-3 text-sm font-semibold text-blue-800 transition hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Validate selected ({selectedPayments.length})
          </button>
          <button
            type="button"
            onClick={handleBulkPush}
            disabled={!canPost || !selectedPayments.length || bulkSubmitting}
            className="inline-flex items-center justify-center rounded-2xl bg-emerald-700 px-5 py-3 text-sm font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
          >
            {bulkSubmitting ? 'Sending...' : `Send ${selectedPayments.length || ''}`.trim()}
          </button>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3 text-sm" role="status">
          <span className="font-semibold text-slate-700"><span className="tabular-nums">{selectedPayments.length}</span> selected across all pages</span>
          <button
            type="button"
            onClick={() => setSelectedPaymentIds({})}
            disabled={!selectedPayments.length}
            className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            Clear selection
          </button>
        </div>
        <p className="mt-3 text-xs text-slate-600">Apply bank, source account and transaction type settings first, then validate selected payments across all pages. Validation shows issues on each payment without sending it.</p>
        {bulkBank === 'IZB' ? (
          <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-800">
            <div className="mb-1 font-semibold">IZB transaction type rules</div>
            <ul className="list-disc space-y-1 pl-4">
              {IZB_RULE_HELP.map((rule) => (
                <li key={rule}>{rule}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      <div data-table-card className="mt-8 scroll-mt-20 bg-white rounded-xl shadow-sm border border-slate-200/80 overflow-hidden lg:scroll-mt-4">
        <div className="border-b border-slate-200 px-4 py-4 sm:px-6">
          <label className="block max-w-xl text-sm font-semibold text-slate-700">
            Search payments
            <input type="search" value={paymentSearch} placeholder="Vendor, reference, amount, or bank"
              onChange={event => {
                setPaymentSearch(event.target.value);
                setCurrentPage(1);
                setSelectedPaymentIds({});
              }}
              className="mt-1 block w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-normal focus:outline-2 focus:outline-blue-600" />
          </label>
          <label className="mt-3 block max-w-xs text-sm font-semibold text-slate-700">
            Payment status
            <select
              value={paymentStatusFilter}
              onChange={(event) => {
                const status = event.target.value as typeof paymentStatusFilter;
                setPaymentStatusFilter(status);
                setCurrentPage(1);
                setSelectedPaymentIds({});
              }}
              className="mt-1 block w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-normal"
            >
              <option value="all">All payments</option>
              <option value="processed">Paid or successful</option>
              <option value="unprocessed">Other statuses</option>
            </select>
          </label>
        </div>
        <div data-table-scroll className="max-h-[70vh] overflow-auto">
          <table className="w-full text-left border-collapse">
            <thead className="sticky top-0 z-10 bg-slate-50 shadow-[0_1px_0_0_rgb(226_232_240)]">
              <tr className="bg-slate-50">
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                  <input
                    type="checkbox"
                    checked={selectablePagePayments.length > 0 && selectablePagePayments.every((payment) => selectedPaymentIds[payment.paymentId])}
                    disabled={selectablePagePayments.length === 0}
                    onChange={(event) => togglePageSelection(event.target.checked)}
                    aria-label="Select all on this page"
                    title="Select all on this page"
                    className="h-4 w-4 rounded border-slate-300"
                  />
                </th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Vendor</th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Value</th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Txn type</th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Bank Info</th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Queue</th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Validate / Push</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visiblePayments.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-6 py-16 text-center text-sm font-semibold text-slate-400">
                    {(searchTerm || paymentStatusFilter !== 'all') ? 'No payments match the current filters.' : 'No payment records found for the chosen date range.'}
                  </td>
                </tr>
              ) : (
                pagedPayments.map((payment) => {
                  const validation = validationResults[payment.paymentId];
                  const posted = postedPayments[payment.paymentId];
                  const postedBank = posted?.bankCode;
                  const selectedBank = postedBank || selectedQueues[payment.paymentId] || '';
                  const statusKey = selectedBank ? postKey(payment.paymentId, selectedBank) : '';
                  const queueStatus = posted
                    ? { queueId: posted.queueId, status: posted.status, lastError: posted.lastError, response: posted.response }
                    : statusKey
                      ? queueStatuses[statusKey]
                      : undefined;
                  const selectedType = transactionOverrides[payment.paymentId] ?? payment.transactionType;
                  const isQueued = queueStatus?.status === 'awaiting_approval' || queueStatus?.status === 'queued' || queueStatus?.status === 'processing';
                  const isAlreadyPosted = Boolean(
                    posted && preventsPosting(posted.status, posted.bankCode),
                  );
                  const paymentReference = payment.transactionId || payment.transactionReference || payment.paymentId;
                  const paymentDescription = payment.remarks || 'No description';
                  const paymentCurrency = String(payment.currency || payment.currencyCode || '').toUpperCase();
                  const paymentZmwEquivalent = getZmwEquivalent(payment);

                  return (
                    <tr key={payment.paymentId} className="hover:bg-slate-50/50 transition-colors group">
                      <td className="px-6 py-4 align-top">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedPaymentIds[payment.paymentId])}
                          onChange={(event) => togglePaymentSelection(payment.paymentId, event.target.checked)}
                          disabled={isAlreadyPosted}
                          className="mt-1 h-4 w-4 rounded border-slate-300 disabled:opacity-40"
                        />
                      </td>
                      <td className="px-6 py-4">
                        <div className="inline-flex items-center px-2.5 py-1 rounded-lg text-xs font-bold bg-slate-100 text-slate-700 border border-slate-200/40 uppercase tracking-wide">
                          {payment.vendorId || 'N/A'}
                        </div>
                        <div className="mt-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-400">Reference</div>
                        <div className="mt-1 font-mono text-xs font-semibold text-slate-700">{paymentReference || 'N/A'}</div>
                        <div className="mt-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-400">Description</div>
                        <div className="mt-1 max-w-[240px] whitespace-normal text-xs text-slate-600">{paymentDescription}</div>
                        <div className="text-[11px] text-slate-500 mt-1">Date: {formatDate(payment.transactionDate)}</div>
                      </td>
                      <td className="px-6 py-4 max-w-[220px]">
                        <div className="text-sm font-bold tabular-nums text-slate-800 truncate">{formatAmount(payment.amount, payment.currency)}</div>
                        {paymentCurrency !== 'ZMW' ? (
                          <div className="mt-1 text-xs text-slate-500">
                            ZMW equivalent:{' '}
                            <span className="font-mono font-semibold text-slate-700">
                              {paymentZmwEquivalent === null ? 'missing rate' : formatAmount(paymentZmwEquivalent)}
                            </span>
                          </div>
                        ) : null}
                        <div className="text-xs font-mono text-slate-400 mt-0.5 tracking-tight">{payment.remarks || '—'}</div>
                      </td>
                      <td className="px-6 py-4 text-sm text-slate-700 font-semibold">
                        <span className="inline-flex items-center rounded-full bg-slate-100 px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-700">
                          {transactionTypeLabel(selectedBank, selectedType)}
                        </span>
                      </td>
                      <td className="px-6 py-4">
                        <div className="text-sm text-slate-700 font-semibold">{payment.accountName || 'No bank details'}</div>
                        <div className="text-[11px] text-slate-400 font-medium mt-0.5">
                          Acct: <span className="font-mono text-slate-500 font-semibold">{payment.accountNumber || '—'}</span>
                        </div>
                        <div className="text-[11px] text-slate-400 font-medium mt-0.5">
                          Bank: <span className="font-mono text-slate-500 font-semibold">{payment.bankName || '—'}</span>
                        </div>
                      </td>
                      <td className="px-6 py-4 text-sm text-slate-600">
                        <label className="block text-[10px] font-semibold uppercase tracking-[0.2em] text-slate-400 mb-2">Bank</label>
                        <select
                          value={selectedBank}
                          onChange={(event) => handleQueueChange(payment.paymentId, event.target.value as BankCode)}
                          disabled={isAlreadyPosted}
                          className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          <option value="">Select bank</option>
                          {BANK_CODES.map((code) => (
                            <option key={code} value={code}>{code}</option>
                          ))}
                        </select>
                        <label className="block text-[10px] font-semibold uppercase tracking-[0.2em] text-slate-400 mb-2">Source account</label>
                        <select
                          value={selectedSources[payment.paymentId] || ''}
                          onChange={(event) => handleSourceChange(payment.paymentId, event.target.value)}
                          disabled={!selectedBank || isAlreadyPosted}
                          className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
                        >
                          <option value="">Select source</option>
                          {sourceAccountsForBank(sourceBanks, selectedBank).map((b) => (
                            <option key={`${b.bank}-${b.accountNumber || ''}`} value={b.bank}>
                              {b.bank} — {b.name || 'Unnamed'}
                              {b.accountNumber ? ` (${b.accountNumber})` : ' (no account)'}
                              {b.detailsComplete === false ? ' ⚠' : ''}
                            </option>
                          ))}
                        </select>
                        {selectedBank && sourceAccountsForBank(sourceBanks, selectedBank).length === 0 ? <p className="mt-2 text-xs text-amber-800">No source accounts are assigned to {selectedBank}. Assign a processing bank in <a href="/bank_details/source_accounts" className="underline">Source Accounts</a>.</p> : null}
                        {(() => {
                          const selected = sourceBanks.find(
                            (b: { bank?: string; detailsComplete?: boolean }) =>
                              (b.bank || '').toString().toUpperCase() === (selectedSources[payment.paymentId] || '').toString().toUpperCase(),
                          );
                          if (!selected || selected.detailsComplete !== false) return null;
                          return (
                            <p className="mt-2 text-[11px] text-amber-700">
                              Source account details are incomplete.{' '}
                              <a href="/bank_details/source_accounts" className="font-semibold underline">
                                Add details
                              </a>
                            </p>
                          );
                        })()}

                        <label className="block text-[10px] font-semibold uppercase tracking-[0.2em] text-slate-400 mt-4 mb-2">Transaction type</label>
                        <select
                          value={transactionOverrides[payment.paymentId] || ''}
                          disabled={!selectedBank || !selectedSources[payment.paymentId] || isAlreadyPosted}
                          onChange={(event) => {
                            const selected = event.target.value as PaymentsResponse['transactionType'];
                            setTransactionOverrides((prev) => ({ ...prev, [payment.paymentId]: selected }));
                            setValidationResults((prev) => {
                              const next = { ...prev };
                              delete next[payment.paymentId];
                              return next;
                            });
                          }}
                          className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
                        >
                          <option value="">Select transaction type</option>
                          {(selectedBank ? BANK_TRANSACTION_TYPES[selectedBank] : TRANSACTION_TYPES).map((type) => (
                            <option key={type} value={type}>{transactionTypeLabel(selectedBank, type)}</option>
                          ))}
                        </select>
                        {selectedBank === 'ZANACO' && selectedType === 'TT' ? (
                          <div className="mt-3 space-y-3 rounded-2xl border border-blue-200 bg-blue-50 p-3 text-xs text-slate-700">
                            <p className="font-semibold">SWIFT payment details</p>
                            <p>Requires beneficiary BIC/SWIFT code, physical address, TPIN, purpose code and sector code.</p>
                            <p>These details are loaded from the vendor's saved bank details and Sage. To add or correct them, open <a href="/bank_details" target="_blank" rel="noopener noreferrer" className="font-semibold underline">Vendor bank details</a>, save the record, then fetch payments again.</p>
                            <p>TPIN: {payment.tpin || payment.tpIn || 'Missing'} | Purpose code: {payment.purposeCode || 'Missing'} | Sector code: {payment.sectorCode || 'Missing'}</p>
                            <p>Purpose and sector codes are bank-defined codes. Confirm the saved codes apply to this payment.</p>
                          </div>
                        ) : null}
                        {selectedBank === 'IZB' ? (
                          <div className="mt-3 rounded-2xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                            <div className="mb-1 font-semibold">IZB transaction type rules</div>
                            <ul className="list-disc space-y-1 pl-4">
                              {IZB_RULE_HELP.map((rule) => (
                                <li key={rule}>{rule}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-right">
                        <div className="flex justify-end gap-2 flex-wrap">
                          <button
                            type="button"
                            onClick={() => handleValidate(payment)}
                            className="p-2 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-xl transition-all outline-none"
                          >
                            Validate
                          </button>
                          <button
                            type="button"
                            onClick={() => handlePush(payment)}
                            className="p-2 text-slate-400 hover:text-emerald-700 hover:bg-emerald-50 rounded-xl transition-all outline-none disabled:opacity-40 disabled:cursor-not-allowed"
                            disabled={!canPost || !selectedBank || !validation?.valid || isQueued || isAlreadyPosted || submittingPayments[payment.paymentId] || bulkSubmitting}
                          >
                            {isAlreadyPosted ? 'Posted' : submittingPayments[payment.paymentId] ? 'Submitting...' : 'Push'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setPreviewPaymentId(payment.paymentId)}
                            className="p-2 text-slate-400 hover:text-slate-900 hover:bg-slate-100 rounded-xl transition-all outline-none"
                          >
                            Preview
                          </button>
                        </div>
                        {submissionErrors[payment.paymentId] ? (
                          <div role="alert" className="mt-3 whitespace-normal rounded-2xl border border-rose-200 bg-rose-50 p-3 text-left text-xs text-rose-700">
                            <div className="mb-1 font-semibold">Could not queue payment</div>
                            {submissionErrors[payment.paymentId]}
                          </div>
                        ) : null}
                        {!validation && selectedBank && !isAlreadyPosted ? (
                          <p className="mt-2 whitespace-normal text-xs text-slate-500">Validate this payment to enable Push.</p>
                        ) : null}
                        {validation ? (
                          <div className={`mt-3 rounded-2xl px-3 py-2 text-xs font-semibold ${validation.valid ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                            {validation.valid ? 'Payload valid' : `${validation.errors.length} issues`}
                          </div>
                        ) : null}
                        {queueStatus ? (
                          <div className={`mt-3 rounded-2xl border p-3 text-xs ${isAlreadyPosted ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-slate-200 bg-slate-50 text-slate-700'}`}>
                            <div className="font-semibold mb-1">{isAlreadyPosted ? 'Posted to bank' : 'Queue status'}:</div>
                            <div>Status: <span className="font-semibold">{queueStatus.status}</span></div>
                            {postedBank ? <div className="mt-1">Bank: <span className="font-semibold">{postedBank}</span></div> : null}
                            {postedBank === 'ZICB' ? <div className="mt-2">
                              <span className="font-semibold">Bank references:</span>
                              {bankResponseReferences(bankQueueItems.find(item => item.paymentId === payment.paymentId)?.response).filter(ref => ref.label.startsWith('Bank')).map(ref => <div key={`${ref.label}:${ref.value}`} className="select-all break-all font-mono">{ref.value}</div>)}
                              {!bankResponseReferences(bankQueueItems.find(item => item.paymentId === payment.paymentId)?.response).some(ref => ref.label.startsWith('Bank')) ? <span className="ml-1">Not received</span> : null}
                            </div> : null}
                            <div className="mt-1">Error: <TransactionHealth status={queueStatus.status} error={queueStatus.lastError} /></div>
                          </div>
                        ) : null}
                        {validation && !validation.valid ? (
                          <div className="mt-2 rounded-2xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
                            <div className="font-semibold mb-1">Validation issues:</div>
                            <ul className="list-disc space-y-1 pl-4">
                              {validation?.errors.map((error, index) => (
                                <li key={index}>{error}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <Pagination
          page={effectivePage}
          pageSize={pageSize}
          total={visiblePayments.length}
          itemLabel="payments"
          onPageChange={setCurrentPage}
          onPageSizeChange={(size) => { setPageSize(size); setCurrentPage(1); }}
        />
      </div>

      {/* <div className="mt-8 bg-white rounded-xl shadow-sm border border-slate-200/80 overflow-hidden">
        <div className="flex flex-col gap-4 px-6 py-5 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-xs uppercase tracking-[0.24em] text-slate-500">Processed Transactions</p>
            <h2 className="mt-2 text-lg font-semibold text-slate-900">Receipt Processing History</h2>
          </div>
          <button
            type="button"
            onClick={fetchProcessedTransactions}
            disabled={processedLoading}
            className="inline-flex items-center justify-center rounded-2xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
          >
            {processedLoading ? 'Refreshing...' : 'Refresh History'}
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200/60">
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Transaction</th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Bank</th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Status</th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Amounts</th>
                <th className="px-6 py-4 text-[10px] font-bold text-slate-400 uppercase tracking-widest">Processed</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {processedTransactions.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-16 text-center text-sm font-semibold text-slate-400">
                    {processedLoading ? 'Loading processed transactions...' : 'No processed transactions found.'}
                  </td>
                </tr>
              ) : (
                processedTransactions.slice(0, 25).map((transaction) => (
                  <tr key={transaction.transactionId} className="hover:bg-slate-50/50 transition-colors">
                    <td className="px-6 py-4 text-sm font-semibold text-slate-800">{transaction.transactionId}</td>
                    <td className="px-6 py-4 text-sm text-slate-600">{transaction.bankCode}</td>
                    <td className="px-6 py-4 text-sm text-slate-600">{transaction.statusCode === 200 ? 'Success' : 'Failed'}</td>
                    <td className="px-6 py-4 text-sm text-slate-600">{transaction.creditAmount.toFixed(2)} / {transaction.debitAmount.toFixed(2)}</td>
                    <td className="px-6 py-4 text-sm text-slate-600">{new Date(transaction.processedDate).toLocaleString()}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <div className="px-6 py-4 text-xs text-slate-500">Showing latest {Math.min(processedTransactions.length, 25)} processed receipts.</div>
      </div> */}

      {previewPayment ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4">
          <div className="w-full max-w-4xl overflow-hidden rounded-3xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h2 className="text-lg font-semibold text-slate-900">Bank Payload Preview</h2>
                <p className="text-sm text-slate-500">Review the normalized payment payload before queue push.</p>
                <p className="text-xs text-slate-400 mt-1">
                  Bank: {selectedQueues[previewPayment.paymentId] || 'None selected'} • Type: {transactionTypeLabel(selectedQueues[previewPayment.paymentId] || '', transactionOverrides[previewPayment.paymentId] ?? previewPayment.transactionType)}
                </p>
                {!selectedQueues[previewPayment.paymentId] ? (
                  <p className="text-xs text-amber-400 mt-2">
                    Select a target queue to preview the bank-specific payload and ensure the selected transaction type is applied.
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setPreviewPaymentId(null)}
                className="rounded-full bg-slate-100 p-2 text-slate-500 hover:bg-slate-200"
              >
                ✕
              </button>
            </div>
            <div className="max-h-[80vh] overflow-y-auto p-6">
              {/* User-friendly payload preview */}
              <div className="rounded-2xl border border-slate-200 bg-white p-6 text-sm text-slate-900">
                <PayloadView payload={formatPayload(
                  previewPayment,
                  selectedQueues[previewPayment.paymentId] || undefined,
                  transactionOverrides[previewPayment.paymentId] ?? previewPayment.transactionType,
                  sourceBanks.find((s:any) => (s.bank || '').toString().toUpperCase() === (selectedSources[previewPayment.paymentId] || '').toString().toUpperCase()) || undefined,
                )} />
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
