import { NextRequest, NextResponse } from 'next/server';
import { Op } from 'sequelize';
import { APPROVAL_REJECTED, APPROVAL_RETURNED, AWAITING_APPROVAL, ApprovalError, canDecide, decidePayment, readApproval } from '@/app/lib/paymentApprovals';
import { canResubmit, resubmitPayment } from '@/app/lib/approvalResubmission';
import { rehydrateAndProcessQueueRecord } from '@/app/lib/bankQueue';
import { getBankIntegration } from '@/app/lib/bankIntegrations';
import { PERMISSIONS } from '@/app/lib/permissions';
import { isAuthError, requirePermission } from '@/app/lib/rbac';
import type { BankCode } from '@/app/models/dtos';
import { PaymentQueueRequest } from '@/app/models/internal/PaymentQueueRequest';

export async function GET(request: NextRequest) {
  const user = await requirePermission(request, PERMISSIONS.QUEUES_READ);
  if (isAuthError(user)) return user;
  const history = request.nextUrl.searchParams.get('history') === '1';
  const corrections = request.nextUrl.searchParams.get('corrections') === '1';
  const page = Number(request.nextUrl.searchParams.get('page') ?? '1');
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000) return NextResponse.json({ error: 'Invalid page.' }, { status: 400 });
  const { rows, count } = await PaymentQueueRequest.findAndCountAll({
    where: corrections ? { status: { [Op.in]: [APPROVAL_REJECTED, APPROVAL_RETURNED] } } : history
      ? { approvalSnapshot: { [Op.ne]: null }, status: { [Op.ne]: AWAITING_APPROVAL } }
      : { status: AWAITING_APPROVAL },
    order: history || corrections ? [['updatedAt', 'DESC'], ['id', 'DESC']] : [['createdAt', 'ASC'], ['id', 'ASC']],
    limit: 25, offset: (page - 1) * 25,
  });
  return NextResponse.json({ total: count, items: rows.map(row => {
    const approval = readApproval(row);
    const status = row.status;
    return {
      queueId: row.queueId, paymentId: row.paymentId, bankCode: row.bankCode, sourceBank: row.sourceBank, status, dispatchNotBefore: row.dispatchNotBefore,
      payment: JSON.parse(row.paymentPayload), approval: approval ? { ...approval, mail: undefined } : null,
      canDecide: status === AWAITING_APPROVAL && !!approval && canDecide(approval, user),
      canResubmit: canResubmit(status) && row.attempts === 0 && !row.claimedAt && !!approval && !approval.supersededBy && user.permissions.includes(PERMISSIONS.PAYMENTS_POST),
    };
  }) });
}

export async function POST(request: NextRequest) {
  const user = await requirePermission(request, PERMISSIONS.QUEUES_READ);
  if (isAuthError(user)) return user;
  const body = await request.json().catch(() => null);
  if (body?.action === 'resubmit') {
    const operator = await requirePermission(request, PERMISSIONS.PAYMENTS_POST);
    if (isAuthError(operator)) return operator;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (typeof body.queueId !== 'string' || !body.queueId || body.queueId.length > 100
      || !reason || reason.length > 500 || !Array.isArray(body.corrections) || body.corrections.length > 1000
      || body.corrections.some((item: { paymentId?: unknown } | null) => typeof item?.paymentId !== 'string')) {
      return NextResponse.json({ error: 'Enter a resubmission note and valid corrections.' }, { status: 400 });
    }
    try {
      const queueId = await resubmitPayment(body.queueId, reason, body.corrections, operator);
      return NextResponse.json({ success: true, queueId, status: AWAITING_APPROVAL }, { status: 201 });
    } catch (error) {
      if (error instanceof ApprovalError) return NextResponse.json({ error: error.message }, { status: error.status });
      throw error;
    }
  }
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (typeof body?.queueId !== 'string' || !body.queueId || body.queueId.length > 100
    || typeof body.version !== 'string' || body.version.length !== 36 || !Number.isInteger(body.stage) || !['approve', 'reject', 'return'].includes(body.action)
    || reason.length > 500 || (body.action !== 'approve' && !reason)) {
    return NextResponse.json({ error: 'Invalid decision. Enter a reason when rejecting or returning a payment.' }, { status: 400 });
  }
  try {
    const row = await decidePayment(body.queueId, body.version, body.stage, body.action, reason, user);
    if (row.status === 'queued' && row.bankCode === 'ZANACO'
      && getBankIntegration(row.bankCode as BankCode).dispatchStrategy === 'portal-push') {
      try { await rehydrateAndProcessQueueRecord(row); }
      catch { /* The persisted queue remains available for recovery. */ }
    }
    return NextResponse.json({ success: true, status: row.status, dispatchNotBefore: row.dispatchNotBefore });
  } catch (error) {
    if (error instanceof ApprovalError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
