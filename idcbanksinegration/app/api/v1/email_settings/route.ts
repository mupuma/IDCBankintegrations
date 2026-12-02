import { NextRequest, NextResponse } from 'next/server';
import { logAuditEvent } from '@/app/lib/auditLog';
import { getSequelize } from '@/app/lib/db';
import { encryptSmtpPassword, hasSmtpEncryptionKey, normalizeEmail, sendLoginEmail, type SmtpConfiguration } from '@/app/lib/loginSmtp';
import { PERMISSIONS } from '@/app/lib/permissions';
import { isAuthError, requirePermission } from '@/app/lib/rbac';
import { clearSessionCookieOptions } from '@/app/lib/sessionCookie';
import { LoginOtpChallenge, LoginSmtpSettings } from '@/app/models/internal/LoginOtp';
import { User } from '@/app/models/internal/User';

export async function GET(request: NextRequest) {
  const admin = await requirePermission(request, PERMISSIONS.USERS_MANAGE);
  if (isAuthError(admin)) return admin;

  const settings = await LoginSmtpSettings.findByPk(1);
  const configuration = settings ? JSON.parse(settings.configuration) as SmtpConfiguration : null;
  return NextResponse.json({
    enabled: settings?.enabled ?? false,
    configuration: configuration && {
      host: configuration.host, port: configuration.port, mode: configuration.mode,
      username: configuration.username, sender: configuration.sender,
    },
  });
}

export async function PATCH(request: NextRequest) {
  const admin = await requirePermission(request, PERMISSIONS.USERS_MANAGE);
  if (isAuthError(admin)) return admin;

  const body = await request.json().catch(() => null);
  const enabled = body?.enabled;
  if (typeof enabled !== 'boolean') {
    return NextResponse.json({ error: 'Choose whether to require email codes at sign-in.' }, { status: 400 });
  }

  const saved = await LoginSmtpSettings.findByPk(1);
  if (!saved && enabled) {
    return NextResponse.json({ error: 'Save SMTP settings before turning on email codes.' }, { status: 409 });
  }
  if ((saved?.enabled ?? false) === enabled) return NextResponse.json({ enabled });

  if (enabled) {
    const user = await User.findByPk(admin.id);
    const email = normalizeEmail(user?.email);
    if (!email) {
      return NextResponse.json({ error: 'Add an email address to your account first.' }, { status: 409 });
    }
    try {
      await sendLoginEmail(JSON.parse(saved!.configuration) as SmtpConfiguration, email,
        'Infratel portal email verification test', 'The portal can send sign-in codes using these settings.');
    } catch {
      return NextResponse.json({ error: 'Unable to send a test email using the saved SMTP settings.' }, { status: 422 });
    }
  }

  const db = await getSequelize();
  const result = await db.transaction(async transaction => {
    const settings = await LoginSmtpSettings.findByPk(1, { transaction, lock: transaction.LOCK.UPDATE });
    if (!settings || (enabled && settings.configuration !== saved?.configuration)) {
      return { error: 'SMTP settings changed. Reload Email Settings and try again.' };
    }
    if (settings.enabled === enabled) return { changed: false };
    if (enabled) {
      const activeUsers = await User.findAll({ where: { isActive: true }, attributes: ['email'], transaction });
      if (activeUsers.some(user => !normalizeEmail(user.email))) {
        return { error: 'Add a valid email address to every active account before turning on email codes.' };
      }
    }
    await LoginOtpChallenge.destroy({ where: {}, transaction });
    await settings.update({ enabled }, { transaction });
    return { changed: true };
  });
  if (result.error) return NextResponse.json({ error: result.error }, { status: 409 });

  if (result.changed) {
    await logAuditEvent({
      userId: admin.id, username: admin.username, action: enabled ? 'LOGIN_OTP_ENABLED' : 'LOGIN_OTP_DISABLED',
      resourceType: 'auth', summary: `Email sign-in codes turned ${enabled ? 'on' : 'off'}.`, request,
    });
  }
  const response = NextResponse.json({ enabled });
  if (enabled) response.cookies.set('session', '', clearSessionCookieOptions());
  return response;
}

export async function POST(request: NextRequest) {
  const admin = await requirePermission(request, PERMISSIONS.USERS_MANAGE);
  if (isAuthError(admin)) return admin;

  if (!hasSmtpEncryptionKey()) {
    return NextResponse.json({ error: 'Configure SMTP_ENCRYPTION_KEY on the portal server first.' }, { status: 503 });
  }
  const body = await request.json().catch(() => null);
  const action = body?.action;
  const host = String(body?.host ?? '').trim();
  const port = Number(body?.port);
  const mode = body?.mode;
  const username = String(body?.username ?? '').trim();
  const password = String(body?.password ?? '');
  const sender = normalizeEmail(body?.sender);
  if (!['test', 'save'].includes(action) || !/^[a-z\d][a-z\d.-]{0,252}$/i.test(host)
    || !Number.isInteger(port) || port < 1 || port > 65535 || !sender
    || !['tls', 'starttls'].includes(mode) || username.length > 254 || password.length > 1024) {
    return NextResponse.json({ error: 'Enter valid SMTP settings.' }, { status: 400 });
  }

  const [settings, user] = await Promise.all([LoginSmtpSettings.findByPk(1), User.findByPk(admin.id)]);
  if (!user?.email) return NextResponse.json({ error: 'Add an email to your admin account first.' }, { status: 400 });

  const previous = settings ? JSON.parse(settings.configuration) as SmtpConfiguration : null;
  if (username && !password && (!previous || previous.username !== username || previous.host !== host)) {
    return NextResponse.json({ error: 'Enter the SMTP password for this account.' }, { status: 400 });
  }
  const configuration: SmtpConfiguration = {
    host, port, mode, username, sender,
    password: username && !password && previous ? previous.password : encryptSmtpPassword(password),
  };
  try {
    await sendLoginEmail(configuration, user.email, 'Infratel portal SMTP test', 'The portal can send email using these settings.');
  } catch {
    return NextResponse.json({ error: 'SMTP delivery failed. Check your connection and credentials.' }, { status: 422 });
  }

  if (action !== 'test') {
    const values = { configuration: JSON.stringify(configuration) };
    if (settings) await settings.update(values);
    else await LoginSmtpSettings.create({ id: 1, ...values, enabled: false });
    await logAuditEvent({
      userId: admin.id, username: admin.username, action: 'LOGIN_SMTP_UPDATED',
      resourceType: 'auth', summary: 'An administrator updated SMTP settings.', request,
    });
  }

  return NextResponse.json({ success: true });
}
