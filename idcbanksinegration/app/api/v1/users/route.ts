import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { randomBytes } from 'node:crypto';
import { UniqueConstraintError } from 'sequelize';
import { connectDatabase, getSequelize } from '@/app/lib/db';
import { logAuditEvent } from '@/app/lib/auditLog';
import { PERMISSIONS, ROLES, ROLE_LABELS, normalizeRole } from '@/app/lib/permissions';
import { isAuthError, requirePermission } from '@/app/lib/rbac';
import { normalizeEmail, sendLoginEmail, type SmtpConfiguration } from '@/app/lib/loginSmtp';
import { LoginSmtpSettings } from '@/app/models/internal/LoginOtp';
import { User } from '@/app/models/internal/User';

function serializeUser(user: User) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    roleLabel: ROLE_LABELS[normalizeRole(user.role)],
    isActive: user.isActive !== false,
  };
}

export async function GET(request: NextRequest) {
  const auth = await requirePermission(request, PERMISSIONS.USERS_MANAGE);
  if (isAuthError(auth)) return auth;

  await connectDatabase();
  const users = await User.findAll({ order: [['username', 'ASC']] });

  return NextResponse.json({
    success: true,
    users: users.map(serializeUser),
  });
}

export async function POST(request: NextRequest) {
  const auth = await requirePermission(request, PERMISSIONS.USERS_MANAGE);
  if (isAuthError(auth)) return auth;

  const body = await request.json();
  const username = String(body?.username ?? '').trim();
  const role = normalizeRole(body?.role);
  const email = normalizeEmail(body?.email);
  if (!email) {
    return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 });
  }

  if (!username) {
    return NextResponse.json(
      { error: 'Username is required.' },
      { status: 400 },
    );
  }

  if (!Object.values(ROLES).some(value => value === String(body?.role ?? '').toUpperCase())) {
    return NextResponse.json({ error: 'Invalid role.' }, { status: 400 });
  }

  await connectDatabase();

  const existing = await User.findOne({ where: { username } });
  if (existing) {
    return NextResponse.json({ error: 'Username already exists.' }, { status: 409 });
  }

  const settings = await LoginSmtpSettings.findByPk(1);
  if (!settings?.configuration) {
    return NextResponse.json({ error: 'Configure SMTP in Email Settings before creating users.' }, { status: 503 });
  }

  const temporaryPassword = randomBytes(24).toString('base64url');
  const deliveryError = new Error('Temporary password email failed');
  const db = await getSequelize();
  let user: User;
  try {
    user = await db.transaction(async transaction => {
      const created = await User.create({
        username, email, password: temporaryPassword, role, isActive: true, mustChangePassword: true,
      }, { transaction });
      try {
        await sendLoginEmail(JSON.parse(settings.configuration) as SmtpConfiguration, email,
          'Your Payments Portal account',
          `Username: ${username}\nTemporary password: ${temporaryPassword}\n\nSign in to your Payments Portal and choose a new password when prompted.`);
      } catch {
        throw deliveryError;
      }
      return created;
    });
  } catch (error) {
    if (error === deliveryError) {
      return NextResponse.json({ error: 'The temporary password email could not be sent. Check Email Settings and try again.' }, { status: 503 });
    }
    if (error instanceof UniqueConstraintError) {
      return NextResponse.json({ error: 'Username already exists.' }, { status: 409 });
    }
    throw error;
  }

  await logAuditEvent({
    userId: auth.id,
    username: auth.username,
    action: 'USER_CREATED',
    resourceType: 'user',
    resourceId: String(user.id),
    summary: `${auth.username} created user ${user.username} (${role})`,
    details: { targetUserId: user.id, targetUsername: user.username, role },
    request,
  });

  return NextResponse.json({ success: true, user: serializeUser(user) }, { status: 201 });
}
