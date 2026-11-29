const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers/portal.cjs');

function fixture(stages, bankCode = 'ZICB', configured = true) {
  const workflow = { version: 'VERSION', name: 'Supplier payments', bankCode, sourceBank: '', stages };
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
      ApprovalWorkflow: { findAll: async () => configured ? [{ scope: bankCode + ':', definition: JSON.stringify(workflow) }] : [] },
    },
    '../models/internal/AuditLog': { AuditLog: { create: async values => audits.push(values) } },
    '../models/internal/PaymentQueueRequest': { PaymentQueueRequest: { findOne: async () => row } },
    './permissions': load('idcbanksinegration/app/lib/permissions.ts'),
    '../models/internal/User': { User: { findAll: async () => [1, 2, 3, 4].map(id => ({ id })) } },
    '../models/internal/ZicbH2hPayment': { ZicbH2hPayment: { findByPk: async () => ledger } },
  });
  return {
    ...approvals, row, ledger, audits,
    prepare: async () => Object.assign(row, await approvals.preparePaymentApproval(bankCode, null, 1)),
    decide: (stage, id, action = 'approve', version = 'VERSION', role = 'APPROVER') => approvals.decidePayment(
      'Q1', version, stage, action, 'Reviewed', { id, role, username: 'user' + id },
    ),
  };
}
const stage = (name, approverIds, required = 1) => ({ name, approverIds, required });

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

