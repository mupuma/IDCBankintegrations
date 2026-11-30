import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { verifySessionToken } from '../api/auth/login/middleware/auth';
import { passwordVersion } from './passwordSession';
import { connectDatabase } from './db';
import { logAuditEvent } from './auditLog';
import { User } from '../models/internal/User';
import {
  getPermissionsForRole,
  roleHasPermission,
  type Permission,
} from './permissions';

import { LoginSmtpSettings } from '../models/internal/LoginOtp';

export interface SessionUser {
  id: number;
  username: string;
  role: string;
  permissions: Permission[];
}

function sessionFromToken(payload: {
  sub?: string;
  username?: string;
  role?: string;
}): SessionUser | null {
  if (!payload?.sub || !payload?.username) return null;

  const role = String(payload.role ?? 'VIEWER');
  return {
    id: Number(payload.sub),
    username: String(payload.username),
    role,
    permissions: getPermissionsForRole(role),
  };
}

export async function getSessionUser(request: NextRequest): Promise<SessionUser | null> {
  const token = request.cookies.get('session')?.value;
  const payload = await verifySessionToken(token);
  const fromToken = sessionFromToken(payload ?? {});
  if (!fromToken) return null;

  try {
    await connectDatabase();
    const settings = await LoginSmtpSettings.findByPk(1);
    if (settings?.enabled && payload?.emailOtp !== true) return null;
    const user = await User.findByPk(fromToken.id);
    if (!user?.isActive || user.mustChangePassword || payload?.passwordVersion !== passwordVersion(user.password)) return null;
    const role = user.role ?? 'VIEWER';
    return { id: user.id, username: user.username, role, permissions: getPermissionsForRole(role) };
  } catch (error) {
    console.error('Session user DB lookup failed; access denied:', error);
  }

  // Current database roles must be available to enforce separation of duties.
  return null;
}

export async function requireAuth(
  request: NextRequest,
): Promise<SessionUser | NextResponse> {
  const user = await getSessionUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return user;
}

export async function requirePermission(
  request: NextRequest,
  permission: Permission,
): Promise<SessionUser | NextResponse> {
  const result = await requireAuth(request);
  if (result instanceof NextResponse) return result;

  if (!roleHasPermission(result.role, permission)) {
    void logAuditEvent({
      userId: result.id,
      username: result.username,
      action: 'ACCESS_DENIED',
      resourceType: 'permission',
      resourceId: permission,
      summary: `${result.username} denied access to ${permission}`,
      request,
    });
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  return result;
}

export function isAuthError(value: SessionUser | NextResponse): value is NextResponse {
  return value instanceof NextResponse;
}
