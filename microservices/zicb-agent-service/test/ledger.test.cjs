const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { load, applySqlUpdate } = require('../../zanaco-agent-service/test/helpers/portal.cjs');

// Exercise the real ledger orchestration with a transactional in-memory adapter.
// These tests do not claim to validate MySQL/SQL Server locking behavior.
function fixture() {
  const payments = new Map(), events = new Map(), reservations = new Map(), queue = new Map(), sequences = new Map();
  const unique = () => Object.assign(new Error('duplicate'), { name: 'SequelizeUniqueConstraintError' });
  const ops = { lt: Symbol('lt'), lte: Symbol('lte'), or: Symbol('or'), and: Symbol('and'), in: Symbol('in') };
  const matches = (row, where) => Reflect.ownKeys(where).every(key => {
    const value = where[key];
    if (key === ops.or) return value.some(condition => matches(row, condition));
    if (key === ops.and) return value.every(condition => matches(row, condition));
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if (ops.lte in value) return row[key] != null && new Date(row[key]) <= value[ops.lte];
      if (ops.lt in value) return row[key] != null && row[key] < value[ops.lt];
      if (ops.in in value) return value[ops.in].includes(row[key]);
    }
    return row[key] === value;
  });
  const hydrate = data => Object.assign({ updatedAt: new Date() }, data, { save: async function () { this.updatedAt = new Date(); } });
  let tail = Promise.resolve();
  const db = { transaction: (...args) => {
    const run = async () => {
      const snapshots = [payments, events, reservations, queue, sequences].map(map => JSON.parse(JSON.stringify([...map])));
      try { return await args.at(-1)({ LOCK: { UPDATE: 'UPDATE' } }); }
      catch (error) {
        [payments, events, reservations, queue, sequences].forEach((map, i) => { map.clear(); snapshots[i].forEach(([k, v]) => map.set(k, i === 0 || i === 4 ? hydrate(v) : v)); });
        throw error;
      }
    };
    const pending = tail.then(run, run); tail = pending.catch(() => {}); return pending;
  } };
  const models = {
    ZicbPrcnSequence: {
      findOrCreate: async ({ where, defaults }) => { if (!sequences.has(where.year)) sequences.set(where.year, hydrate({ ...defaults })); },
      findByPk: async year => sequences.get(year),
    },
    ZicbH2hPayment: {
      create: async data => { if ([...payments.values()].some(row => row.paymentKey === data.paymentKey)) throw unique(); const row = hydrate({ leaseToken: null, leaseUntil: null, ...data }); payments.set(data.queueId, row); return row; },
      findByPk: async id => payments.get(id),
      findOne: async ({ where }) => [...payments.values()].find(row => matches(row, where)),
      findAll: async ({ where }) => [...payments.values()].filter(row => matches(row, where)),
    },
    ZicbH2hEvent: {
      create: async data => { if (events.has(data.eventId)) throw unique(); events.set(data.eventId, data); },
      findByPk: async id => events.get(id),
      count: async ({ where }) => [...events.values()].filter(row => matches(row, where)).length,
    },
    PaymentDispatchReservation: { create: async data => { if (reservations.has(data.paymentKey)) throw unique(); reservations.set(data.paymentKey, data); } },
  };
  const mocks = {
    'sequelize': { Op: ops, Transaction: { ISOLATION_LEVELS: { READ_COMMITTED: 'READ COMMITTED' } } },
    '../paymentDispatchSchedule': load('idcbanksinegration/app/lib/paymentDispatchSchedule.ts'),
    '../paymentProcessedAt': load('idcbanksinegration/app/lib/paymentProcessedAt.ts'),
    '../db': { connectDatabase: async () => {}, getSequelize: async () => db },
    '@/app/models/internal/ZicbH2hPayment': models,
    '@/app/models/internal/PaymentQueueRequest': { PaymentQueueRequest: { create: async data => queue.set(data.queueId, data), update: async (data, options) => applySqlUpdate(queue.get(options.where.queueId), data) } },
    '../paymentPostGuard': { findExistingPaymentPost: async () => null },
    './config': { sourceProfile: () => ({ profileId: 'test', currency: 'ZMW', regionCode: 'TEST', amountScale: 2, channels: ['RTGS', 'DDACC', 'INTERNAL'], cashbookAccount: '4000' }), reconcileDelay: () => 60000 },
  };
  const filename = path.resolve(__dirname, '../../../idcbanksinegration/app/lib/zicb/ledger.ts');
  const module = new Module(filename); module.filename = filename; module.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = module.require.bind(module);
  module.require = id => mocks[id] || original(id);
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, filename);
  const payment = { paymentId: 'SAGE-1', transactionType: 'RTGS', amount: 27.51, currency: 'ZMW', accountNumber: '0011223', accountName: 'Test', swiftCode: 'TESTZMLX', sortCode: '010001', transactionDate: '2026-09-07', remarks: 'Payment' };
  return { ledger: module.exports, payments, events, reservations, queue, sequences, payment };
}
test('accepted payments poll automatically, survive temporary failures, and update the queue without another submission', async () => {
  const f = fixture();
  const original = await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const submit = await f.ledger.claimH2hWork();
  assert.equal(submit.action, 'submit');
  await f.ledger.reportH2hWork(submit.queueId, submit.leaseToken, { state: 'accepted' });
  const row = f.payments.get(original.queueId);
  assert.equal(f.queue.get(row.queueId).status, 'accepted');
  assert.ok(new Date(row.nextRun).getTime() - Date.now() > 59000);
  assert.equal(await f.ledger.claimH2hWork(), null);
  for (const outcome of [
    { state: 'accepted', rawStatus: 'processing' },
    { state: 'unknown', error: 'Temporary bank status failure' },
    { state: 'paid', bankRef: 'BANK-FINAL', rawStatus: 'completed' },
  ]) {
    row.nextRun = new Date(0);
    const poll = await f.ledger.claimH2hWork();
    assert.equal(poll.action, 'reconcile');
    assert.deepEqual(poll.batch, submit.batch);
    await f.ledger.reportH2hWork(poll.queueId, poll.leaseToken, outcome);
    assert.equal(f.queue.get(row.queueId).status, outcome.state);
  }
  assert.equal(JSON.parse(row.document).submissionAttempts, 1);
  assert.equal(await f.ledger.claimH2hWork(), null);
  assert.equal(JSON.parse(row.document).accounting, 'not_required');
  assert.equal(JSON.parse(f.queue.get(row.queueId).responsePayload).bankRef, 'BANK-FINAL');
  assert.equal(f.queue.get(row.queueId).status, 'paid');
});

test('three status checks exhaust the budget, including historical checks and an expired lease', async () => {
  const f = fixture();
  await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const submit = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(submit.queueId, submit.leaseToken, { state: 'unknown' });
  const row = f.payments.get(submit.queueId);

  for (let i = 0; i < 2; i++) {
    row.nextRun = new Date(0);
    const poll = await f.ledger.claimH2hWork();
    await f.ledger.reportH2hWork(poll.queueId, poll.leaseToken, { state: 'unknown' });
  }
  row.statusChecks = null; // A payment created before the counter was introduced.
  row.nextRun = new Date(0);
  assert.equal((await f.ledger.claimH2hWork()).action, 'reconcile');
  assert.equal(row.statusChecks, 3);

  row.leaseUntil = new Date(0);
  row.nextRun = new Date(0);
  assert.equal(await f.ledger.claimH2hWork(), null);
  assert.equal(row.nextRun, null);
  row.updatedAt = new Date(0);
  assert.equal(await f.ledger.claimH2hWork(), null);
  assert.equal(row.state, 'unknown');
  await assert.rejects(f.ledger.recoverH2hInstruction(row.queueId, 'check_status', { LOCK: { UPDATE: 'UPDATE' } }),
    /three bank-status checks have been used/);
});

test('a callback queues one final check after the three periodic checks are exhausted', async () => {
  const f = fixture();
  const { queueId, prcn_number } = await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const submit = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(queueId, submit.leaseToken, { state: 'accepted' });
  const row = f.payments.get(queueId);
  for (let i = 0; i < 3; i++) {
    row.nextRun = new Date(0);
    const poll = await f.ledger.claimH2hWork();
    await f.ledger.reportH2hWork(queueId, poll.leaseToken, { state: 'unknown', error: 'Bank status unavailable' });
  }
  assert.equal(row.nextRun, null);
  row.updatedAt = new Date(0);
  assert.equal(await f.ledger.claimH2hWork(), null);
  const callback = {
    prcn_number, status_code: 200, bankRef: 'BANK-CALLBACK', ext_batch_ref_no: row.reference,
  };
  await f.ledger.receiveH2hCallback('RTGS', callback);
  assert.equal(f.queue.get(queueId).status, 'paid');
  const final = await f.ledger.claimH2hWork();
  assert.equal(final.action, 'reconcile');
  assert.deepEqual(final.batch, submit.batch);
  assert.equal(row.statusChecks, 3);
  await assert.rejects(f.ledger.receiveH2hCallback('RTGS', callback), { code: 'duplicate_reference' });
  assert.equal(await f.ledger.claimH2hWork(), null);
  await f.ledger.reportH2hWork(queueId, final.leaseToken, { state: 'unknown' });
  assert.equal(f.queue.get(queueId).status, 'paid');
  assert.equal(await f.ledger.claimH2hWork(), null);
});

test('manual accepted-payment status recovery immediately reconciles and applies the new bank outcome', async () => {
  const f = fixture();
  await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const submit = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(submit.queueId, submit.leaseToken, { state: 'accepted' });
  const row = f.payments.get(submit.queueId);
  row.nextRun = new Date(Date.now() + 7200000);
  await f.ledger.recoverH2hInstruction(row.queueId, 'check_status', { LOCK: { UPDATE: 'UPDATE' } });
  const poll = await f.ledger.claimH2hWork();
  assert.equal(poll.action, 'reconcile');
  assert.deepEqual(poll.batch, submit.batch);
  await f.ledger.reportH2hWork(poll.queueId, poll.leaseToken, { state: 'paid', bankRef: 'RECOVERED-BANK-REF', rawStatus: 'completed' });
  assert.equal(f.queue.get(row.queueId).status, 'paid');
  assert.equal(JSON.parse(f.queue.get(row.queueId).responsePayload).bankStatus, 'completed');
  assert.equal(JSON.parse(row.document).submissionAttempts, 1);
});

test('old accepted/unknown schedules are picked up after one interval without taking active leases', async () => {
  for (const state of ['accepted', 'unknown']) {
    const f = fixture();
    await f.ledger.enqueueH2h(f.payment, 'SOURCE');
    const submit = await f.ledger.claimH2hWork();
    await f.ledger.reportH2hWork(submit.queueId, submit.leaseToken, { state });
    const row = f.payments.get(submit.queueId);
    row.nextRun = new Date(Date.now() + 7200000);
    assert.equal(await f.ledger.claimH2hWork(), null);
    row.updatedAt = new Date(Date.now() - 61000);
    row.leaseUntil = new Date(Date.now() + 300000);
    assert.equal(await f.ledger.claimH2hWork(), null);
    row.leaseUntil = null;
    const results = await Promise.all([f.ledger.claimH2hWork(), f.ledger.claimH2hWork()]);
    const claimed = results.filter(Boolean);
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].action, 'reconcile');
    assert.equal(claimed[0].batch.reference, submit.batch.reference);
  }
});

test('automatic status failure stops polling and does not start accounting', async () => {
  const f = fixture();
  await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const submit = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(submit.queueId, submit.leaseToken, { state: 'accepted' });
  const row = f.payments.get(submit.queueId);
  row.nextRun = new Date(0);
  const poll = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(poll.queueId, poll.leaseToken, { state: 'failed', error: 'Bank confirmed failure' });
  assert.equal(f.queue.get(row.queueId).status, 'failed');
  assert.equal(row.nextRun, null);
  row.updatedAt = new Date(0);
  assert.equal(await f.ledger.claimH2hWork(), null);
});

test('annual PRCN counter allocates unique sequential references for concurrent payments', async () => {
  const f = fixture();
  const year = Number(new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Africa/Johannesburg' }).format(new Date()));
  f.sequences.set(year - 1, { lastValue: 99999 });
  const results = await Promise.all(Array.from({ length: 5 }, (_, index) => f.ledger.enqueueH2h({ ...f.payment, paymentId: `PAY-${index}` }, 'SOURCE')));
  assert.deepEqual(results.map(result => result.prcn_number), Array.from({ length: 5 }, (_, index) => `IDC-${year}-${String(index + 1).padStart(5, '0')}`));
  assert.equal(f.sequences.get(year).lastValue, 5);
  f.sequences.get(year).lastValue = 99999;
  await assert.rejects(() => f.ledger.enqueueH2h({ ...f.payment, paymentId: 'EXHAUSTED' }, 'SOURCE'), /sequence exhausted/);
  assert.equal(f.payments.size, 5);
  assert.equal(f.reservations.size, 5);
});

test('a configured PRCN prefix keeps the existing annual sequence and stored references', async t => {
  const previous = process.env.ZICB_H2H_PRCN_PREFIX;
  t.after(() => {
    if (previous === undefined) delete process.env.ZICB_H2H_PRCN_PREFIX;
    else process.env.ZICB_H2H_PRCN_PREFIX = previous;
  });
  delete process.env.ZICB_H2H_PRCN_PREFIX;
  const f = fixture();
  const original = await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  process.env.ZICB_H2H_PRCN_PREFIX = 'INF';
  const next = await f.ledger.enqueueH2h({ ...f.payment, paymentId: 'SAGE-2' }, 'SOURCE');
  assert.match(original.prcn_number, /^IDC-\d{4}-00001$/);
  assert.match(next.prcn_number, /^INF-\d{4}-00002$/);
  assert.equal(f.payments.get(original.queueId).prcn, original.prcn_number);
});

test('confirmed never-sent recovery requeues the original reference and refuses active or paid instructions', async () => {
  const f = fixture();
  await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const work = await f.ledger.claimH2hWork();
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const row = f.payments.get(work.queueId);
  row.state = 'unknown';
  await assert.rejects(() => f.ledger.recoverH2hInstruction(work.queueId, 'repost_not_sent', transaction), /still processing/);
  row.leaseUntil = null;
  await f.ledger.recoverH2hInstruction(work.queueId, 'repost_not_sent', transaction);
  assert.equal(row.state, 'queued');
  const next = await f.ledger.claimH2hWork();
  assert.equal(next.action, 'submit');
  assert.deepEqual(next.batch, work.batch);
  assert.equal(next.queueId, work.queueId);
  assert.ok([...f.events.values()].some(event => event.kind === 'operator_repost_not_sent'));
  row.state = 'paid'; row.leaseUntil = null;
  await assert.rejects(() => f.ledger.recoverH2hInstruction(work.queueId, 'repost_not_sent', transaction), /Only unresolved/);
});

test('concurrent submissions reserve one payment and commit one canonical queue record', async () => {
  const f = fixture();
  const results = await Promise.allSettled([f.ledger.enqueueH2h(f.payment, 'SOURCE'), f.ledger.enqueueH2h(f.payment, 'SOURCE')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.payments.size, 1); assert.equal(f.queue.size, 1); assert.equal(f.reservations.size, 1);
  assert.match([...f.payments.values()][0].prcn, /^IDC-\d{4}-00001$/);
  assert.equal(JSON.parse([...f.queue.values()][0].paymentPayload).h2hProtocol, 'h2h-v1');
});

test('operator connection retry requires not-sent authentication proof and preserves the instruction reference', async () => {
  const f = fixture();
  await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const work = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(work.queueId, work.leaseToken, { state: 'rejected', notSent: true, notSentReason: 'authentication' });
  await f.ledger.recoverH2hInstruction(work.queueId, 'retry_connection', { LOCK: { UPDATE: 'UPDATE' } });
  const next = await f.ledger.claimH2hWork();
  assert.equal(next.action, 'submit');
  assert.equal(next.batch.reference, work.batch.reference);
  assert.equal(f.payments.size, 1);
});

test('operator status recovery of unknown payments only claims reconciliation', async () => {
  const f = fixture();
  await f.ledger.enqueueH2h(f.payment, 'SOURCE'); const work = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(work.queueId, work.leaseToken, { state: 'unknown' });
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  await assert.rejects(f.ledger.recoverH2hInstruction(work.queueId, 'retry_connection', transaction), /no recorded proof/);
  await f.ledger.recoverH2hInstruction(work.queueId, 'check_status', transaction);
  const next = await f.ledger.claimH2hWork();
  assert.equal(next.action, 'reconcile'); assert.equal(next.batch.reference, work.batch.reference);
});

test('active H2H leases cannot be overridden by portal controls', async () => {
  const f = fixture(); await f.ledger.enqueueH2h(f.payment, 'SOURCE'); const work = await f.ledger.claimH2hWork();
  await assert.rejects(f.ledger.recoverH2hInstruction(work.queueId, 'check_status', { LOCK: { UPDATE: 'UPDATE' } }), /still processing/);
});

test('corrected H2H attempts get new bank and accounting identities while preserving the original', async () => {
  const f = fixture(); const original = await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const before = JSON.stringify(f.payments.get(original.queueId));
  const next = await f.ledger.createH2hRecoveryAttempt({ ...f.payment, accountName: 'Corrected' }, 'SOURCE', original.queueId, { LOCK: { UPDATE: 'UPDATE' } });
  assert.equal(f.payments.size, 2); assert.equal(f.queue.size, 2);
  assert.equal(JSON.stringify(f.payments.get(original.queueId)), before);
  const row = f.payments.get(next), doc = JSON.parse(row.document);
  assert.notEqual(row.reference, original.reference); assert.notEqual(row.prcn, original.prcn_number);
  assert.match(row.prcn, /^IDC-\d{4}-00002$/);
  assert.equal(doc.payment.paymentId, f.payment.paymentId); assert.equal(doc.payment.amount, f.payment.amount);
  assert.equal(doc.recoveryOf, original.queueId);
});
test('expired submission lease becomes unknown and never claims another send', async () => {
  const f = fixture(); await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const first = await f.ledger.claimH2hWork(); assert.equal(first.action, 'submit');
  const row = f.payments.get(first.queueId); row.leaseUntil = new Date(0); row.nextRun = new Date(0);
  assert.equal(await f.ledger.claimH2hWork(), null); assert.equal(row.state, 'unknown');
  row.nextRun = new Date(0);
  const recovered = await f.ledger.claimH2hWork();
  assert.equal(recovered.action, 'reconcile'); assert.equal(recovered.batch.reference, first.batch.reference);
});
test('callback before submission report remains paid with bank responses saved locally', async () => {
  const f = fixture(); await f.ledger.enqueueH2h(f.payment, 'SOURCE'); const work = await f.ledger.claimH2hWork();
  const callback = { reference: work.batch.reference, prcn_number: work.batch.transactions[0].prcn_number, status_code: 200, bankRef: 'BANK1' };
  await f.ledger.receiveH2hCallback('RTGS', callback);
  assert.equal(await f.ledger.claimH2hWork(), null);
  await f.ledger.reportH2hWork(work.queueId, work.leaseToken, { state: 'accepted' });
  assert.equal(f.payments.get(work.queueId).state, 'paid');
  const final = await f.ledger.claimH2hWork();
  assert.equal(final.action, 'reconcile');
  await f.ledger.reportH2hWork(work.queueId, final.leaseToken, { state: 'failed' });
  assert.equal(f.payments.get(work.queueId).state, 'needs_review');
  assert.equal(await f.ledger.claimH2hWork(), null);
  const response = JSON.parse(f.queue.get(work.queueId).responsePayload);
  assert.equal(response.bankRef, 'BANK1');
  assert.ok(Number.isFinite(Date.parse(response.outcomeRecordedAt)));
  assert.deepEqual(response.bankCallback, callback);
  assert.equal(response.accountingStatus, 'not_required');
});
test('duplicate callbacks and retried reports are durably deduplicated', async () => {
  const f = fixture(); await f.ledger.enqueueH2h(f.payment, 'SOURCE'); const work = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(work.queueId, work.leaseToken, { state: 'accepted' });
  const size = f.events.size;
  await f.ledger.reportH2hWork(work.queueId, work.leaseToken, { state: 'accepted' }); assert.equal(f.events.size, size);
  const body = { reference: work.batch.reference, prcn_number: work.batch.transactions[0].prcn_number, status_code: 200, bankRef: 'BANK1' };
  await f.ledger.receiveH2hCallback('RTGS', body);
  await assert.rejects(f.ledger.receiveH2hCallback('RTGS', body), error => error.status === 409);
  await assert.rejects(f.ledger.receiveH2hCallback('RTGS', { ...body, reference: 'BANK1' }), error => error.status === 409);
  assert.equal(f.payments.get(work.queueId).state, 'paid');
});
test('callback matches the PRCN on the submitted channel when the bank echoes its own reference', async () => {
  const f = fixture(); await f.ledger.enqueueH2h(f.payment, 'SOURCE'); const work = await f.ledger.claimH2hWork();
  const body = { reference: 'BANK1', prcn_number: work.batch.transactions[0].prcn_number, status_code: 200, bankRef: 'BANK1', message: null };
  await assert.rejects(f.ledger.receiveH2hCallback('DDACC', body), { status: 404 });
  await assert.rejects(f.ledger.receiveH2hCallback('RTGS', { ...body, prcn_number: 'UNKNOWN' }), { status: 404 });
  await f.ledger.receiveH2hCallback('RTGS', body);
  assert.equal(f.payments.get(work.queueId).state, 'paid');
  const response = JSON.parse(f.queue.get(work.queueId).responsePayload);
  assert.equal(response.reference, work.batch.reference);
  assert.deepEqual(response.bankCallback, body);
});
test('callback can recover an unknown PRCN using the exact submitted batch reference on the same channel', async () => {
  const f = fixture();
  await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const work = await f.ledger.claimH2hWork();
  const body = { reference: work.batch.reference, prcn_number: 'JN-001-TEST124', status_code: 200, bankRef: '001HHRT252250043' };
  await assert.rejects(f.ledger.receiveH2hCallback('DDACC', body), { status: 404 });
  await f.ledger.receiveH2hCallback('RTGS', body);
  const row = f.payments.get(work.queueId);
  assert.equal(row.state, 'paid');
  assert.equal(row.prcn, work.batch.transactions[0].prcn_number);
  assert.deepEqual(JSON.parse(row.document).bankCallback, body);
  await assert.rejects(f.ledger.receiveH2hCallback('RTGS', body), { code: 'duplicate_reference' });
});

test('a callback carrying identifiers for two payments changes neither', async () => {
  const f = fixture();
  await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const first = await f.ledger.claimH2hWork();
  await f.ledger.enqueueH2h({ ...f.payment, paymentId: 'SAGE-2' }, 'SOURCE');
  const second = await f.ledger.claimH2hWork();
  const body = { reference: first.batch.reference, prcn_number: second.batch.transactions[0].prcn_number, status_code: 200, bankRef: 'BANK1' };
  await assert.rejects(f.ledger.receiveH2hCallback('RTGS', body), { code: 'callback_reference_conflict' });
  assert.equal(f.payments.get(first.queueId).state, 'submitting');
  assert.equal(f.payments.get(second.queueId).state, 'submitting');
});

test('conflicting outcomes hold the payment for review and prevent accounting', async () => {
  const f = fixture(); await f.ledger.enqueueH2h(f.payment, 'SOURCE'); const work = await f.ledger.claimH2hWork();
  const body = { reference: work.batch.reference, prcn_number: work.batch.transactions[0].prcn_number, status_code: 200, bankRef: 'BANK1' };
  await f.ledger.receiveH2hCallback('RTGS', body);
  const firstProcessedAt = f.queue.get(work.queueId).processedAt.toISOString();
  await f.ledger.receiveH2hCallback('RTGS', { ...body, status_code: 400, bankRef: '' });
  assert.equal(f.payments.get(work.queueId).state, 'needs_review'); assert.equal(await f.ledger.claimH2hWork(), null);
  assert.equal(f.queue.get(work.queueId).processedAt.toISOString(), firstProcessedAt);
});
test('legacy paid accounting retries are drained locally without invoking a writer', async () => {
  const f = fixture(); await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const send = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(send.queueId, send.leaseToken, { state: 'accepted' });
  await f.ledger.receiveH2hCallback('RTGS', { reference: send.batch.reference, prcn_number: send.batch.transactions[0].prcn_number, status_code: 200, bankRef: 'BANK1' });
  const final = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(final.queueId, final.leaseToken, { state: 'paid', bankRef: 'BANK1' });
  const row = f.payments.get(send.queueId), doc = JSON.parse(row.document);
  doc.accounting = 'retry'; doc.accountingError = 'Old Sage error';
  row.document = JSON.stringify(doc); row.nextRun = new Date(0);
  assert.equal(await f.ledger.claimH2hWork(), null);
  assert.equal(row.state, 'paid');
  assert.equal(row.nextRun, null);
  assert.equal(JSON.parse(row.document).accounting, 'not_required');
  let writes = 0;
  await assert.rejects(f.ledger.withAccountingLease(send.queueId, 'old-lease', async () => { writes++; return { posted: true }; }), /Sage posting is disabled/);
  assert.equal(writes, 0);
});

test('paid items cannot retry Sage accounting or submit another bank payment', async () => {
  const f = fixture(); await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const send = await f.ledger.claimH2hWork();
  await f.ledger.reportH2hWork(send.queueId, send.leaseToken, { state: 'accepted' });
  await f.ledger.receiveH2hCallback('RTGS', { reference: send.batch.reference, prcn_number: send.batch.transactions[0].prcn_number, status_code: 200, bankRef: 'BANK-PAID' });
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  for (const action of ['retry_connection', 'check_status', 'retry_accounting']) {
    await assert.rejects(f.ledger.recoverH2hInstruction(send.queueId, action, transaction));
  }
  const final = await f.ledger.claimH2hWork();
  assert.equal(final.action, 'reconcile');
  await f.ledger.reportH2hWork(final.queueId, final.leaseToken, { state: 'paid', bankRef: 'BANK-PAID' });
  assert.equal(await f.ledger.claimH2hWork(), null);
  assert.equal(f.payments.get(send.queueId).state, 'paid');
});

test('H2H agents cannot claim a payment awaiting portal approval', async () => {
  const f = fixture();
  const payment = await f.ledger.enqueueH2h(f.payment, 'SOURCE', {
    status: 'awaiting_approval', approvalSnapshot: '{"stage":0}',
  });
  assert.equal(f.queue.get(payment.queueId).status, 'awaiting_approval');
  assert.equal(f.payments.get(payment.queueId).nextRun, null);
  assert.equal(await f.ledger.claimH2hWork(), null);
});

test('an overdue scheduled ZICB payment cannot be claimed on a closed day', async () => {
  const f = fixture();
  const payment = await f.ledger.enqueueH2h(f.payment, 'SOURCE');
  const saved = f.payments.get(payment.queueId);
  const { currentDayMask, nextDispatchAt } = load('idcbanksinegration/app/lib/paymentDispatchSchedule.ts');
  const today = currentDayMask(new Date());
  const permitted = today === 1 ? 2 : 1;
  saved.document = JSON.stringify({ ...JSON.parse(saved.document), dispatchWeekdays: permitted });
  saved.nextRun = new Date(0);
  assert.equal(await f.ledger.claimH2hWork(), null);
  assert.equal(saved.state, 'queued');
  const scheduled = Date.parse(saved.nextRun);
  assert.equal(scheduled, nextDispatchAt(new Date(), permitted).getTime());
});
