import { randomUUID } from 'node:crypto';
import { Op } from 'sequelize';
import { getSequelize } from './db';
import { ApprovalWorkflow } from '../models/internal/ApprovalWorkflow';
import { AuditLog } from '../models/internal/AuditLog';
import { PaymentQueueRequest } from '../models/internal/PaymentQueueRequest';
import { User } from '../models/internal/User';
import { ZicbH2hPayment } from '../models/internal/ZicbH2hPayment';
import { DEFAULT_DISPATCH_SCHEDULE, dispatchMask, nextDispatchAt, type DispatchSchedule } from './paymentDispatchSchedule';
import { APPROVAL_ROLES } from './permissions';
import type { SessionUser } from './rbac';

export const AWAITING_APPROVAL = 'awaiting_approval';
export const APPROVAL_RETURNED = 'approval_returned';
export const APPROVAL_REJECTED = 'approval_rejected';

export interface ApprovalStage {
  name: string;
  approverIds: number[];
  required: number;
}

export interface WorkflowDefinition {
  version: string;
  name: string;
  bankCode: string;
  sourceBank: string;
  stages: ApprovalStage[];
  dispatchSchedule?: DispatchSchedule;
}

interface Decision {
  stage: number;
  userId: number;
  username: string;
  action: 'approve' | 'reject' | 'return';
  reason: string;
  at: string;
}

export interface ApprovalSnapshot {
  workflow: WorkflowDefinition;
  creatorId: number;
  stage: number;
  decisions: Decision[];
  supersededBy?: string;
  mail?: { token: string; sent: number[]; retry: Record<number, number> };
}

export class ApprovalError extends Error {
  constructor(message: string, public status = 409) { super(message); }
}

export function workflowScope(bankCode: string, sourceBank = '') {
  return bankCode + ':' + sourceBank.toUpperCase();
}

export function readWorkflow(row: ApprovalWorkflow): WorkflowDefinition {
  return JSON.parse(row.definition) as WorkflowDefinition;
}

export function readApproval(row: PaymentQueueRequest): ApprovalSnapshot | null {
  return row.approvalSnapshot ? JSON.parse(row.approvalSnapshot) as ApprovalSnapshot : null;
}

export function approvalScope(snapshot: ApprovalSnapshot) {
  return workflowScope(snapshot.workflow.bankCode, snapshot.workflow.sourceBank);
}

export function stageApproverIds(snapshot: ApprovalSnapshot, current?: WorkflowDefinition) {
  const stage = snapshot.workflow.stages[snapshot.stage];
  if (!stage) return [];
  if (!current || current.version === snapshot.workflow.version) return stage.approverIds;

  const name = stage.name.trim().toLowerCase();
  const sameStage = (candidate: ApprovalStage) => candidate.name.trim().toLowerCase() === name;
  const currentStages = current.stages.filter(sameStage);
  // Older workflows may contain duplicate stage names. Keep the saved assignment
  // if the current stage cannot be identified unambiguously.
  return currentStages.length === 1 && snapshot.workflow.stages.filter(sameStage).length === 1
    ? currentStages[0].approverIds : stage.approverIds;
}

export async function saveWorkflow(input: Omit<WorkflowDefinition, 'version'>, admin: SessionUser) {
  const ids = [...new Set(input.stages.flatMap(stage => stage.approverIds))];
  const db = await getSequelize();
  return db.transaction(async transaction => {
    const count = await User.count({ where: { id: { [Op.in]: ids }, isActive: true, role: { [Op.in]: APPROVAL_ROLES }, email: { [Op.notIn]: [''] } }, transaction });
    if (count !== ids.length) throw new ApprovalError('Select active Payment Approvers or Administrators with an email address for every stage.', 400);
    const workflow = { ...input, version: randomUUID() };
    const scope = workflowScope(input.bankCode, input.sourceBank);
    await ApprovalWorkflow.upsert({ scope, definition: JSON.stringify(workflow) }, { transaction });
    await AuditLog.create({
      userId: admin.id, username: admin.username, action: 'APPROVAL_WORKFLOW_SAVED',
      resourceType: 'approval_workflow', resourceId: scope, correlationId: workflow.version,
      summary: 'Saved approval workflow ' + workflow.name, details: JSON.stringify(workflow),
      ipAddress: null, userAgent: null,
    }, { transaction });
    return workflow;
  });
}

export async function preparePaymentApproval(bankCode: string, sourceBank: string | null | undefined, creatorId: number) {
  const scopes = [workflowScope(bankCode, sourceBank ?? ''), workflowScope(bankCode), workflowScope('')];
  const rows = await ApprovalWorkflow.findAll();
  if (rows.some(row => readWorkflow(row).stages.some(stage => stage.approverIds.includes(Number(creatorId))))) {
    throw new ApprovalError('Your account is assigned to an approval workflow. Use a separate Payment Operator account to submit payments.', 403);
  }
  const selected = scopes.map(scope => rows.find(row => row.scope.toUpperCase() === scope)).find(Boolean);
  if (!selected) throw new ApprovalError('An administrator must configure an approval workflow for this payment.');
  const workflow = readWorkflow(selected);
  const ids = [...new Set(workflow.stages.flatMap(stage => stage.approverIds))];
  const users = await User.findAll({ attributes: ['id'], where: { id: { [Op.in]: ids }, isActive: true, role: { [Op.in]: APPROVAL_ROLES } } });
  const activeIds = new Set(users.map(user => Number(user.id)));
  if (workflow.stages.some(stage => stage.approverIds.filter(id =>
    activeIds.has(id) && id !== Number(creatorId)).length < stage.required)) {
    throw new ApprovalError('This workflow needs more active Payment Approvers or Administrators. Ask an administrator to check the stage assignments.');
  }
  const snapshot: ApprovalSnapshot = { workflow, creatorId: Number(creatorId), stage: 0, decisions: [] };
  return { status: AWAITING_APPROVAL, approvalSnapshot: JSON.stringify(snapshot), approvalMailNextAt: new Date() };
}

export function canDecide(snapshot: ApprovalSnapshot, user: Pick<SessionUser, 'id' | 'role'>, current?: WorkflowDefinition) {
  const id = Number(user.id);
  return APPROVAL_ROLES.some(role => role === user.role) && snapshot.creatorId !== id
    && stageApproverIds(snapshot, current).includes(id)
    && !snapshot.decisions.some(decision => decision.stage === snapshot.stage && decision.userId === id);
}

export async function decidePayment(queueId: string, expectedVersion: string, expectedStage: number, action: Decision['action'], reason: string, user: SessionUser) {
  if (!APPROVAL_ROLES.some(role => role === user.role)) throw new ApprovalError('You are not eligible to decide at this stage.', 403);
  const original = await PaymentQueueRequest.findOne({ where: { queueId }, attributes: ['bankCode'] });
  if (!original) throw new ApprovalError('Payment not found.', 404);

  const db = await getSequelize();
  return db.transaction(async transaction => {
    // Keep the ledger and queue updates atomic and use the ledger's lock order.
    const ledger = original.bankCode === 'ZICB'
      ? await ZicbH2hPayment.findByPk(queueId, { transaction, lock: transaction.LOCK.UPDATE }) : null;
    const row = await PaymentQueueRequest.findOne({ where: { queueId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!row || row.status !== AWAITING_APPROVAL) throw new ApprovalError('This payment is no longer awaiting approval.');
    const snapshot = readApproval(row);
    if (!snapshot || snapshot.workflow.version !== expectedVersion || snapshot.stage !== expectedStage) throw new ApprovalError('The approval stage changed. Refresh and review the current stage.');
    const workflowRow = await ApprovalWorkflow.findByPk(approvalScope(snapshot), { transaction, lock: transaction.LOCK.SHARE });
    const currentUser = await User.findByPk(user.id, { transaction, lock: transaction.LOCK.SHARE });
    if (!currentUser?.isActive || !canDecide(snapshot, currentUser, workflowRow ? readWorkflow(workflowRow) : undefined)) {
      throw new ApprovalError('You are not eligible to decide at this stage.', 403);
    }
    const stage = snapshot.workflow.stages[snapshot.stage];
    snapshot.decisions.push({
      stage: snapshot.stage, userId: Number(user.id), username: user.username, action, reason, at: new Date().toISOString(),
    });

    if (action === 'reject') row.status = APPROVAL_REJECTED;
    else if (action === 'return') row.status = APPROVAL_RETURNED;
    else if (snapshot.decisions.filter(decision => decision.stage === expectedStage && decision.action === 'approve' && decision.userId !== snapshot.creatorId).length >= stage.required) {
      snapshot.stage += 1;
      delete snapshot.mail;
      row.approvalMailNextAt = snapshot.stage < snapshot.workflow.stages.length ? new Date() : null;
      if (snapshot.stage === snapshot.workflow.stages.length) {
        const schedule = snapshot.workflow.dispatchSchedule ?? DEFAULT_DISPATCH_SCHEDULE;
        row.dispatchWeekdays = dispatchMask(schedule.days);
        row.dispatchNotBefore = nextDispatchAt(new Date(), row.dispatchWeekdays, schedule.mode === 'next_working_day');
        row.status = 'queued';
      }
    }

    if (row.status !== AWAITING_APPROVAL) row.approvalMailNextAt = null;

    if (JSON.parse(row.paymentPayload)?.h2hProtocol === 'h2h-v1') {
      if (!ledger || ledger.state !== AWAITING_APPROVAL) throw new ApprovalError('The payment ledger is not awaiting approval.');
      if (row.status !== AWAITING_APPROVAL) {
        await ledger.update({
          state: row.status,
          nextRun: row.status === 'queued' ? row.dispatchNotBefore : null,
          ...(row.status === 'queued' ? { document: JSON.stringify({ ...JSON.parse(ledger.document), dispatchWeekdays: row.dispatchWeekdays }) } : {}),
        }, { transaction });
      }
    }

    row.approvalSnapshot = JSON.stringify(snapshot);
    await row.save({ transaction });
    await AuditLog.create({
      userId: user.id, username: user.username, action: action === 'approve' ? 'PAYMENT_APPROVED' : action === 'return' ? 'PAYMENT_APPROVAL_RETURNED' : 'PAYMENT_APPROVAL_REJECTED',
      resourceType: 'payment_queue', resourceId: queueId, correlationId: queueId,
      summary: (action === 'approve' ? 'Approved ' : action === 'return' ? 'Returned ' : 'Rejected ') + 'payment at stage ' + (expectedStage + 1),
      details: JSON.stringify({ workflowVersion: snapshot.workflow.version, stage: expectedStage + 1, reason, status: row.status, dispatchNotBefore: row.dispatchNotBefore }),
      ipAddress: null, userAgent: null,
    }, { transaction });
    return row;
  });
}
