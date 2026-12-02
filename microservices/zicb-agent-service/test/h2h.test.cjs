const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
// Compile only pure modules in this test process; never import the running server.
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText, filename);
const contract = require('../../../shared/zicb-h2h');
const { H2hClient } = require('../src/h2hClient.ts');
const { processH2hWork, HttpWorkPortal } = require('../src/h2hRunner.ts');
const { handleBankCallback } = require('../src/h2hCallback.ts');
const security = require('../../../idcbanksinegration/app/lib/zicb/security.ts');
const { sourceProfile, reconcileDelay } = require('../../../idcbanksinegration/app/lib/zicb/config.ts');

test('ZICB submission reports the field errors from the bank response', () => {
  const summary = '1 prcn_numbers items has validation errors';
  const fieldError = 'transaction_remarks must be at most 35 characters';
  const response = {
    error: 'items_failed_validation',
    message: summary,
    info: [{ errors: [{ message: fieldError }, { message: fieldError }, { message: ' ' }] }],
  };
  assert.equal(contract.bankValidationError(response), fieldError);
  assert.equal(contract.submissionOutcome(422, response).error, fieldError);
  assert.equal(contract.submissionOutcome(422, { ...response, info: [null, { errors: [null] }] }).error, summary);
});

test('automatic status polling defaults to one minute and preserves configured longer intervals', () => {
  const previous = process.env.ZICB_H2H_RECONCILE_MS;
  try {
    delete process.env.ZICB_H2H_RECONCILE_MS;
    assert.equal(reconcileDelay(), 60000);
    for (const invalid of ['bad', '0', '-1', '1000', 'Infinity']) {
      process.env.ZICB_H2H_RECONCILE_MS = invalid;
      assert.equal(reconcileDelay(), 60000);
    }
    process.env.ZICB_H2H_RECONCILE_MS = '120000';
    assert.equal(reconcileDelay(), 120000);
  } finally {
    if (previous === undefined) delete process.env.ZICB_H2H_RECONCILE_MS;
    else process.env.ZICB_H2H_RECONCILE_MS = previous;
  }
});
// Keep routine test output structured; enable readable diagnostics in its own test.
process.env.ZICB_H2H_LOG_HTTP = 'false';

test('readable HTTP logs include the exact request and response text and headers without auth secrets', async () => {
  const originalInfo = console.info;
  const previous = process.env.ZICB_H2H_LOG_HTTP;
  const logs = [];
  console.info = line => logs.push(line);
  delete process.env.ZICB_H2H_LOG_HTTP; // Production default is enabled.
  const responseBody = ' { "transactions": [{"amount":2500,"account_number":"00123456789"}] }\n';
  const payload = { reference: 'original-reference', amount: 2500, account_number: '00123456789' };
  let nonJson = false;
  const bank = new H2hClient({ test: profile }, async url => url.includes('/auth/')
    ? new Response(JSON.stringify({ access_token: 'do-not-log-token', token_type: 'Bearer', expires_in: 3600 }))
    : new Response(nonJson ? '<html>upstream failure</html>\n' : responseBody,
      { status: nonJson ? 500 : 200, headers: { 'x-request-id': 'bank-trace-id', 'set-cookie': 'private-cookie' } }));
  try {
    await bank.authenticated('test', `${profile.rtgsUrl}/send-money`, 'POST', payload);
    const request = logs.find(line => line.includes(' REQUEST\n'));
    const response = logs.find(line => line.includes(' RESPONSE ('));
    assert.ok(request.includes(JSON.stringify(payload)));
    assert.ok(request.includes(`POST ${profile.rtgsUrl}/send-money`));
    assert.ok(response.includes('\n' + responseBody + '\n'));
    assert.ok(response.includes('HTTP 200'));
    assert.ok(response.includes('x-request-id: bank-trace-id'));
    assert.ok(response.includes('set-cookie: [REDACTED]'));
    nonJson = true;
    await bank.authenticated('test', `${profile.rtgsUrl}/send-money`, 'POST', payload);
    assert.ok(logs.some(line => line.includes('HTTP 500') && line.includes('<html>upstream failure</html>\n')));
    for (const secret of ['do-not-log-token', profile.clientSecret, 'private-cookie']) assert.equal(logs.join('\n').includes(secret), false);
    process.env.ZICB_H2H_LOG_HTTP = 'false';
    const count = logs.filter(line => line.includes(' REQUEST\n')).length;
    await bank.authenticated('test', `${profile.rtgsUrl}/send-money`, 'POST', payload);
    assert.equal(logs.filter(line => line.includes(' REQUEST\n')).length, count);
  } finally {
    console.info = originalInfo;
    if (previous === undefined) delete process.env.ZICB_H2H_LOG_HTTP;
    else process.env.ZICB_H2H_LOG_HTTP = previous;
  }
});

test('raw response diagnostics preserve exact JSON and non-JSON text, are opt-in and exclude authentication', async () => {
  const previous = process.env.ZICB_H2H_LOG_RAW_RESPONSES;
  const originalInfo = console.info;
  const logs = [];
  console.info = line => logs.push(JSON.parse(line));
  let raw = ' { "transactions": [], "account_number": "0012345678901" }\n';
  const bank = new H2hClient({ test: profile }, async url => new Response(url.includes('/auth/')
    ? JSON.stringify({ access_token: 'private-token', token_type: 'Bearer', expires_in: 3600 }) : raw));
  try {
    delete process.env.ZICB_H2H_LOG_RAW_RESPONSES;
    await bank.lookup('test', 'RTGS', 'show/currencies');
    assert.equal(logs.some(log => log.event === 'bank_response_raw'), false);
    process.env.ZICB_H2H_LOG_RAW_RESPONSES = 'true';
    await bank.verifyToken('test');
    assert.equal(logs.some(log => log.event === 'bank_response_raw'), false);
    await bank.lookup('test', 'RTGS', 'show/currencies');
    assert.equal(logs.at(-1).rawBody, raw);
    raw = '<html>Bank error\n' + 'x'.repeat(1000) + '</html>';
    await bank.lookup('test', 'RTGS', 'show/currencies');
    assert.equal(logs.at(-1).rawBody, raw);
    assert.equal(JSON.stringify(logs).includes('private-token'), false);
  } finally {
    console.info = originalInfo;
    if (previous === undefined) delete process.env.ZICB_H2H_LOG_RAW_RESPONSES;
    else process.env.ZICB_H2H_LOG_RAW_RESPONSES = previous;
  }
});

test('bank logs expose rejection and TLS causes without credentials or full response bodies', async () => {
  const originalInfo = console.info;
  const logs = [];
  console.info = line => logs.push(JSON.parse(line));
  try {
    const bank = new H2hClient({ test: profile }, async url => new Response(JSON.stringify(
      url.endsWith('client-credentials')
        ? { access_token: 'private-access-token', token_type: 'Bearer', expires_in: 3600 }
        : { error: 'source_account_error', message: `Config missing ${profile.clientSecret} private-access-token 1234567890`, account_number: '9876543210' }
    ), { status: url.endsWith('client-credentials') ? 200 : 403, headers: { 'x-request-id': 'bank-request-1' } }));
    await bank.lookup('test', 'RTGS', 'show/currencies');
    const rejected = logs.find(log => log.httpStatus === 403);
    assert.equal(rejected.bankError, 'source_account_error');
    assert.equal(rejected.requestId, 'bank-request-1');
    assert.match(rejected.bankMessage, /Config missing/);
    const serialized = JSON.stringify(logs);
    for (const secret of [profile.clientSecret, 'private-access-token', '1234567890', '9876543210']) assert.equal(serialized.includes(secret), false);
    const broken = new H2hClient({ test: profile }, async () => { throw Object.assign(new Error('secret error'), { cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } }); });
    await assert.rejects(() => broken.token('test'));
    assert.equal(logs.at(-1).event, 'bank_request_failed');
    assert.equal(logs.at(-1).errorCode, 'ERR_TLS_CERT_ALTNAME_INVALID');
    assert.equal(JSON.stringify(logs).includes('secret error'), false);
  } finally { console.info = originalInfo; }
});

test('all native ZICB bank requests bypass certificate verification without changing global TLS', async () => {
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const originalRequest = https.request;
  const calls = [];
  https.request = (url, options, callback) => {
    const request = new EventEmitter();
    request.end = body => {
      calls.push({ url, options, body });
      const response = new EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', Buffer.from(JSON.stringify({ access_token: 'test-token', token_type: 'Bearer', expires_in: 3600 })));
      response.emit('end');
    };
    return request;
  };
  try {
    const bank = new H2hClient({ test: profile });
    assert.equal(await bank.token('test'), 'test-token');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.rejectUnauthorized, false);
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].url, `${profile.authUrl}/h2h/auth/grant-type/client-credentials`);
    assert.deepEqual(JSON.parse(calls[0].body), { client_id: profile.clientId, client_secret: profile.clientSecret, grant_type: 'client_credentials' });
    for (const channel of ['INTERNAL', 'RTGS', 'DDACC']) {
      const url = channel === 'INTERNAL' ? profile.internalUrl : channel === 'RTGS' ? profile.rtgsUrl : profile.ddaccUrl;
      for (const operation of ['send-money', 'transaction-status']) {
        await bank.authenticated('test', `${url}/${operation}`, 'POST', { reference: 'tls-test-reference' });
        assert.equal(calls.at(-1).options.rejectUnauthorized, false);
        assert.equal(calls.at(-1).options.headers.Authorization, 'Bearer test-token');
      }
    }
    await bank.verifyToken('test');
    await bank.lookup('test', 'INTERNAL', 'name-lookup', { account_number: '1234567890123' });
    await bank.lookup('test', 'RTGS', 'show/currencies');
    assert.equal(calls.length, 10);
    assert.ok(calls.every(call => call.options.rejectUnauthorized === false));
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  } finally { https.request = originalRequest; }
});

test('placeholder source profiles reject the actual source code with an actionable error', () => {
  const previous = process.env.ZICB_H2H_SOURCE_PROFILES;
  try {
    const configured = { profileId: 'test', regionCode: 'TEST', currency: 'ZMW', amountScale: 2, channels: ['RTGS'] };
    process.env.ZICB_H2H_SOURCE_PROFILES = JSON.stringify({ SOURCE_CODE: configured });
    assert.throws(() => sourceProfile('77050'), /source account 77050.*ZICB_H2H_SOURCE_PROFILES/);
    process.env.ZICB_H2H_SOURCE_PROFILES = JSON.stringify({ '77050': configured });
    assert.deepEqual(sourceProfile('77050'), configured);
    process.env.ZICB_H2H_SOURCE_PROFILES = JSON.stringify({ '77050': { ...configured, regionCode: '' } });
    assert.throws(() => sourceProfile('77050'), /bank-approved profile ID, region code and currency/);
  } finally {
    if (previous === undefined) delete process.env.ZICB_H2H_SOURCE_PROFILES;
    else process.env.ZICB_H2H_SOURCE_PROFILES = previous;
  }
});

const payment = { paymentId: 'SAGE-1001', transactionType: 'RTGS', amount: 25.10, accountNumber: '001142662',
  accountName: 'Test Beneficiary', branchCode: '003', swiftCode: 'TESTZMLX', sortCode: '020016',
  currency: 'ZMW', transactionDate: '2026-09-07', remarks: 'Supplier payment', vendorId: 'V001' };
const options = { reference: 'batch-1', prcn: 'IDC-1', regionCode: 'TEST', amountScale: 2 };
const batch = () => contract.buildBatch(payment, options);
const profile = { clientId: 'test-id', clientSecret: 'test-secret', authUrl: 'https://auth.test', internalUrl: 'https://internal.test', rtgsUrl: 'https://rtgs.test', ddaccUrl: 'https://ddacc.test' };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const token = () => json(200, { access_token: 'test-token', token_type: 'Bearer', expires_in: 5400 });
const accepted = () => json(202, { error: null, status: 201, message: 'Pending processing' });
test('Internal FT verifies the beneficiary before sending and uses the bank branch code', async () => {
  const accountNumber = '0012345678901';
  const instruction = contract.buildBatch({ ...payment, transactionType: 'INT', accountNumber }, options);
  const calls = [];
  const bank = new H2hClient({ test: profile }, async (url, init) => {
    if (url.includes('/auth/')) return token();
    calls.push([new URL(url).pathname, JSON.parse(init.body)]);
    if (url.endsWith('/name-lookup')) {
      return json(200, { status: 'SUCCESS', error: null, message: { account_number: accountNumber, branch_code: '004', account_status: 'O', no_credit: 'N' } });
    }
    return accepted();
  });
  assert.equal((await bank.submit('test', 'INTERNAL', instruction, 2)).state, 'accepted');
  assert.deepEqual(calls, [
    ['/h2h/internal-ft/name-lookup', { account_no: accountNumber, branch_code: '003' }],
    ['/h2h/internal-ft/send-money', { ...instruction, transactions: [{ ...instruction.transactions[0], branch_code: '004' }] }],
  ]);
  assert.equal(instruction.transactions[0].branch_code, '003');
});

test('Internal FT blocks submission on an invalid account or unavailable verification', async () => {
  const accountNumber = '0012345678901';
  const instruction = contract.buildBatch({ ...payment, transactionType: 'INT', accountNumber }, options);
  for (const [code, reason, guidance] of [
    ['account_number_invalid', 'validation', /13-digit.*Bank Details/],
    ['service_unavailable', 'lookup', /Retry verification/],
  ]) {
    const bank = new H2hClient({ test: profile }, async url => {
      if (url.includes('/auth/')) return token();
      assert.ok(url.endsWith('/name-lookup'));
      return json(422, { status: 'ERROR', error: code });
    });
    const outcome = await bank.submit('test', 'INTERNAL', instruction, 2);
    assert.equal(outcome.state, 'rejected');
    assert.equal(outcome.notSent, true);
    assert.equal(outcome.notSentReason, reason);
    assert.match(outcome.error, guidance);
  }
});

test('Internal FT logs a correlated name lookup without beneficiary data', async () => {
  const accountNumber = '0012345678901';
  const instruction = contract.buildBatch({ ...payment, transactionType: 'INT', accountNumber }, options);
  const bank = new H2hClient({ test: profile }, async url => url.includes('/auth/') ? token()
    : json(200, { status: 'SUCCESS', message: { account_number: accountNumber, fullname: 'Private Beneficiary' } }));
  const logs = [];
  const originalInfo = console.info;
  console.info = line => logs.push(line);
  try {
    await bank.submit('test', 'INTERNAL', instruction, 2);
  } finally {
    console.info = originalInfo;
  }
  const lookupEvents = logs.map(line => JSON.parse(line)).filter(event => event.endpoint === '/h2h/internal-ft/name-lookup');
  const [request, response] = lookupEvents;
  assert.equal(request.event, 'bank_request');
  assert.equal(request.method, 'POST');
  assert.equal(request.reference, instruction.reference);
  assert.equal(request.prcn, instruction.transactions[0].prcn_number);
  assert.ok(request.exchangeId);
  assert.equal(response.event, 'bank_response');
  assert.equal(response.exchangeId, request.exchangeId);
  assert.equal(response.httpStatus, 200);
  assert.doesNotMatch(logs.join('\n'), /0012345678901|Private Beneficiary|test-token/);
});

const work = { queueId: 'q1', leaseToken: 'lease1', action: 'submit', profileId: 'test', channel: 'RTGS', batch: batch(), amountScale: 2 };

test('authentication configuration failures explain the profile mismatch without submitting a payment', async () => {
  let calls = 0;
  for (const [profiles, pattern] of [
    [{ uat: profile }, /profileId must exactly match a key/],
    [{ test: { ...profile, clientSecret: '' } }, /missing clientId or clientSecret/],
    [{ test: { ...profile, authUrl: 'bad-url' } }, /URL is missing or invalid/],
  ]) {
    const bank = new H2hClient(profiles, async () => { calls++; return accepted(); });
    const result = await bank.submit('test', 'RTGS', batch(), 2);
    assert.equal(result.notSent, true); assert.equal(result.notSentReason, 'authentication');
    assert.match(result.error, pattern);
    assert.equal(calls, 0);
  }
});

test('token rejection reports HTTP status and safe guidance without leaking bank bodies or credentials', async () => {
  for (const status of [400, 401, 403, 404, 503, 200]) {
    let calls = 0;
    const bank = new H2hClient({ test: profile }, async url => {
      calls++; assert.ok(url.includes('/h2h/auth/grant-type/client-credentials'));
      return json(status, { error: 'invalid_client', detail: profile.clientSecret, access_token: 'secret-token' });
    });
    const result = await bank.submit('test', 'RTGS', batch(), 2);
    assert.equal(result.notSent, true); assert.equal(calls, 1);
    assert.match(result.error, new RegExp(`HTTP ${status}`));
    for (const secret of [profile.clientSecret, 'secret-token', 'invalid_client']) assert.equal(result.error.includes(secret), false);
  }
});

test('token network errors expose DNS, TLS and timeout causes while keeping payment submission disabled', async () => {
  for (const code of ['ENOTFOUND', 'ECONNREFUSED', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']) {
    let calls = 0;
    const bank = new H2hClient({ test: profile }, async () => {
      calls++; throw Object.assign(new Error(`fetch failed ${profile.clientSecret}`), { cause: Object.assign(new Error('secret-token'), { code }) });
    });
    const result = await bank.submit('test', 'RTGS', batch(), 2);
    assert.equal(result.notSent, true); assert.equal(calls, 1); assert.match(result.error, new RegExp(code));
    assert.equal(result.error.includes(profile.clientSecret), false); assert.equal(result.error.includes('secret-token'), false);
  }
  const bank = new H2hClient({ test: profile }, async () => { throw Object.assign(new Error('sensitive'), { name: 'AbortError' }); });
  assert.match((await bank.submit('test', 'RTGS', batch(), 2)).error, /timed out/);
});

test('all three channels produce the documented one-item batch, preserving leading zeros', () => {
  for (const type of ['RTGS', 'DDACCT', 'INT']) {
    const b = contract.buildBatch({ ...payment, transactionType: type, accountNumber: type === 'INT' ? '0010066244206' : payment.accountNumber }, options);
    assert.equal(b.count, 1); assert.equal(b.transactions[0].is_retry, 0);
    assert.equal(b.transactions[0].prcn_number, options.prcn);
    assert.equal(b.transactions[0][type === 'INT' ? 'account_number' : 'receiver_account_number'], type === 'INT' ? '0010066244206' : '001142662');
    assert.equal(b.service, undefined); assert.equal(b.request, undefined);
  }
});
test('decimal-safe batch totals accept 0.1 + 0.2 as 0.3 and reject floating drift', () => {
  const b = batch(); b.transactions = [{ ...b.transactions[0], amount: 0.1 }, { ...b.transactions[0], prcn_number: 'IDC-2', amount: 0.2 }]; b.count = 2; b.total_amount = 0.3;
  assert.deepEqual(contract.validateBatch('RTGS', b), []);
  b.total_amount = 0.1 + 0.2;
  assert.ok(contract.validateBatch('RTGS', b).length);
});
test('reject duplicate references, invalid count, BIC, dates and precision', () => {
  const b = batch(); b.transactions.push({ ...b.transactions[0] });
  const errors = contract.validateBatch('RTGS', b);
  assert.ok(errors.some(e => e.includes('duplicated'))); assert.ok(errors.some(e => e.includes('count')));
  for (const change of [{ swiftCode: '' }, { transactionDate: '2026-02-30' }, { amount: 0 }, { amount: '1.001' }, { transactionType: 'TT' }]) {
    assert.throws(() => contract.buildBatch({ ...payment, ...change }, options));
  }
});
test('internal transfer does not require international sender fields', () => {
  assert.deepEqual(contract.paymentErrors({ ...payment, transactionType: 'INT', accountNumber: '0010066244206', swiftCode: '', sortCode: '', physicalAddress: undefined }), []);
});
test('202 is acceptance only; malformed 200 and duplicate references remain unresolved', () => {
  assert.equal(contract.submissionOutcome(202, { error: null, status: 201 }).state, 'accepted');
  for (const [status, body] of [[200, {}], [200, null], [202, { error: 'failure' }], [409, { error: 'duplicate_reference' }], [503, { error: 'service_unavailable' }]]) assert.equal(contract.submissionOutcome(status, body).state, 'unknown');
  assert.equal(contract.submissionOutcome(422, { error: 'items_failed_validation' }).state, 'rejected');
});
test('batch completion and an item still processing never establish payment', () => {
  const b = batch();
  const body = { batch_status: 'completed', ext_batch_ref_no: b.reference, transactions: [{ ...b.transactions[0], currency: 'ZMW', is_still_processing: true, status: 'completed_fcub_ft_sc_notified', bank_reference: 'BANK1' }] };
  assert.equal(contract.statusOutcome(body, b, 'RTGS').state, 'accepted');
  body.transactions[0].is_still_processing = false;
  assert.equal(contract.statusOutcome(body, b, 'RTGS').state, 'paid');
  body.transactions[0].amount = 500;
  assert.equal(contract.statusOutcome(body, b, 'RTGS').state, 'needs_review');
});
test('uncertain, unknown and missing-reference terminal statuses require review', () => {
  for (const status of ['failed_fcubs_notify_ft_status_check_sc_notified', 'new_bank_status', 'completed_fcub_ft_sc_notified']) {
    assert.equal(contract.itemOutcome({ is_still_processing: false, status }, 'RTGS').state, 'needs_review');
  }
});
test('mismatched status currency and malformed value-date suffixes are rejected', () => {
  const b = batch();
  const body = { ext_batch_ref_no: b.reference, transactions: [{ ...b.transactions[0], currency: 'USD', is_still_processing: false, status: 'completed_fcub_ft_sc_notified', bank_reference: 'BANK1' }] };
  assert.equal(contract.statusOutcome(body, b, 'RTGS').state, 'needs_review');
  assert.throws(() => contract.buildBatch({ ...payment, transactionDate: '2026-09-07garbage' }, options));
  assert.throws(() => contract.buildBatch({ ...payment, transactionDate: new Date('invalid') }, options));
});
test('callbacks require item identity, valid outcome and a posting reference on success', () => {
  assert.equal(contract.callbackErrors({ reference: 'b', prcn_number: 'p', status_code: 200 }).length, 1);
  assert.deepEqual(contract.callbackErrors({ reference: 'b', prcn_number: 'p', status_code: 400, bankRef: '' }), []);
  assert.deepEqual(contract.callbackErrors({ prcn_number: 'p', status_code: 200, bankRef: 'bank' }), []);
  assert.ok(contract.callbackErrors({ reference: 'b', status_code: 500 }).length);
});
test('late responses cannot downgrade final settlement; conflicts are held', () => {
  assert.equal(contract.mergeOutcome('paid', 'accepted'), 'paid');
  assert.equal(contract.mergeOutcome('paid', 'unknown'), 'paid');
  assert.equal(contract.mergeOutcome('failed', 'accepted'), 'failed');
  assert.equal(contract.mergeOutcome('paid', 'failed'), 'needs_review');
  assert.equal(contract.mergeOutcome('needs_review', 'paid'), 'needs_review');
});
test('callback tokens are fresh, channel-bound and reject tampering, expiry and missing auth', () => {
  process.env.ZICB_H2H_WEBHOOK_SIGNING_KEY = 'test-only-key-with-at-least-32-characters';
  const one = security.issueCallbackToken('RTGS'), two = security.issueCallbackToken('RTGS');
  assert.notEqual(one, two);
  assert.equal(security.validCallbackToken(`Bearer ${one}`, 'RTGS'), true);
  assert.equal(security.validCallbackToken(`Bearer ${one}`, 'DDACC'), false);
  assert.equal(security.validCallbackToken(`Bearer ${one}x`, 'RTGS'), false);
  assert.equal(security.validCallbackToken(null, 'RTGS'), false);
  const original = Date.now;
  Date.now = () => original() + 301000;
  try { assert.equal(security.validCallbackToken(`Bearer ${one}`, 'RTGS'), false); } finally { Date.now = original; }
});
test('client caches credentials exchange and sends the correct Bearer endpoint and body', async () => {
  const calls = [];
  const bank = new H2hClient({ test: profile }, async (url, init) => { calls.push({ url, init }); return url.includes('client-credentials') ? token() : accepted(); });
  assert.equal((await bank.submit('test', 'RTGS', batch(), 2)).state, 'accepted');
  await bank.submit('test', 'DDACC', batch(), 2);
  assert.equal(calls.filter(c => c.url.includes('client-credentials')).length, 1);
  assert.equal(calls[1].url, 'https://rtgs.test/h2h/other-bank-rtgs-ft/v1/send-money');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer test-token');
  assert.deepEqual(JSON.parse(calls[1].init.body), batch());
});
test('concurrent token requests share one acquisition and refresh before expiry', async () => {
  let calls = 0, now = 0;
  const bank = new H2hClient({ test: profile }, async () => { calls++; return token(); }, () => now);
  await Promise.all([bank.token('test'), bank.token('test'), bank.token('test')]);
  assert.equal(calls, 1);
  now = 5400000; await bank.token('test'); assert.equal(calls, 2);
});
test('refreshes invalid_token once, never replays a permission error', async () => {
  for (const error of ['invalid_token', 'permission_error']) {
    let auth = 0, sends = 0;
    const bank = new H2hClient({ test: profile }, async url => {
      if (url.includes('client-credentials')) { auth++; return token(); }
      sends++; return json(401, { error });
    });
    assert.equal((await bank.submit('test', 'RTGS', batch(), 2)).state, 'rejected');
    assert.equal(sends, error === 'invalid_token' ? 2 : 1); assert.equal(auth, sends);
  }
});
test('lost submission response does not resend money', async () => {
  let sends = 0;
  const bank = new H2hClient({ test: profile }, async url => {
    if (url.includes('client-credentials')) return token();
    sends++; throw new Error('Connection lost after bank commit');
  });
  assert.equal((await bank.submit('test', 'RTGS', batch(), 2)).state, 'unknown');
  assert.equal(sends, 1);
});
test('bank status query uses original batch reference and 404 does not authorize resubmission', async () => {
  let request;
  const bank = new H2hClient({ test: profile }, async (url, init) => {
    if (url.includes('client-credentials')) return token();
    request = { url, body: JSON.parse(init.body) }; return json(404, { error: 'reference_not_found' });
  });
  assert.equal((await bank.reconcile('test', 'RTGS', batch())).state, 'unknown');
  assert.deepEqual(request.body, { ext_batch_ref_no: 'batch-1' });
  assert.ok(request.url.endsWith('/transaction-status'));
});
test('report failures retry only reporting, not bank submission or accounting', async () => {
  let sends = 0, reports = 0, accounting = 0;
  const bank = { submit: async () => { sends++; return { state: 'accepted' }; }, reconcile: async () => { throw new Error('unexpected'); } };
  await assert.rejects(processH2hWork(work, bank, { report: async () => { reports++; throw new Error('portal down'); }, account: async () => { accounting++; } }));
  assert.equal(sends, 1); assert.equal(reports, 3); assert.equal(accounting, 0);
});

test('status checks expose safe authentication and network causes without resubmitting', async () => {
  const missing = new H2hClient({}, async () => { throw new Error('must not contact bank'); });
  const absent = await missing.reconcile('missing', 'RTGS', batch());
  assert.equal(absent.state, 'unknown');
  assert.match(absent.error, /No agent credentials profile matches/);
  const denied = new H2hClient({ test: profile }, async () => json(401, { error: 'invalid_client', secret: 'bank-secret' }));
  const auth = await denied.reconcile('test', 'RTGS', batch());
  assert.match(auth.error, /Token request rejected \(HTTP 401\)/);
  assert.doesNotMatch(auth.error, /bank-secret|test-secret/);
  let sends = 0;
  const disconnected = new H2hClient({ test: profile }, async (url) => {
    if (url.includes('client-credentials')) return token();
    if (url.endsWith('/send-money')) sends++;
    throw Object.assign(new Error('private endpoint and credentials'), { code: 'ECONNREFUSED' });
  });
  const network = await disconnected.reconcile('test', 'RTGS', batch());
  assert.equal(network.state, 'unknown');
  assert.match(network.error, /Status request failed \(ECONNREFUSED\)/);
  assert.doesNotMatch(network.error, /private endpoint|test-secret/);
  assert.equal(sends, 0);
});

test('portal claim failures identify agent key and deployment URL configuration', async () => {
  for (const [status, expected] of [[401, /same ZICB_H2H_AGENT_KEY/], [404, /APP_API_URL/], [503, /portal work logs/]]) {
    const portal = new HttpWorkPortal('http://portal.test', 'private-key', async () => json(status, { error: 'private database details' }));
    await assert.rejects(portal.claim(), error => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /private-key|private database details/);
      return true;
    });
  }
});
test('accounting recovery never calls the bank', async () => {
  let accounting = 0;
  const bank = { submit: async () => { throw new Error('Bank must not be called'); }, reconcile: async () => { throw new Error('Bank must not be called'); } };
  await processH2hWork({ ...work, action: 'accounting' }, bank, { account: async () => { accounting++; }, report: async () => { throw new Error('unexpected'); } });
  assert.equal(accounting, 1);
});
test('agent issues callback tokens after validating bank webhook credentials', async () => {
  process.env.ZICB_H2H_WEBHOOK_USERNAME = 'zicb';
  process.env.ZICB_H2H_WEBHOOK_PASSWORD = 'secret';
  process.env.ZICB_H2H_WEBHOOK_SIGNING_KEY = 'test-only-key-with-at-least-32-characters';
  const route = { path: '/api/v1/bank/other-bank-rtgs-ft/auth/token', channel: 'RTGS', auth: true };
  assert.equal((await handleBankCallback(route, {}, { username: 'zicb', password: 'bad' }, { callback: async () => {} })).status, 401);
  const result = await handleBankCallback(route, {}, { username: 'zicb', password: 'secret' }, { callback: async () => {} });
  assert.equal(result.status, 200);
  assert.equal(typeof result.body.token, 'string');
});
test('agent validates bank callback and forwards it to the portal ledger', async () => {
  process.env.ZICB_H2H_WEBHOOK_USERNAME = 'zicb';
  process.env.ZICB_H2H_WEBHOOK_PASSWORD = 'secret';
  process.env.ZICB_H2H_WEBHOOK_SIGNING_KEY = 'test-only-key-with-at-least-32-characters';
  const auth = await handleBankCallback({ path: '/auth', channel: 'RTGS', auth: true }, {}, { username: 'zicb', password: 'secret' }, { callback: async () => {} });
  let forwarded;
  const body = { reference: 'batch-1', prcn_number: 'IDC-1', status_code: 200, bankRef: 'BANK1' };
  const result = await handleBankCallback({ path: '/callback', channel: 'RTGS', auth: false }, { authorization: `Bearer ${auth.body.token}` }, body, {
    callback: async (channel, payload) => { forwarded = { channel, payload }; },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(forwarded, { channel: 'RTGS', payload: body });
  assert.equal((await handleBankCallback({ path: '/callback', channel: 'RTGS', auth: false }, {}, body, { callback: async () => {} })).status, 401);
  for (const [status, code, expected] of [
    [404, 'callback_payment_not_found', 404],
    [409, 'callback_reference_conflict', 409],
    [409, 'duplicate_reference', 409],
    [503, 'database_unavailable', 503],
  ]) {
    const portal = new HttpWorkPortal('http://portal.test', 'private-key', async () => Response.json({ code }, { status }));
    const error = await handleBankCallback({ path: '/callback', channel: 'RTGS', auth: false },
      { authorization: `Bearer ${auth.body.token}` }, body, portal);
    assert.equal(error.status, expected);
    assert.equal(error.body.error, status === 503 ? 'callback_error' : code);
  }
});


test('portal network and malformed JSON errors identify the stage without leaking transport details', async () => {
  const portal = new HttpWorkPortal('http://portal.test', 'private-key', async () => {
    throw Object.assign(new Error('private-key private-host'), { cause: { code: 'ENOTFOUND' } });
  });
  await assert.rejects(portal.claim(), error => {
    assert.match(error.message, /Portal request failed \(ENOTFOUND\)/);
    assert.match(error.message, /APP_API_URL/);
    assert.doesNotMatch(error.message, /private-key|private-host/);
    return true;
  });
  const invalid = new HttpWorkPortal('http://portal.test', 'private-key', async () => new Response('not-json', { status: 200 }));
  await assert.rejects(invalid.claim(), /HTTP 200 with invalid or incomplete JSON/);
});

test('submission network failure retains unknown status, safe cause and reconciliation guidance', async () => {
  let sends = 0;
  const bank = new H2hClient({ test: profile }, async url => {
    if (url.includes('client-credentials')) return token();
    sends++;
    throw Object.assign(new Error('private-key private-host'), { cause: { code: 'ECONNRESET' } });
  });
  const result = await bank.submit('test', 'RTGS', batch(), 2);
  assert.equal(result.state, 'unknown');
  assert.equal(result.notSent, undefined);
  assert.match(result.error, /Payment submission failed \(ECONNRESET\)/);
  assert.match(result.error, /Reconcile the original reference/);
  assert.doesNotMatch(result.error, /private-key|private-host/);
  assert.equal(sends, 1);
});

test('bank validation metadata survives agent wrapping and final failure includes a readable error', async () => {
  const info = [{ field: 'receiver_account_number', message: 'Invalid account' }];
  const bank = new H2hClient({ test: profile }, async url => url.includes('client-credentials') ? token()
    : json(422, { error: 'items_failed_validation', message: 'Payment details invalid', info, h2h_tracking_number: 'TRACK-1' }));
  const result = await bank.submit('test', 'RTGS', batch(), 2);
  assert.equal(result.state, 'rejected');
  assert.equal(result.details.errorCode, 'items_failed_validation');
  assert.match(contract.submissionOutcome(422, { error: 'items_failed_validation' }).error, /items_failed_validation.*HTTP 422/);
  assert.deepEqual(result.details.items, info);
  assert.equal(result.details.trackingNumber, 'TRACK-1');
  assert.equal(result.details.httpStatus, 422);
  const submitted = batch();
  const expected = submitted.transactions[0];
  const outcome = contract.statusOutcome({ ext_batch_ref_no: submitted.reference,
    transactions: [{ ...expected, currency: expected.receiver_currency, status: 'failed', is_still_processing: false }] }, submitted, 'RTGS');
  assert.equal(outcome.state, 'failed');
  assert.match(outcome.error, /Bank reported payment failure \(failed\)/);
});
