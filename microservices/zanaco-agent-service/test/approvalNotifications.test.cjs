const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers/portal.cjs');
const template = load('idcbanksinegration/app/lib/approvalEmailTemplate.ts');

function fixture(stages) {
  const snapshot = { creatorId: 9, stage: 0, decisions: [], workflow: { stages } };
  const row = {
    queueId: 'pending', paymentId: 'SAGE-001', bankCode: 'ZICB', approvalSnapshot: JSON.stringify(snapshot),
    approvalMailNextAt: new Date(0), update: async values => Object.assign(row, values),
  };
  const sent = [];
  let fail = false;
  const worker = load('idcbanksinegration/app/lib/approvalNotifications.ts', {
    'node:fs/promises': { readFile: async () => Buffer.from('logo') },
    './db': { getSequelize: async () => ({ transaction: run => run({ LOCK: { UPDATE: 'UPDATE' } }) }) },
    './paymentApprovals': {
      AWAITING_APPROVAL: 'awaiting_approval', readApproval: value => JSON.parse(value.approvalSnapshot),
      approvalScope: () => 'ZICB:',
      stageApproverIds: approval => approval.workflow.stages[approval.stage].approverIds,
      canDecide: (approval, user) => approval.workflow.stages[approval.stage].approverIds.includes(user.id) && user.role === 'APPROVER',
    },
    './approvalEmailTemplate': template,
    './loginSmtp': { normalizeEmail: value => value, sendLoginEmail: async (_smtp, to, subject, _text, presentation) => {
      if (fail && to === 'second@example.test') throw new Error('SMTP retry');
      sent.push({ to, subject, presentation });
    } },
    '../models/internal/LoginOtp': { LoginSmtpSettings: { findByPk: async () => ({ configuration: '{}' }) } },
    '../models/internal/ApprovalWorkflow': { ApprovalWorkflow: { findByPk: async () => null } },
    '../models/internal/PaymentQueueRequest': { PaymentQueueRequest: {
      findOne: async ({ where }) => where.queueId || (row.approvalMailNextAt && row.approvalMailNextAt <= new Date()) ? row : null,
    } },
    '../models/internal/User': { User: { findAll: async () => [
      { id: 1, role: 'APPROVER', email: 'first@example.test' },
      { id: 2, role: 'APPROVER', email: 'second@example.test' },
      { id: 3, role: 'OPERATOR', email: 'operator@example.test' },
    ] } },
  });
  return { ...worker, row, sent, fail: value => { fail = value; } };
}

test('ordered workflows email each assigned approver only when their stage opens', async () => {
  const f = fixture([{ name: 'Finance', approverIds: [1] }, { name: 'Treasury', approverIds: [2] }]);
  await f.deliverPendingApprovals();
  await f.deliverPendingApprovals();
  assert.deepEqual(f.sent.map(email => email.to), ['first@example.test']);
  const previous = JSON.parse(f.row.approvalSnapshot);
  f.row.approvalSnapshot = JSON.stringify({ ...previous, stage: 1, mail: undefined });
  f.row.approvalMailNextAt = new Date(0);
  await f.deliverPendingApprovals();
  assert.deepEqual(f.sent.map(email => email.to), ['first@example.test', 'second@example.test']);
  assert.match(f.sent[1].presentation.html, /Treasury/);
  assert.match(f.sent[1].presentation.html, /cid:portal-logo/);
});

test('shared stages address all eligible approvers individually and retain successful sends across a retry', async () => {
  const f = fixture([{ name: 'Approval', approverIds: [1, 2, 3] }]);
  f.fail(true);
  await f.deliverPendingApprovals();
  assert.deepEqual(f.sent.map(email => email.to), ['first@example.test']);
  assert.ok(f.row.approvalMailNextAt > new Date());
  const snapshot = JSON.parse(f.row.approvalSnapshot);
  f.row.approvalSnapshot = JSON.stringify({ ...snapshot, mail: { ...snapshot.mail, retry: {} } });
  f.row.approvalMailNextAt = new Date(0);
  f.fail(false);
  await f.deliverPendingApprovals();
  assert.deepEqual(f.sent.map(email => email.to), ['first@example.test', 'second@example.test']);
  assert.equal(f.row.approvalMailNextAt, null);
});

test('the email escapes payment data and links only to the configured portal', () => {
  const link = template.approvalInboxUrl('https://portal.example.test');
  assert.equal(link, 'https://portal.example.test/bank_details/payment_approvals');
  assert.equal(template.approvalInboxUrl('javascript:alert(1)'), null);
  const email = template.approvalEmail({ name: 'IDC', accent: '#163328' }, '<reference>', 'ZICB', 'A & B', link);
  assert.match(email.html, /&lt;reference&gt;/);
  assert.match(email.html, /A &amp; B/);
  assert.match(email.text, /<reference>/);
});
