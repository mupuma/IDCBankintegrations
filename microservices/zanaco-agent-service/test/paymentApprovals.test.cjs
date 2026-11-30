const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers/portal.cjs');

function fixture(stages, bankCode = 'ZICB', configured = true) {
  const workflow = { version: 'VERSION', name: 'Supplier payments', bankCode, sourceBank: '', stages };
  let currentWorkflow = workflow;
  const row = { queueId: 'Q1', bankCode, status: 'awaiting_approval', save: async () => {},
    paymentPayload: JSON.stringify(bankCode === 'ZICB' ? { h2hProtocol: 'h2h-v1' } : {}) };
  const ledger = { state: row.status, nextRun: null, document: '{}', update: async values => Object.assign(ledger, values) };
  const audits = [];
  let tail = Promise.resolve();
  const approvals = load('idcbanksinegration/app/lib/paymentApprovals.ts', {
    'sequelize': { Op: { in: Symbol('in') } },
    './db': { getSequelize: async () => ({ transaction: run => {
      const operation = tail.then(() => run({ LOCK: { UPDATE: 'UPDATE' } }));
      tail = operation.catch(() => {});
      return operation;
    } }) },
    '../models/internal/ApprovalWorkflow': {
      ApprovalWorkflow: {
        findAll: async () => configured ? [{ scope: bankCode + ':', definition: JSON.stringify(workflow) }] : [],
        findByPk: async scope => scope === bankCode + ':' ? { definition: JSON.stringify(currentWorkflow) } : null,
      },
    },
    '../models/internal/AuditLog': { AuditLog: { create: async values => audits.push(values) } },
    '../models/internal/PaymentQueueRequest': { PaymentQueueRequest: { findOne: async () => row } },
    './permissions': load('idcbanksinegration/app/lib/permissions.ts'),
    '../models/internal/User': { User: {
      findAll: async () => [1, 2, 3, 4].map(id => ({ id })),
      findByPk: async id => ({ id, role: 'APPROVER', isActive: true }),
    } },
    '../models/internal/ZicbH2hPayment': { ZicbH2hPayment: { findByPk: async () => ledger } },
  });
  return {
    ...approvals, row, ledger, audits,
    updateStages: stages => { currentWorkflow = { ...workflow, version: 'UPDATED', stages }; },
    prepare: async () => Object.assign(row, await approvals.preparePaymentApproval(bankCode, null, 1)),
    decide: (stage, id, action = 'approve', version = 'VERSION', role = 'APPROVER') => approvals.decidePayment(
      'Q1', version, stage, action, 'Reviewed', { id, role, username: 'user' + id },
    ),
  };
}
const stage = (name, approverIds, required = 1) => ({ name, approverIds, required });

test('current stage assignments apply to pending payments while their approval counts stay fixed', async () => {
  const f = fixture([stage('Finance', [2, 3], 2), stage('Treasury', [4])]);
  await f.prepare();
  f.updateStages([stage('Treasury', [4]), stage('Finance', [1, 3, 5])]);
  await assert.rejects(f.decide(0, 2), { status: 403 });
  await assert.rejects(f.decide(0, 1), { status: 403 });
  await assert.rejects(f.decide(0, 4), { status: 403 });
  await f.decide(0, 5);
  assert.equal(JSON.parse(f.row.approvalSnapshot).stage, 0);
  await assert.rejects(f.decide(0, 5), { status: 403 });
  await f.decide(0, 3);
  assert.equal(JSON.parse(f.row.approvalSnapshot).stage, 1);
  await f.decide(1, 4);
  assert.equal(f.row.status, 'queued');
});

test('ZICB waits for all stages and distinct approvers, and bars the creator at every multi-stage step', async () => {
  const f = fixture([stage('Finance', [2, 3], 2), stage('Treasury', [4])]);
  await f.prepare();
  await assert.rejects(f.decide(0, 1), { status: 403 });
  await assert.rejects(f.decide(0, 2, 'approve', 'VERSION', 'OPERATOR'), { status: 403 });
  await assert.rejects(f.decide(1, 4), { status: 409 });
  await assert.rejects(f.decide(0, 2, 'approve', 'STALE'), { status: 409 });
  const attempts = await Promise.allSettled([f.decide(0, 2), f.decide(0, 2)]);
  assert.deepEqual(attempts.map(result => result.status), ['fulfilled', 'rejected']);
  assert.equal(f.row.status, 'awaiting_approval');
  await f.decide(0, 3);
  assert.equal(f.row.status, 'awaiting_approval');
  assert.equal(f.ledger.nextRun, null);
  await assert.rejects(f.decide(1, 1), { status: 403 });
  await f.decide(1, 4);
  assert.equal(f.row.status, 'queued');
  assert.equal(f.ledger.state, 'queued');
  assert.ok(f.ledger.nextRun instanceof Date);
  assert.equal(f.ledger.nextRun.getTime(), f.row.dispatchNotBefore.getTime());
  assert.equal(JSON.parse(f.ledger.document).dispatchWeekdays, f.row.dispatchWeekdays);
  assert.equal(f.audits.length, 3);
});

test('an assigned approver cannot initiate, and an existing creator cannot decide even at one stage', async () => {
  const f = fixture([stage('Finance', [1, 2])], 'IZB');
  await assert.rejects(f.prepare(), { status: 403 });
  f.row.approvalSnapshot = JSON.stringify({
    creatorId: 1, stage: 0, decisions: [],
    workflow: { version: 'VERSION', stages: [stage('Finance', [1, 2])] },
  });
  await assert.rejects(f.decide(0, 1), { status: 403 });
  await f.decide(0, 2);
  assert.equal(f.row.status, 'queued');
});

test('rejection is terminal and leaves the ledger unscheduled', async () => {
  const f = fixture([stage('Finance', [2])]);
  await f.prepare();
  await f.decide(0, 2, 'reject');
  assert.equal(f.row.status, 'approval_rejected');
  assert.equal(f.ledger.state, 'approval_rejected');
  assert.equal(f.ledger.nextRun, null);
  await assert.rejects(f.decide(0, 2), { status: 409 });
});

test('returning a ZICB payment records the note and leaves the ledger unscheduled', async () => {
  const f = fixture([stage('Finance', [2])]);
  await f.prepare();
  await f.decide(0, 2, 'return');
  assert.equal(f.row.status, 'approval_returned');
  assert.equal(f.ledger.state, 'approval_returned');
  assert.equal(f.ledger.nextRun, null);
  assert.equal(JSON.parse(f.row.approvalSnapshot).decisions[0].reason, 'Reviewed');
  await assert.rejects(f.decide(0, 2), { status: 409 });
});

test('missing workflows or stages without enough eligible approvers block submission', async () => {
  await assert.rejects(fixture([], 'IZB', false).prepare(), /configure an approval workflow/);
  await assert.rejects(fixture([stage('Finance', [5]), stage('Treasury', [2])]).prepare(), /needs more active/);
});

test('bulk approval keeps successful decisions when another payment has moved stages and rejects duplicate selection', async () => {
  const f = fixture([stage('Finance', [2])]);
  const version = '12345678-1234-1234-1234-123456789abc';
  const decisions = [];
  const { POST } = load('idcbanksinegration/app/api/v1/payment_approvals/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    sequelize: {},
    '@/app/lib/paymentApprovals': { ...f, decidePayment: async (queueId, expectedVersion, stage, action) => {
      decisions.push({ queueId, expectedVersion, stage, action });
      if (queueId === 'Q2') throw new f.ApprovalError('The approval stage changed.');
      return { bankCode: 'ZICB', status: 'queued' };
    } },
    '@/app/lib/approvalResubmission': {},
    '@/app/lib/bankQueue': {},
    '@/app/lib/bankIntegrations': {},
    '@/app/lib/permissions': load('idcbanksinegration/app/lib/permissions.ts'),
    '@/app/lib/rbac': { isAuthError: () => false, requirePermission: async () => ({ id: 2, role: 'APPROVER' }) },
    '@/app/models/internal/PaymentQueueRequest': {},
    '@/app/models/internal/ApprovalWorkflow': {},
  });
  const q1 = { queueId: 'Q1', version, stage: 0 };
  const q2 = { queueId: 'Q2', version, stage: 1 };
  const submit = items => POST({ json: async () => ({ action: 'approve_bulk', items }) });
  assert.equal((await submit([q1, q1])).status, 400);
  assert.equal(decisions.length, 0);
  assert.deepEqual((await submit([q1, q2])).body.results, [
    { queueId: 'Q1', status: 'queued' }, { queueId: 'Q2', error: 'The approval stage changed.' },
  ]);
  assert.deepEqual(decisions.map(row => [row.stage, row.action, row.expectedVersion]), [[0, 'approve', version], [1, 'approve', version]]);
});

