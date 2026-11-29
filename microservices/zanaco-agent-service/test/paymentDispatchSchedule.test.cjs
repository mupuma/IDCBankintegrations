const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers/portal.cjs');
const { nextDispatchAt, dispatchMask, dispatchIsEligible, dispatchDatedPayment, validDispatchSchedule } =
  load('idcbanksinegration/app/lib/paymentDispatchSchedule.ts');

test('Sunday approval moves to Monday midnight in Lusaka and cannot dispatch earlier', () => {
  const sunday = new Date('2026-11-29T11:00:00Z');
  const dispatchWeekdays = dispatchMask([1, 2, 3, 4, 5, 6]);
  const dispatchNotBefore = nextDispatchAt(sunday, dispatchWeekdays);
  assert.equal(dispatchNotBefore.toISOString(), '2026-11-29T22:00:00.000Z');
  assert.equal(dispatchIsEligible({ dispatchWeekdays, dispatchNotBefore }, sunday), false);
  assert.equal(dispatchIsEligible({ dispatchWeekdays, dispatchNotBefore }, dispatchNotBefore), true);
  assert.equal(dispatchIsEligible({ dispatchWeekdays, dispatchNotBefore }, new Date('2026-12-06T10:00:00Z')), false);
});

test('Saturday can be configured as a working day and next-day mode always skips the approval day', () => {
  const friday = new Date('2026-11-27T11:00:00Z');
  const mask = dispatchMask([1, 2, 3, 4, 5, 6]);
  assert.equal(nextDispatchAt(friday, mask).toISOString(), friday.toISOString());
  assert.equal(nextDispatchAt(friday, mask, true).toISOString(), '2026-11-27T22:00:00.000Z');
  assert.equal(validDispatchSchedule({ days: [], mode: 'when_open' }), false);
  assert.equal(validDispatchSchedule({ days: [1, 1], mode: 'when_open' }), false);
});

test('scheduled bank instructions move an expired value date forward without changing the saved Sage payment', () => {
  const now = new Date('2026-11-29T22:05:00Z');
  const payment = { paymentId: 'SAGE1', transactionDate: '2026-11-27', amount: 50 };
  assert.deepEqual(dispatchDatedPayment(payment, now), { ...payment, transactionDate: '2026-11-30' });
  assert.equal(payment.transactionDate, '2026-11-27');
  const batch = { request: { valueDate: '2026-11-27', items: [{ amount: 50, valueDate: '2026-11-27' }] } };
  assert.equal(dispatchDatedPayment(batch, now).request.items[0].valueDate, '2026-11-30');
});
