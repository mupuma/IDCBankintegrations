import { createHash, randomUUID } from 'node:crypto';
import { Op, Transaction } from 'sequelize';
import { connectDatabase, getSequelize } from '../db';
import { PaymentQueueRequest } from '@/app/models/internal/PaymentQueueRequest';
import { ZicbH2hPayment, ZicbH2hEvent, PaymentDispatchReservation, ZicbPrcnSequence } from '@/app/models/internal/ZicbH2hPayment';
import { buildBatch, channelFor, mergeOutcome, callbackErrors, type Batch, type Channel, type State, type Outcome } from '../../../../shared/zicb-h2h';
import { sourceProfile, reconcileDelay } from './config';
import { findExistingPaymentPost } from '../paymentPostGuard';
import { currentDayMask, nextDispatchAt, bankDate } from '../paymentDispatchSchedule';
import { processedAtWrite } from '../paymentProcessedAt';

export type LedgerDocument = {
  dispatchWeekdays?: number;
  outcomeRecordedAt?: string; outcomeRecordedStatus?: string;
  bankReport?: Outcome; bankCallback?: unknown;
  callbackCheck?: 'pending' | 'claimed';
  payment: any; batch: Batch; profileId: string; sourceBank: string; amountScale: number;
  accounting: 'not_required' | 'pending' | 'processing' | 'retry' | 'posted' | 'needs_review';
  accountingId: string; cashbookAccount?: string; accountingAttempts: number;
  submissionAttempts: number; submittedAt?: string; bankRef?: string; rawStatus?: string;
  error?: string; accountingError?: string; lastAction?: 'submit' | 'reconcile' | 'accounting';
  notSent?: boolean; notSentReason?: 'authentication' | 'lookup' | 'validation'; confirmedRejected?: boolean; recoveryCheck?: boolean; recoveryOf?: string;
};
export function documentOf(row: ZicbH2hPayment): LedgerDocument { return JSON.parse(row.document); }
function recordOutcomeDate(row: ZicbH2hPayment, doc: LedgerDocument) {
  if (['paid', 'failed', 'rejected', 'needs_review'].includes(row.state)
    && (!doc.outcomeRecordedAt || doc.outcomeRecordedStatus !== row.state)) {
    doc.outcomeRecordedAt = new Date().toISOString();
    doc.outcomeRecordedStatus = row.state;
  }
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function accountingFailure(error: unknown) {
  const value = error as { name?: string; message?: string; original?: { code?: string; number?: number; message?: string }; parent?: { code?: string; number?: number; message?: string } } | null;
  const database = value?.original || value?.parent;
  const { redact } = require('../../../../shared/http-logging');
  let message = String(database?.message || value?.message || 'Unknown accounting failure');
  // Database errors can echo SQL literals. Keep the diagnostic without values,
  // connection credentials, raw SQL, bind parameters or complete error objects.
  for (const [key, secret] of Object.entries(process.env)) {
    if (/password|secret|token|key/i.test(key) && secret && secret.length >= 4) message = message.split(secret).join('[REDACTED]');
  }
  message = redact(message.replace(/'(?:''|[^'])*'/g, "'[REDACTED]'"));
  return { errorName: String(value?.name || 'Error').slice(0, 80),
    databaseCode: String(database?.code || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 80),
    databaseNumber: typeof database?.number === 'number' ? database.number : undefined,
    message: message.slice(0, 600) };
}
async function nextPrcn(transaction: Transaction): Promise<string> {
  const prefix = process.env.ZICB_H2H_PRCN_PREFIX?.trim().toUpperCase() || 'IDC';
  if (!/^[A-Z0-9]{1,12}$/.test(prefix)) {
    throw new LedgerError('ZICB_H2H_PRCN_PREFIX must contain 1 to 12 letters or digits');
  }
  const year = Number(new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Africa/Johannesburg' }).format(new Date()));
  await ZicbPrcnSequence.findOrCreate({ where: { year }, defaults: { year, lastValue: 0 }, transaction });
  const counter = await ZicbPrcnSequence.findByPk(year, { transaction, lock: transaction.LOCK.UPDATE });
  if (!counter) throw new LedgerError('PRCN sequence is unavailable');
  if (counter.lastValue >= 99999) throw new LedgerError('Annual PRCN sequence exhausted; no payment was queued');
  counter.lastValue += 1;
  await counter.save({ transaction });
  return `${prefix}-${year}-${String(counter.lastValue).padStart(5, '0')}`;
}
export class LedgerError extends Error {
  constructor(message: string, public status = 400, public code?: string) { super(message); }
}

const MAX_STATUS_CHECKS = 3;

async function loadStatusChecks(row: ZicbH2hPayment, transaction: Transaction) {
  // Older instructions already have an event for every status-check lease.
  row.statusChecks ??= await ZicbH2hEvent.count({
    where: { queueId: row.queueId, kind: 'reconcile_claimed' }, transaction,
  });
  return row.statusChecks;
}

async function event(row: ZicbH2hPayment, kind: string, payload: unknown, transaction: Transaction, eventId = randomUUID() as string) {
  await ZicbH2hEvent.create({ eventId, queueId: row.queueId, kind, payload: JSON.stringify(payload) }, { transaction });
}
async function persist(row: ZicbH2hPayment, doc: LedgerDocument, transaction: Transaction, receivedAt?: Date) {
  row.document = JSON.stringify(doc);
  await row.save({ transaction });
  await PaymentQueueRequest.update({
    ...(receivedAt ? processedAtWrite(row.state, receivedAt, { notSent: doc.notSent }) : {}),
    status: row.state, attempts: doc.submissionAttempts, lastError: doc.error || null,
    responsePayload: JSON.stringify({ protocol: 'h2h-v1', reference: row.reference, prcn_number: row.prcn,
      channel: row.channel, bankRef: doc.bankRef, bankStatus: doc.rawStatus,
      accountingStatus: 'not_required', bankReport: doc.bankReport, bankCallback: doc.bankCallback,
      outcomeRecordedAt: doc.outcomeRecordedAt,
      recovery: { protocol: 'zicb-recovery-v1', notSent: Boolean(doc.notSent), retryable: ['authentication', 'lookup'].includes(doc.notSentReason || ''), confirmedRejected: Boolean(doc.confirmedRejected) } }),
  } as any, { where: { queueId: row.queueId }, transaction });
}

type QueueApproval = { status: string; approvalSnapshot: string; approvalMailNextAt?: Date };

export async function enqueueH2h(payment: any, sourceBank: string, approval?: QueueApproval) {
  const status = approval?.status ?? 'queued';
  const profile = sourceProfile(sourceBank);
  const channel = channelFor(payment.transactionType);
  if (!profile.channels?.includes(channel)) throw new LedgerError('This H2H channel is not enabled for the selected source account');
  const currency = String(payment.currency || payment.currencyCode || '').toUpperCase();
  if (currency !== profile.currency) throw new LedgerError('Payment currency does not match the bank-approved source account profile');
  const paymentId = String(payment.paymentId ?? '').trim();
  if (!paymentId) throw new LedgerError('A stable Sage paymentId is required');
  const queueId = randomUUID(), reference = randomUUID();
  await connectDatabase();
  const db = await getSequelize();
  try {
    return await db.transaction(async transaction => {
      await PaymentDispatchReservation.create({ paymentKey: hash(paymentId), queueId, bankCode: 'ZICB' }, { transaction });
      if (await findExistingPaymentPost(paymentId, transaction)) throw new LedgerError('This payment already has a bank instruction; reconcile it before submitting again', 409);
      const prcn = await nextPrcn(transaction);
      const batch = buildBatch(payment, { reference, prcn, regionCode: profile.regionCode, amountScale: profile.amountScale });
      const doc: LedgerDocument = {
        payment: { ...payment, paymentId, currency, h2hProtocol: 'h2h-v1' }, batch, profileId: profile.profileId,
        sourceBank, amountScale: profile.amountScale, accounting: 'not_required',
        accountingId: `ZH${hash(paymentId).slice(0, 20)}`, cashbookAccount: profile.cashbookAccount,
        accountingAttempts: 0, submissionAttempts: 0,
      };
      const row = await ZicbH2hPayment.create({ queueId, paymentKey: hash(paymentId), reference, prcn,
        channel, state: status, document: JSON.stringify(doc), statusChecks: 0, nextRun: approval ? null : new Date() }, { transaction });
      await PaymentQueueRequest.create({ queueId, paymentId, bankCode: 'ZICB', sourceBank,
        paymentPayload: JSON.stringify(doc.payment), ...approval, status, attempts: 0 }, { transaction });
      await event(row, 'created', { channel, reference, prcn, profileId: profile.profileId }, transaction);
      await persist(row, doc, transaction);
      return { queueId, paymentId, status, reference, prcn_number: prcn };
    });
  } catch (error: any) {
    if (error?.name === 'SequelizeUniqueConstraintError') throw new LedgerError('This payment already has an H2H instruction', 409);
    throw error;
  }
}

export async function recoverH2hInstruction(queueId: string, action: 'check_status' | 'retry_connection' | 'retry_accounting' | 'repost_not_sent', transaction: Transaction) {
  const row = await ZicbH2hPayment.findByPk(queueId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!row) throw new LedgerError('H2H instruction not found', 404);
  const doc = documentOf(row);
  if (row.leaseUntil && new Date(row.leaseUntil).getTime() > Date.now()) throw new LedgerError('The agent is still processing this instruction. Wait for its lease to finish.', 409);
  if (action === 'repost_not_sent') {
    if (row.state !== 'unknown' || doc.bankRef || doc.confirmedRejected || !['pending', 'not_required'].includes(doc.accounting)) throw new LedgerError('Only unresolved instructions without settlement evidence can be reposted', 409);
    row.state = 'queued';
    doc.recoveryCheck = false;
    doc.error = undefined;
  } else if (action === 'retry_connection') {
    if (row.state !== 'rejected' || !doc.notSent || !['authentication', 'lookup'].includes(doc.notSentReason || '')) throw new LedgerError('This instruction has no recorded proof that authentication or account verification failed before submission', 409);
    row.state = 'queued';
  } else if (action === 'retry_accounting') {
    throw new LedgerError('Sage posting is disabled; bank results are stored locally', 409);
  } else {
    if (['paid', 'queued'].includes(row.state)) throw new LedgerError('This payment does not require a bank-status check', 409);
    if (await loadStatusChecks(row, transaction) >= MAX_STATUS_CHECKS) {
      throw new LedgerError('The three bank-status checks have been used. Confirm the original payment with ZICB.', 409);
    }
    doc.recoveryCheck = true;
    if (row.state === 'submitting') row.state = 'unknown';
  }
  row.leaseToken = null; row.leaseUntil = null;
  row.nextRun = row.state === 'queued' && doc.dispatchWeekdays
    ? nextDispatchAt(new Date(), doc.dispatchWeekdays) : new Date();
  await event(row, `operator_${action}`, {}, transaction);
  await persist(row, doc, transaction);
}

// Called only by the authorised recovery transaction after it has locked and
// verified the predecessor and its shared dispatch reservation.
export async function createH2hRecoveryAttempt(payment: any, sourceBank: string, recoveryOf: string, transaction: Transaction, approval?: QueueApproval) {
  const status = approval?.status ?? 'queued';
  const profile = sourceProfile(sourceBank);
  const channel = channelFor(payment.transactionType);
  if (!profile.channels?.includes(channel)) throw new LedgerError('This H2H channel is not enabled for the selected source account');
  const currency = String(payment.currency || payment.currencyCode || '').toUpperCase();
  if (currency !== profile.currency) throw new LedgerError('Payment currency does not match the source account profile');
  const queueId = randomUUID(), reference = randomUUID();
  const identity = `${payment.paymentId}:recovery:${queueId}`;
  const prcn = await nextPrcn(transaction);
  const batch = buildBatch(payment, { reference, prcn, regionCode: profile.regionCode, amountScale: profile.amountScale });
  const doc: LedgerDocument = {
    payment: { ...payment, currency, h2hProtocol: 'h2h-v1', recoveryOf }, batch,
    profileId: profile.profileId, sourceBank, amountScale: profile.amountScale,
    accounting: 'not_required', accountingId: `ZH${hash(identity).slice(0, 20)}`, cashbookAccount: profile.cashbookAccount,
    accountingAttempts: 0, submissionAttempts: 0, recoveryOf,
  };
  const row = await ZicbH2hPayment.create({ queueId, paymentKey: hash(identity), reference, prcn,
    channel, state: status, document: JSON.stringify(doc), statusChecks: 0, nextRun: approval ? null : new Date() }, { transaction });
  await PaymentQueueRequest.create({ queueId, paymentId: payment.paymentId, bankCode: 'ZICB', sourceBank,
    paymentPayload: JSON.stringify(doc.payment), ...approval, status, attempts: 0 }, { transaction });
  await event(row, 'recovery_created', { recoveryOf, reference, prcn }, transaction);
  await persist(row, doc, transaction);
  return queueId;
}

export async function claimH2hWork() {
  await connectDatabase();
  const db = await getSequelize();
  return db.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, async transaction => {
    const now = new Date();
    const overdue = new Date(now.getTime() - reconcileDelay());
    const row = await ZicbH2hPayment.findOne({
      where: { [Op.and]: [
        { [Op.or]: [
          { nextRun: { [Op.lte]: now } },
          // Pick up older accepted/unknown instructions after an interval change
          // or missing schedule, while preserving active leases and terminal holds.
          { state: { [Op.in]: ['accepted', 'unknown'] }, updatedAt: { [Op.lte]: overdue },
            [Op.or]: [{ statusChecks: null }, { statusChecks: { [Op.lt]: MAX_STATUS_CHECKS } }] },
        ] },
        { [Op.or]: [{ leaseUntil: null }, { leaseUntil: { [Op.lte]: now } }] },
      ] },
      order: [['next_run', 'ASC']], lock: transaction.LOCK.UPDATE, transaction,
    });
    if (!row) return null;
    const doc = documentOf(row);
    // A claimed submission could have reached the bank before the worker died.
    // Recovery therefore queries its existing reference, never sends it again.
    if (row.state === 'submitting') {
      row.state = 'unknown'; doc.error = 'Submission lease expired; checking original bank reference';
      row.leaseUntil = null; row.leaseToken = null; row.nextRun = new Date(Date.now() + reconcileDelay());
      await event(row, 'submission_interrupted', {}, transaction);
      await persist(row, doc, transaction);
      return null;
    }
    let action: 'submit' | 'reconcile' | 'accounting';
    const callbackCheck = doc.callbackCheck === 'pending';
    if (callbackCheck) {
      doc.callbackCheck = 'claimed';
      doc.recoveryCheck = false;
      action = 'reconcile';
    } else if (row.state === 'queued') {
      if (doc.dispatchWeekdays && !(doc.dispatchWeekdays & currentDayMask(now))) {
        row.nextRun = nextDispatchAt(now, doc.dispatchWeekdays);
        await row.save({ transaction });
        return null;
      }
      if (doc.dispatchWeekdays && doc.submissionAttempts === 0 && row.channel !== 'INTERNAL') {
        const valueDate = bankDate(now);
        doc.batch.transactions = doc.batch.transactions.map(item =>
          item.transaction_value_date && item.transaction_value_date < valueDate ? { ...item, transaction_value_date: valueDate } : item);
      }
      action = 'submit'; row.state = 'submitting'; doc.submissionAttempts += 1;
      doc.notSent = false; doc.notSentReason = undefined;
      doc.submittedAt = now.toISOString();
    } else if (['accepted', 'unknown'].includes(row.state) || doc.recoveryCheck) {
      doc.recoveryCheck = false;
      const checks = await loadStatusChecks(row, transaction);
      if (checks >= MAX_STATUS_CHECKS) {
        row.nextRun = null; row.leaseToken = null; row.leaseUntil = null;
        await persist(row, doc, transaction);
        return null;
      }
      row.statusChecks = checks + 1;
      action = 'reconcile';
    }
    else if (row.state === 'paid' && ['pending', 'retry', 'processing'].includes(doc.accounting)) {
      // Drain legacy accounting schedules without contacting Sage.
      doc.accounting = 'not_required'; doc.accountingError = undefined;
      row.nextRun = null; row.leaseToken = null; row.leaseUntil = null;
      await persist(row, doc, transaction); return null;
    } else { row.nextRun = null; await persist(row, doc, transaction); return null; }
    doc.lastAction = action;
    row.leaseToken = randomUUID(); row.leaseUntil = new Date(Date.now() + 300000);
    row.nextRun = row.leaseUntil;
    await event(row, callbackCheck ? 'callback_check_claimed' : `${action}_claimed`, { lease: row.leaseToken }, transaction);
    await persist(row, doc, transaction);
    return { queueId: row.queueId, leaseToken: row.leaseToken, channel: row.channel as Channel,
      action, batch: doc.batch, profileId: doc.profileId, amountScale: doc.amountScale };
  });
}

export async function reportH2hWork(queueId: string, leaseToken: string, outcome: Outcome) {
  const receivedAt = new Date();
  if (!['accepted', 'unknown', 'paid', 'failed', 'rejected', 'needs_review'].includes(outcome.state)) throw new LedgerError('Invalid H2H outcome');
  await connectDatabase();
  const db = await getSequelize();
  return db.transaction(async transaction => {
    const row = await ZicbH2hPayment.findByPk(queueId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!row) throw new LedgerError('Payment not found', 404);
    const doc = documentOf(row);
    // A durable report event makes a retry after a lost HTTP response a no-op.
    const reportId = hash(`report:${queueId}:${leaseToken}`);
    const previous = await ZicbH2hEvent.findByPk(reportId, { transaction });
    if (previous) return;
    if (!leaseToken || row.leaseToken !== leaseToken || doc.lastAction === 'accounting') throw new LedgerError('Work lease is no longer current', 409);
    if (doc.lastAction === 'submit' && ['paid', 'failed'].includes(outcome.state)) throw new LedgerError('Submission cannot establish settlement');
    if (outcome.state === 'paid' && !outcome.bankRef?.trim()) throw new LedgerError('Paid outcome requires a bank reference');
    if (outcome.notSent && (doc.lastAction !== 'submit' || outcome.state !== 'rejected')) throw new LedgerError('Not-sent evidence is valid only for a rejected submission');
    if (doc.lastAction === 'submit' && !doc.bankCallback) {
      doc.notSent = Boolean(outcome.notSent);
      doc.notSentReason = outcome.notSent ? outcome.notSentReason : undefined;
      doc.confirmedRejected = outcome.state === 'rejected' && !outcome.notSent;
    } else if (outcome.state === 'failed') doc.confirmedRejected = true;
    doc.bankReport = outcome;
    doc.accounting = 'not_required'; doc.accountingError = undefined;
    row.state = mergeOutcome(row.state as State, outcome.state);
    if (doc.bankRef && outcome.bankRef && doc.bankRef !== outcome.bankRef) row.state = 'needs_review';
    recordOutcomeDate(row, doc);
    if (outcome.bankRef) doc.bankRef = outcome.bankRef;
    if (outcome.rawStatus) doc.rawStatus = outcome.rawStatus;
    doc.error = row.state === 'needs_review' ? outcome.error || 'Conflicting or unconfirmed bank outcome' : outcome.error;
    row.leaseToken = null; row.leaseUntil = null;
    row.nextRun = null;
    if (doc.callbackCheck === 'pending') {
      row.nextRun = receivedAt;
    } else if (['accepted', 'unknown'].includes(row.state) && await loadStatusChecks(row, transaction) < MAX_STATUS_CHECKS) {
      row.nextRun = new Date(Date.now() + reconcileDelay());
    }
    await event(row, 'bank_report', outcome, transaction, reportId);
    await persist(row, doc, transaction, receivedAt);
  });
}

export async function receiveH2hCallback(channel: Channel, body: any) {
  const receivedAt = new Date();
  const errors = callbackErrors(body);
  if (errors.length) throw new LedgerError(errors.join('; '));
  await connectDatabase();
  const db = await getSequelize();
  return db.transaction(async transaction => {
    const prcn = body.prcn_number.trim();
    const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
    const candidates = await ZicbH2hPayment.findAll({
      where: { [Op.or]: [{ prcn }, ...(reference ? [{ reference }] : [])] },
      order: [['queueId', 'ASC']], transaction, lock: transaction.LOCK.UPDATE,
    });
    const byPrcn = candidates.find(candidate => candidate.prcn === prcn);
    const byReference = candidates.find(candidate => candidate.reference === reference);
    if (byPrcn && byReference && byPrcn.queueId !== byReference.queueId) {
      throw new LedgerError('The callback PRCN and batch reference identify different payments', 409, 'callback_reference_conflict');
    }
    const row = byPrcn ?? byReference;
    if (!row || row.channel !== channel) {
      throw new LedgerError('No payment matches the callback PRCN or batch reference on this channel', 404, 'callback_payment_not_found');
    }
    // Keep the original event key for callbacks that used the submitted batch reference.
    const id = hash(JSON.stringify([channel, row.reference, row.prcn, body.status_code, body.bankRef || '']));
    if (await ZicbH2hEvent.findByPk(id, { transaction })) throw new LedgerError('Reference has already been processed', 409, 'duplicate_reference');
    const doc = documentOf(row);
    if (!doc.submittedAt || doc.notSent) {
      throw new LedgerError('Payment has not been submitted', 409, 'callback_payment_not_submitted');
    }
    doc.bankCallback = body;
    doc.accounting = 'not_required'; doc.accountingError = undefined;
    row.state = mergeOutcome(row.state as State, body.status_code === 200 ? 'paid' : 'failed');
    if (doc.bankRef && body.bankRef && doc.bankRef !== body.bankRef) row.state = 'needs_review';
    recordOutcomeDate(row, doc);
    doc.notSent = false; doc.notSentReason = undefined;
    if (body.status_code === 400 && row.state === 'failed') doc.confirmedRejected = true;
    if (body.bankRef) doc.bankRef = body.bankRef;
    doc.error = row.state === 'needs_review' ? 'Conflicting bank notifications; manual review required' : body.status_code === 400 ? String(body.message || 'Bank reported payment failure') : undefined;
    // The agent checks the original instruction once after a callback, even
    // when all periodic checks have been used. Keep any in-flight lease intact.
    doc.callbackCheck ??= 'pending';
    if (doc.callbackCheck === 'pending') row.nextRun = receivedAt;
    await event(row, 'callback', body, transaction, id);
    await persist(row, doc, transaction, receivedAt);
  });
}

export async function withAccountingLease(queueId: string, leaseToken: string, run: (doc: LedgerDocument) => Promise<{ posted: boolean; error?: string; review?: boolean }>) {
  throw new LedgerError('Sage posting is disabled; bank responses are stored locally', 409);
  /* Legacy Sage accounting lease
  await connectDatabase();
  const db = await getSequelize();
  // Hold the row lock across the accounting call. A second claimant cannot run
  // the same accounting action while the first is still writing to Sage.
  return db.transaction(async transaction => {
    const row = await ZicbH2hPayment.findByPk(queueId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!row) throw new LedgerError('Payment not found', 404);
    const doc = documentOf(row);
    if (doc.accounting === 'posted') return { posted: true };
    if (row.state !== 'paid' || row.leaseToken !== leaseToken || doc.lastAction !== 'accounting') throw new LedgerError('No current paid-item accounting lease', 409);
    let result;
    try { result = await run(doc); } catch (error) {
      const diagnostic = accountingFailure(error);
      console.error(JSON.stringify({ event: 'zicb.h2h.accounting.failed', queueId: row.queueId,
        reference: row.reference, prcn: row.prcn, ...diagnostic }));
      result = { posted: false, error: `Accounting failed: ${diagnostic.message}; retry scheduled` };
    }
    doc.accounting = result.posted ? 'posted' : result.review ? 'needs_review' : 'retry';
    doc.accountingError = result.error;
    row.leaseToken = null; row.leaseUntil = null;
    row.nextRun = doc.accounting === 'retry' ? new Date(Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(doc.accountingAttempts, 7))) : null;
    await event(row, 'accounting_result', result, transaction);
    await persist(row, doc, transaction);
    return result;
  });
  */
}
