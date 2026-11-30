import { NextRequest, NextResponse } from 'next/server';
import { Op } from 'sequelize';
import { APPROVAL_REJECTED, APPROVAL_RETURNED, AWAITING_APPROVAL, ApprovalError, approvalScope, canDecide, decidePayment, readApproval, readWorkflow } from '@/app/lib/paymentApprovals';
import { canResubmit, resubmitPayment } from '@/app/lib/approvalResubmission';
import { rehydrateAndProcessQueueRecord } from '@/app/lib/bankQueue';
import { getBankIntegration } from '@/app/lib/bankIntegrations';
import { PERMISSIONS } from '@/app/lib/permissions';
import { isAuthError, requirePermission } from '@/app/lib/rbac';
import type { BankCode } from '@/app/models/dtos';
import { PaymentQueueRequest } from '@/app/models/internal/PaymentQueueRequest';
import { ApprovalWorkflow } from '@/app/models/internal/ApprovalWorkflow';

const PAGE_SIZE = 25;

type DecisionTarget = { queueId: string; version: string; stage: number };

function isDecisionTarget(value: unknown): value is DecisionTarget {
  const target = value as Partial<DecisionTarget> | null;
  return typeof target?.queueId === 'string' && target.queueId.trim().length > 0 && target.queueId.length <= 100
    && typeof target.version === 'string' && target.version.length === 36
    && typeof target.stage === 'number' && Number.isInteger(target.stage) && target.stage >= 0;
}

async function dispatchApprovedPayment(row: PaymentQueueRequest) {
  if (row.status === 'queued' && row.bankCode === 'ZANACO'
    && getBankIntegration(row.bankCode as BankCode).dispatchStrategy === 'portal-push') {
    try { await rehydrateAndProcessQueueRecord(row); }
    catch { /* The persisted queue remains available for recovery. */ }
  }
}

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
    limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE,
  });
  const entries = rows.map(row => ({ row, approval: readApproval(row) }));
  const pendingScopes = [...new Set(entries.flatMap(({ row, approval }) =>
    row.status === AWAITING_APPROVAL && approval ? [approvalScope(approval)] : []))];
  const workflows = pendingScopes.length ? await ApprovalWorkflow.findAll({ where: { scope: { [Op.in]: pendingScopes } } }) : [];
  const current = new Map(workflows.map(row => [row.scope.toUpperCase(), readWorkflow(row)]));
  return NextResponse.json({ total: count, items: entries.map(({ row, approval }) => {
    const status = row.status;
    return {
      queueId: row.queueId, paymentId: row.paymentId, bankCode: row.bankCode, sourceBank: row.sourceBank, status, dispatchNotBefore: row.dispatchNotBefore,
      payment: JSON.parse(row.paymentPayload), approval: approval ? { ...approval, mail: undefined } : null,
      canDecide: status === AWAITING_APPROVAL && !!approval && canDecide(approval, user, current.get(approvalScope(approval))),
      canResubmit: canResubmit(status) && row.attempts === 0 && !row.claimedAt && !!approval && !approval.supersededBy && user.permissions.includes(PERMISSIONS.PAYMENTS_POST),
    };
  }) });
}

export async function POST(request: NextRequest) {
  const user = await requirePermission(request, PERMISSIONS.QUEUES_READ);
  if (isAuthError(user)) return user;
  const body = await request.json().catch(() => null);
  if (body?.action === 'approve_bulk') {
    const items: unknown = body.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > PAGE_SIZE || !items.every(isDecisionTarget)
      || new Set(items.map(item => item.queueId.toLowerCase())).size !== items.length) {
      return NextResponse.json({ error: `Select 1 to ${PAGE_SIZE} different payments with their current approval stages.` }, { status: 400 });
    }
    const results: { queueId: string; status?: string; error?: string }[] = [];
    const approved: PaymentQueueRequest[] = [];
    for (const item of items) {
      try {
        const row = await decidePayment(item.queueId, item.version, item.stage, 'approve', '', user);
        results.push({ queueId: item.queueId, status: row.status });
        approved.push(row);
      } catch (error) {
        if (!(error instanceof ApprovalError)) {
          console.error('Bulk approval failed', { queueId: item.queueId, name: error instanceof Error ? error.name : 'UnknownError' });
        }
        results.push({ queueId: item.queueId, error: error instanceof ApprovalError ? error.message : 'Approval could not be recorded. Refresh before retrying.' });
      }
    }
    for (const row of approved) await dispatchApprovedPayment(row);
    return NextResponse.json({ results });
  }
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
  const action = body?.action;
  if (!isDecisionTarget(body) || (action !== 'approve' && action !== 'reject' && action !== 'return')
    || reason.length > 500 || (action !== 'approve' && !reason)) {
    return NextResponse.json({ error: 'Invalid decision. Enter a reason when rejecting or returning a payment.' }, { status: 400 });
  }
  try {
    const row = await decidePayment(body.queueId, body.version, body.stage, action, reason, user);
    await dispatchApprovedPayment(row);
    return NextResponse.json({ success: true, status: row.status, dispatchNotBefore: row.dispatchNotBefore });
  } catch (error) {
    if (error instanceof ApprovalError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
