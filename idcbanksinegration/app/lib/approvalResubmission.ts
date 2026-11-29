import { createHash, randomUUID } from 'node:crypto';
import { getSequelize } from './db';
import { APPROVAL_RETURNED, APPROVAL_REJECTED, ApprovalError, preparePaymentApproval, readApproval } from './paymentApprovals';
import { correctedPayment, paymentDetailChanges } from './paymentRecoveryPolicy';
import { buildZanacoPayload, validateZanacoPayload, validateZanacoBulkPayload } from './banks/payloadBuilders';
import { resolveSourceBank } from './sourceAccounts';
import { sourceSelectionError } from './sourceAccountSelection';
import { createH2hRecoveryAttempt, documentOf, LedgerError } from './zicb/ledger';
import { PaymentDispatchReservation, ZicbH2hPayment } from '../models/internal/ZicbH2hPayment';
import { PaymentQueueRequest } from '../models/internal/PaymentQueueRequest';
import { AuditLog } from '../models/internal/AuditLog';
import type { PaymentsResponse } from '../models/dtos';
import type { SessionUser } from './rbac';

export function canResubmit(status: string) {
  return status === APPROVAL_RETURNED || status === APPROVAL_REJECTED;
}

type Correction = { paymentId: string; fields: unknown };
type StoredPayload = PaymentsResponse & {
  h2hProtocol?: string;
  service?: string;
  request?: { items: Record<string, unknown>[]; batchName: string };
  meta?: { payments: PaymentsResponse[]; paymentIds: string[] };
};

export async function resubmitPayment(queueId: string, reason: string, corrections: Correction[], user: SessionUser) {
  const initial = await PaymentQueueRequest.findOne({ where: { queueId } });
  if (!initial) throw new ApprovalError('Payment submission not found.', 404);
  if (!canResubmit(initial.status)) throw new ApprovalError('Only payments returned or rejected during approval can be resubmitted here.');

  const payload: StoredPayload = JSON.parse(initial.paymentPayload);
  const bulk = initial.bankCode === 'ZANACO' && Boolean(payload.service);
  const previous = bulk ? payload.meta?.payments : [payload];
  const ids = bulk ? payload.meta?.paymentIds : [initial.paymentId];
  if (!previous?.length || !ids?.length || ids.length !== previous.length || new Set(ids).size !== ids.length) {
    throw new ApprovalError('The original Sage payment references could not be verified.');
  }
  const correctionsById = new Map(corrections.map(change => [change.paymentId, change.fields]));
  if (correctionsById.size !== corrections.length || corrections.some(change => !ids.includes(change.paymentId))) {
    throw new ApprovalError('Corrections must refer to distinct payments in this submission.', 400);
  }

  let payments: PaymentsResponse[];
  try {
    payments = previous.map((payment, index) => correctedPayment(payment, correctionsById.get(ids[index]) ?? {}) as PaymentsResponse);
  } catch (error) {
    throw new ApprovalError(error instanceof Error ? error.message : 'Invalid correction.', 400);
  }
  const changes = payments.flatMap((payment, index) => paymentDetailChanges(previous[index], payment).map(change => ({ paymentId: ids[index], ...change })));
  const approval = await preparePaymentApproval(initial.bankCode, initial.sourceBank, user.id);
  const source = await resolveSourceBank(initial.sourceBank);
  const sourceError = sourceSelectionError(source, initial.bankCode);
  if (sourceError || !source?.accountNumber) throw new ApprovalError(sourceError ?? 'The original source account is incomplete.', 400);

  let successor = randomUUID() as string;
  let nextPayload: object = { ...payments[0], recoveryOf: queueId };
  if (initial.bankCode === 'IZB' && (!payments[0].accountName?.trim() || !payments[0].accountNumber?.trim())) {
    throw new ApprovalError('Enter a beneficiary name and account number.', 400);
  }
  if (initial.bankCode === 'ZANACO') {
    const requests = payments.map(payment => buildZanacoPayload(payment, payment.transactionType, source));
    const errors = requests.flatMap(validateZanacoPayload);
    if (errors.length) throw new ApprovalError(errors[0], 400);
    if (bulk && payload.service) {
      const nextBatch = {
        ...payload,
        service: payload.service,
        request: { ...payload.request, batchName: `Portal approval ${successor.slice(0, 8)}`, items: requests.map(item => item.request) },
        meta: { ...payload.meta, payments },
        recoveryOf: queueId,
      };
      const errors = validateZanacoBulkPayload(nextBatch);
      if (errors.length) throw new ApprovalError(errors[0], 400);
      nextPayload = nextBatch;
    } else {
      nextPayload = { ...nextPayload, srcAcc: source.accountNumber, srcBranch: source.transit, srcName: source.name };
    }
  }

  const db = await getSequelize();
  try {
    return await db.transaction(async transaction => {
      const keys = ids.map(id => createHash('sha256').update(id).digest('hex')).sort();
      const reservations: PaymentDispatchReservation[] = [];
      for (const key of keys) {
        const reservation = await PaymentDispatchReservation.findByPk(key, { transaction, lock: transaction.LOCK.UPDATE });
        if (!reservation || reservation.queueId !== queueId || reservation.bankCode !== initial.bankCode) {
          throw new ApprovalError('This submission has already been resubmitted or its dispatch reservation is unavailable.');
        }
        reservations.push(reservation);
      }
      const ledger = initial.bankCode === 'ZICB'
        ? await ZicbH2hPayment.findByPk(queueId, { transaction, lock: transaction.LOCK.UPDATE }) : null;
      const row = await PaymentQueueRequest.findOne({ where: { queueId }, transaction, lock: transaction.LOCK.UPDATE });
      const snapshot = row && readApproval(row);
      if (!row || !canResubmit(row.status) || row.attempts !== 0 || row.claimedAt
        || row.paymentPayload !== initial.paymentPayload || !snapshot || snapshot.supersededBy) {
        throw new ApprovalError('This approval submission is no longer available for resubmission.');
      }
      if (row.bankCode === 'ZICB') {
        const instruction = ledger && documentOf(ledger);
        if (!ledger || ledger.state !== row.status || ledger.leaseToken || instruction?.submittedAt || instruction?.submissionAttempts !== 0) {
          throw new ApprovalError('The ZICB instruction cannot be verified as unsent.');
        }
        successor = await createH2hRecoveryAttempt(payments[0], row.sourceBank!, queueId, transaction, approval);
      } else {
        await PaymentQueueRequest.create({
          queueId: successor, paymentId: row.paymentId, bankCode: row.bankCode, sourceBank: row.sourceBank,
          paymentPayload: JSON.stringify(nextPayload), ...approval, attempts: 0,
        }, { transaction });
      }
      for (const reservation of reservations) await reservation.update({ queueId: successor }, { transaction });
      snapshot.supersededBy = successor;
      await row.update({ approvalSnapshot: JSON.stringify(snapshot) }, { transaction });
      await AuditLog.create({
        userId: user.id, username: user.username, action: 'PAYMENT_APPROVAL_RESUBMITTED',
        resourceType: 'payment_queue', resourceId: successor, correlationId: queueId,
        summary: 'Resubmitted payment for approval', details: JSON.stringify({ paymentId: row.paymentId, reason, changes }),
        ipAddress: null, userAgent: null,
      }, { transaction });
      return successor;
    });
  } catch (error) {
    if (error instanceof LedgerError) throw new ApprovalError(error.message, error.status);
    throw error;
  }
}
