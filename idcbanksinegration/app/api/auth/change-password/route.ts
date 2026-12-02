import { NextRequest, NextResponse } from 'next/server';
import { decrypt } from '@/app/lib/auth';
import { logAuditEvent } from '@/app/lib/auditLog';
import { connectDatabase, getSequelize } from '@/app/lib/db';
import { loginResponse, PASSWORD_CHANGE_COOKIE, passwordVersion } from '@/app/lib/passwordSession';
import { getSessionUser } from '@/app/lib/rbac';
import { User } from '@/app/models/internal/User';
import { LoginSmtpSettings } from '@/app/models/internal/LoginOtp';

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const newPassword = body?.newPassword;
  if (typeof newPassword !== 'string' || newPassword.trim().length < 12 || Buffer.byteLength(newPassword) > 72) {
    return NextResponse.json({ error: 'Use at least 12 characters and no more than 72 UTF-8 bytes.' }, { status: 400 });
  }

  const firstLogin = body?.firstLogin === true;
  const cookie = request.cookies.get(firstLogin ? PASSWORD_CHANGE_COOKIE : 'session')?.value;
  const claims = cookie ? await decrypt(cookie).catch(() => null) : null;
  const session = firstLogin ? null : await getSessionUser(request);
  if (!claims?.sub || (firstLogin ? claims.purpose !== 'password-change' : !session)) {
    return NextResponse.json({ error: 'Your sign-in expired. Sign in and try again.' }, { status: 401 });
  }

  await connectDatabase();
  if (firstLogin && claims.emailOtp !== true && (await LoginSmtpSettings.findByPk(1))?.enabled) {
    return NextResponse.json({ error: 'Email verification is required. Sign in again.' }, { status: 401 });
  }
  const db = await getSequelize();
  const result = await db.transaction(async transaction => {
    const user = await User.findByPk(claims.sub, { transaction, lock: transaction.LOCK.UPDATE });
    if (!user?.isActive || Boolean(user.mustChangePassword) !== firstLogin
      || claims.passwordVersion !== passwordVersion(user.password)) {
      return { error: 'Your sign-in expired. Sign in and try again.', status: 401 };
    }
    if (!firstLogin && (typeof body?.currentPassword !== 'string' || !(await user.validatePassword(body.currentPassword)))) {
      return { error: 'Current password is incorrect.', status: 400 };
    }
    if (await user.validatePassword(newPassword)) {
      return { error: 'Choose a password different from your current password.', status: 400 };
    }
    user.password = newPassword;
    user.mustChangePassword = false;
    await user.save({ transaction });
    return { user };
  });

  if (!result.user) return NextResponse.json({ error: result.error }, { status: result.status });
  const { user } = result;
  await logAuditEvent({
    userId: user.id,
    username: user.username,
    action: 'PASSWORD_CHANGED',
    resourceType: 'auth',
    resourceId: String(user.id),
    summary: `${user.username} changed their password`,
    request,
  });
  return loginResponse(user, claims.emailOtp === true);
}
