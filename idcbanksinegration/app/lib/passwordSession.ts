import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import type { User } from '../models/internal/User';
import { encrypt, getSessionMaxAgeSeconds } from './auth';
import { sessionCookieOptions, clearSessionCookieOptions } from './sessionCookie';

export const PASSWORD_CHANGE_COOKIE = 'password_change';
const CHANGE_MAX_AGE_SECONDS = 600;

export function passwordVersion(hash: string) {
  return createHash('sha256').update(hash).digest('hex');
}

export async function loginResponse(user: User, emailOtp?: boolean) {
  const claims = { sub: String(user.id), passwordVersion: passwordVersion(user.password), emailOtp };
  const response = NextResponse.json(user.mustChangePassword
    ? { success: true, mustChangePassword: true }
    : { success: true, user: { id: user.id, username: user.username, role: user.role } });

  if (user.mustChangePassword) {
    const token = await encrypt({ ...claims, purpose: 'password-change' }, CHANGE_MAX_AGE_SECONDS);
    response.cookies.set(PASSWORD_CHANGE_COOKIE, token, sessionCookieOptions(CHANGE_MAX_AGE_SECONDS));
    response.cookies.set('session', '', clearSessionCookieOptions());
  } else {
    const token = await encrypt({ ...claims, username: user.username, role: user.role });
    response.cookies.set('session', token, sessionCookieOptions(getSessionMaxAgeSeconds()));
    response.cookies.set(PASSWORD_CHANGE_COOKIE, '', clearSessionCookieOptions());
  }
  return response;
}
