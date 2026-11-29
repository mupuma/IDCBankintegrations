const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { load } = require('./helpers/portal.cjs');

function fixture({ bank = 'IZB', status = 'approval_returned', originalAttempts = 0 } = {}) {
  class ApprovalError extends Error {
    constructor(message, status = 409) { super(message); this.status = status; }
  }
  class LedgerError extends Error {}
  const original = { paymentId: 'SAGE1', accountName: 'Original name', accountNumber: '0012345', amount: 600, currency: 'ZMW' };
  const priorApproval = { stage: 0, creatorId: 1, decisions: [{ action: 'return', reason: 'Correct beneficiary name' }] };
  const held = { queueId: 'old', paymentId: original.paymentId, bankCode: bank, status, sourceBank: 'SOURCE',
    attempts: originalAttempts, paymentPayload: JSON.stringify(original), approvalSnapshot: JSON.stringify(priorApproval),
    update: async fields => Object.assign(held, fields) };
  const reservations = { queueId: held.queueId, bankCode: bank, update: async fields => Object.assign(reservations, fields) };
  const created = [];
  const audits = [];
  const approval = { status: 'awaiting_approval', approvalSnapshot: JSON.stringify({ stage: 0, creatorId: 2, decisions: [] }) };
  let tail = Promise.resolve();
  const core = load('idcbanksinegration/app/lib/approvalResubmission.ts', {
    './db': { getSequelize: async () => ({ transaction: run => {
      const next = tail.then(() => run({ LOCK: { UPDATE: 'UPDATE' } }));
      tail = next.catch(() => {});
      return next;
    } }) },
    './paymentApprovals': {
      ApprovalError, APPROVAL_RETURNED: 'approval_returned', APPROVAL_REJECTED: 'approval_rejected',
      readApproval: row => JSON.parse(row.approvalSnapshot), preparePaymentApproval: async () => approval,
    },
    './paymentRecoveryPolicy': load('idcbanksinegration/app/lib/paymentRecoveryPolicy.ts'),
    './banks/payloadBuilders': {},
    './sourceAccounts': { resolveSourceBank: async () => ({ accountNumber: '0055' }) },
    './sourceAccountSelection': { sourceSelectionError: () => null },
    './zicb/ledger': {
      LedgerError, documentOf: row => row,
      createH2hRecoveryAttempt: async (payment, source, predecessor, transaction, snapshot) => {
        created.push({ payment, predecessor, ...snapshot });
        return 'new-ledger-queue';
      },
    },
    '../models/internal/ZicbH2hPayment': {
      PaymentDispatchReservation: { findByPk: async key => key === createHash('sha256').update(original.paymentId).digest('hex') ? reservations : null },
      ZicbH2hPayment: { findByPk: async () => ({ state: status, submissionAttempts: originalAttempts }) },
    },
    '../models/internal/PaymentQueueRequest': { PaymentQueueRequest: {
      findOne: async () => held, create: async data => created.push(data),
    } },
    '../models/internal/AuditLog': { AuditLog: { create: async data => audits.push(data) } },
  });
  const submit = (fields = { accountName: 'Correct name' }) => core.resubmitPayment(
    'old', 'Reviewed the beneficiary details', [{ paymentId: original.paymentId, fields }], { id: 2, username: 'operator' },
  );
  return { submit, created, audits, held, reservations, priorApproval, original };
}

test('a returned payment resubmits once across concurrent requests and retains its Sage identity and earlier decision', async () => {
  const f = fixture();
  const results = await Promise.allSettled([f.submit(), f.submit()]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  assert.equal(f.created.length, 1);
  const [next] = f.created;
  assert.equal(next.status, 'awaiting_approval');
  assert.deepEqual(JSON.parse(next.approvalSnapshot).decisions, []);
  assert.equal(f.held.status, 'approval_returned');
  assert.deepEqual(JSON.parse(f.held.approvalSnapshot), { ...f.priorApproval, supersededBy: next.queueId });
  assert.equal(f.reservations.queueId, next.queueId);
  assert.deepEqual(JSON.parse(next.paymentPayload), { ...f.original, accountName: 'Correct name', recoveryOf: 'old' });
  assert.equal(f.audits.length, 1);
});

test('a rejected ZICB payment creates a new held ledger instruction; already attempted payments cannot be resubmitted through approvals', async () => {
  const f = fixture({ bank: 'ZICB', status: 'approval_rejected' });
  assert.equal(await f.submit(), 'new-ledger-queue');
  assert.equal(f.created[0].status, 'awaiting_approval');
  assert.equal(f.reservations.queueId, 'new-ledger-queue');
  const attempted = fixture({ bank: 'ZICB', originalAttempts: 1 });
  await assert.rejects(attempted.submit(), { status: 409 });
  assert.equal(attempted.created.length, 0);
});

test('corrections cannot change the Sage amount', async () => {
  const f = fixture();
  await assert.rejects(f.submit({ amount: '700' }), { status: 400 });
  assert.equal(f.created.length, 0);
});
