import { QueryTypes, Transaction } from 'sequelize';
import { connectDatabase, getSequelize } from '@/app/lib/db';
import { PaymentQueueRequest } from '@/app/models/internal/PaymentQueueRequest';
import type { BankCode, PaymentsResponse } from '@/app/models/dtos';
import { currentDayMask, dispatchDatedPayment } from './paymentDispatchSchedule';
import { processedAtWrite } from './paymentProcessedAt';

export type ClaimedQueueItem = {
  queueId: string;
  paymentId: string;
  bankCode: BankCode;
  sourceBank?: string | null;
  payment: PaymentsResponse;
  attempts: number;
  lockedBy?: string | null;
};

const CLAIMABLE_STATUSES = ['queued'];

function parsePaymentPayload(payload: string): PaymentsResponse {
  return JSON.parse(payload) as PaymentsResponse;
}

export async function claimNextBankQueueItem(
  bankCode: BankCode,
  agentId: string,
): Promise<ClaimedQueueItem | null> {
  await connectDatabase();
  const sequelize = await getSequelize();

  return sequelize.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED },
    async (transaction) => {
      const now = new Date();
      const rows = await sequelize.query<{ id: number }>(
        `
          SELECT id
          FROM payment_queue_requests
          WHERE bank_code = :bankCode
            AND status IN (:statuses)
            AND (dispatch_not_before IS NULL OR dispatch_not_before <= :now)
            AND (dispatch_weekdays IS NULL OR (dispatch_weekdays & :dayMask) <> 0)
            AND (bank_code <> 'ZICB' OR payment_payload NOT LIKE '%"h2hProtocol":"h2h-v1"%')
          ORDER BY created_at ASC, id ASC
          LIMIT 1
          FOR UPDATE
        `,
        {
          replacements: { bankCode, statuses: CLAIMABLE_STATUSES, now, dayMask: currentDayMask(now) },
          type: QueryTypes.SELECT,
          transaction,
        },
      );

      const id = rows[0]?.id;
      if (!id) {
        return null;
      }

      await PaymentQueueRequest.update(
        {
          status: 'processing',
          attempts: sequelize.literal('attempts + 1') as any,
          lockedBy: agentId,
          lockedAt: now,
          claimedAt: now,
          lastError: null,
        } as any,
        { where: { id }, transaction },
      );

      const record = await PaymentQueueRequest.findByPk(id, { transaction });
      if (!record) {
        return null;
      }

      return {
        queueId: record.queueId,
        paymentId: record.paymentId,
        bankCode: record.bankCode as BankCode,
        sourceBank: record.sourceBank ?? null,
        payment: record.bankCode === 'ZANACO' && record.dispatchWeekdays != null
          ? dispatchDatedPayment(parsePaymentPayload(record.paymentPayload), now) : parsePaymentPayload(record.paymentPayload),
        attempts: record.attempts,
        lockedBy: record.lockedBy ?? null,
      };
    },
  );
}

export async function reportBankQueueResult(
  queueId: string,
  updates: {
    status: 'queued' | 'processing' | 'success' | 'failed' | 'accepted' | 'unknown' | 'paid' | 'rejected' | 'needs_review' | 'partially_completed';
    response?: unknown;
    error?: string;
    agentId?: string;
    attempts?: number;
  },
) {
  const receivedAt = new Date();
  await connectDatabase();

  const sequelize = await getSequelize();
  return sequelize.transaction(async (transaction) => {
    const existing = await PaymentQueueRequest.findOne({ where: { queueId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!existing || ['awaiting_approval', 'approval_rejected', 'approval_returned'].includes(existing.status)) return false;
    // Stalled workers or delayed reports must not downgrade confirmed settlement.
    if (existing.bankCode === 'ZANACO' && ['success', 'paid'].includes(existing.status)
      && !['success', 'paid'].includes(updates.status)) return true;
    if (existing && JSON.parse(existing.paymentPayload)?.h2hProtocol === 'h2h-v1') {
      throw new Error('H2H payments must use authenticated H2H outcome reporting');
    }

    const statusUpdate: Record<string, unknown> = {
      ...processedAtWrite(updates.status, receivedAt, updates.response),
      status: updates.status,
      lastError: updates.error ?? null,
      ...(updates.attempts !== undefined ? { attempts: updates.attempts } : {}),
      ...(updates.response !== undefined ? { responsePayload: JSON.stringify(updates.response) } : {}),
    };

    // Keep the locally recorded outcome date stable when an agent replays its
    // saved result. Reconciliation reports must not move payments to a new day.
    if (['success', 'paid', 'failed', 'rejected', 'partially_completed'].includes(updates.status)) {
      let previous: Record<string, unknown> = {};
      try {
        const saved = JSON.parse(existing.responsePayload || '{}');
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) previous = saved;
      } catch { /* new response remains authoritative */ }
      const sameOutcome = existing.status === updates.status
        || ['success', 'paid'].includes(existing.status) && ['success', 'paid'].includes(updates.status);
      const incoming = updates.response === undefined ? previous : updates.response;
      const body = incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : { bankResponse: incoming };
      const preservedDate = sameOutcome ? previous.outcomeRecordedAt || previous.processedAt || previous.receivedAt : undefined;
      const historicalDate = sameOutcome && !preservedDate && existing.updatedAt ? new Date(existing.updatedAt).toISOString() : undefined;
      statusUpdate.responsePayload = JSON.stringify({ ...body,
        outcomeRecordedAt: preservedDate || historicalDate || new Date().toISOString(),
        outcomeDateSource: historicalDate ? 'historical' : sameOutcome ? previous.outcomeDateSource : undefined,
      });
    }

    if (updates.status === 'success' || updates.status === 'failed' || updates.status === 'queued') {
      statusUpdate.lockedBy = null;
      statusUpdate.lockedAt = null;
    } else if (updates.agentId) {
      statusUpdate.lockedBy = updates.agentId;
      statusUpdate.lockedAt = new Date();
    }

    const [count] = await PaymentQueueRequest.update(statusUpdate as any, { where: { queueId }, transaction });
    return count > 0;
  });
}
