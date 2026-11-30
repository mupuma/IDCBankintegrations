const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers/portal.cjs');

class NextResponse {
  static json(body, options) {
    const cookies = new Map();
    return { body, status: options?.status ?? 200, cookies };
  }
}

const passwordSession = load('idcbanksinegration/app/lib/passwordSession.ts', {
  'next/server': { NextResponse },
  './auth': { encrypt: async (claims, expires) => ({ claims, expires }), getSessionMaxAgeSeconds: () => 3600 },
  './sessionCookie': { sessionCookieOptions: maxAge => ({ maxAge }), clearSessionCookieOptions: () => ({ maxAge: 0 }) },
});

test('a temporary password receives a restricted cookie after authentication', async () => {
  const user = { id: 7, username: 'operator', role: 'OPERATOR', password: 'temp-hash', mustChangePassword: true };
  const response = await passwordSession.loginResponse(user, true);
  assert.deepEqual(response.body, { success: true, mustChangePassword: true });
  assert.equal(response.cookies.get('session'), '');
  const token = response.cookies.get(passwordSession.PASSWORD_CHANGE_COOKIE);
  assert.equal(token.claims.purpose, 'password-change');
  assert.equal(token.claims.emailOtp, true);
  assert.equal(token.claims.username, undefined);
  assert.equal(token.expires, 600);
  assert.equal(JSON.stringify(token).includes(user.password), false);
});

function changeFixture(firstLogin) {
  const user = {
    id: 7, username: 'operator', role: 'OPERATOR', password: 'old password here',
    isActive: true, mustChangePassword: firstLogin,
    async validatePassword(value) { return value === this.password; },
    async save() {},
  };
  const claims = {
    sub: '7', passwordVersion: passwordSession.passwordVersion(user.password),
    ...(firstLogin && { purpose: 'password-change', emailOtp: true }),
  };
  const audits = [];
  const { POST } = load('idcbanksinegration/app/api/auth/change-password/route.ts', {
    'next/server': { NextResponse },
    '@/app/lib/auth': { decrypt: async () => claims },
    '@/app/lib/auditLog': { logAuditEvent: async event => audits.push(event.action) },
    '@/app/lib/db': { connectDatabase: async () => {}, getSequelize: async () => ({
      transaction: fn => fn({ LOCK: { UPDATE: 'UPDATE' } }),
    }) },
    '@/app/lib/passwordSession': passwordSession,
    '@/app/lib/rbac': { getSessionUser: async () => firstLogin ? null : { id: user.id } },
    '@/app/models/internal/User': { User: { findByPk: async () => user } },
  });
  return {
    user, audits,
    submit: body => POST({ cookies: { get: () => ({ value: 'signed' }) }, json: async () => ({ firstLogin, ...body }) }),
  };
}

test('first password change consumes the restricted sign-in and retains OTP verification', async () => {
  const fixture = changeFixture(true);
  const response = await fixture.submit({ newPassword: 'my new password' });
  assert.equal(response.status, 200);
  assert.equal(fixture.user.mustChangePassword, false);
  assert.equal(response.cookies.get('session').claims.emailOtp, true);
  assert.equal(response.cookies.get(passwordSession.PASSWORD_CHANGE_COOKIE), '');
  assert.equal((await fixture.submit({ newPassword: 'a different password' })).status, 401);
  assert.deepEqual(fixture.audits, ['PASSWORD_CHANGED']);
});

test('signed-in password changes require the current password and invalidate the old session', async () => {
  const fixture = changeFixture(false);
  assert.equal((await fixture.submit({ newPassword: 'my new password', currentPassword: 'wrong' })).status, 400);
  assert.equal((await fixture.submit({ newPassword: 'my new password', currentPassword: fixture.user.password })).status, 200);
  assert.equal((await fixture.submit({ newPassword: 'a different password', currentPassword: fixture.user.password })).status, 401);
});

function creationFixture(deliveryFails) {
  const state = {};
  const { POST } = load('idcbanksinegration/app/api/v1/users/route.ts', {
    'next/server': { NextResponse },
    sequelize: { UniqueConstraintError: class extends Error {} },
    '@/app/lib/db': { connectDatabase: async () => {}, getSequelize: async () => ({
      async transaction(run) {
        const created = await run({});
        state.committed = true;
        return created;
      },
    }) },
    '@/app/lib/auditLog': { logAuditEvent: async event => { state.audit = event; } },
    '@/app/lib/permissions': load('idcbanksinegration/app/lib/permissions.ts'),
    '@/app/lib/rbac': { requirePermission: async () => ({ id: 1, username: 'admin' }), isAuthError: () => false },
    '@/app/lib/loginSmtp': {
      normalizeEmail: email => email,
      sendLoginEmail: async (_config, to, _subject, message) => {
        if (deliveryFails) throw new Error('SMTP unavailable');
        state.email = { to, message };
      },
    },
    '@/app/models/internal/LoginOtp': { LoginSmtpSettings: { findByPk: async () => ({ configuration: '{}' }) } },
    '@/app/models/internal/User': { User: {
      findOne: async () => null,
      create: async fields => { state.created = fields; return { id: 7, ...fields }; },
    } },
  });
  return { state, submit: () => POST({ json: async () => ({
    username: 'new-operator', role: 'OPERATOR', email: 'operator@example.test', password: 'supplied-password',
  }) }) };
}

test('account creation emails a generated password and excludes it from the response and audit', async () => {
  const { state, submit } = creationFixture(false);
  const response = await submit();
  assert.equal(response.status, 201);
  assert.equal(state.committed, true);
  assert.equal(state.created.mustChangePassword, true);
  assert.match(state.created.password, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(state.email.to, 'operator@example.test');
  assert.ok(state.email.message.includes(state.created.password));
  assert.equal(JSON.stringify([response.body, state.audit]).includes(state.created.password), false);
});

test('SMTP failure stops the account from being committed', async () => {
  const { state, submit } = creationFixture(true);
  const response = await submit();
  assert.equal(response.status, 503);
  assert.equal(state.committed, undefined);
  assert.equal(state.audit, undefined);
});
