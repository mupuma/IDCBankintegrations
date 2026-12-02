import { NextRequest, NextResponse } from 'next/server';
import { BANK_CODES } from '@/app/lib/enabledBanks';
import { PERMISSIONS } from '@/app/lib/permissions';
import { isAuthError, requirePermission } from '@/app/lib/rbac';
import { sameSecret } from '@/app/lib/zicb/security';
import { storeRequestActivity } from '@/app/lib/requestActivity';
import { RequestActivity } from '@/app/models/internal/RequestActivity';

const { getRequestActivity, receiveAgentActivity, isBankPayloadRequest, limit } = require('../../../../../shared/http-logging/requestActivity');
const { sanitizeBankPayload } = require('../../../../../shared/http-logging');

export async function GET(request: NextRequest) {
  const user = await requirePermission(request, PERMISSIONS.AUDIT_READ);
  if (isAuthError(user)) return user;
  const params = request.nextUrl.searchParams;
  const liveSources: string[] = getRequestActivity(BANK_CODES).map(({ source }: { source: string }) => source);
  const sources = params.get('history') === '1' ? ['Portal', ...BANK_CODES] : liveSources;
  const requestedSource = params.get('source') ?? 'Portal';
  const source = sources.includes(requestedSource) ? requestedSource : 'Portal';
  const page = Math.min(1000000, Math.max(1, parseInt(params.get('page') ?? '1', 10) || 1));
  const rows = await RequestActivity.findAll({
    where: { source }, order: [['timestamp', 'DESC'], ['eventId', 'DESC']],
    limit: limit + 1, offset: (page - 1) * limit,
  });
  const requests = rows.slice(0, limit).map(row => ({
    eventId: row.eventId, id: row.correlationId, path: row.path, method: row.method, status: row.status,
    durationMs: Number(row.durationMs), timestamp: Number(row.timestamp), payload: row.payload,
  }));
  return NextResponse.json({ sources, source, requests, hasMore: rows.length > limit }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: NextRequest) {
  const key = request.headers.get('x-request-activity-key') ?? '';
  const zicb = sameSecret(key, process.env.ZICB_H2H_AGENT_KEY?.trim() ?? '');
  const bankAgent = sameSecret(key, process.env.BANK_PULL_API_KEY?.trim() ?? '');
  if (!zicb && !bankAgent) return new NextResponse(null, { status: 401 });

  const body = await request.json().catch(() => null);
  const source = body?.source;
  if (!BANK_CODES.includes(source) || !(source === 'ZICB' ? zicb : bankAgent)) {
    return new NextResponse(null, { status: 403 });
  }
  if (!Array.isArray(body.requests) || body.requests.length > limit) {
    return new NextResponse(null, { status: 400 });
  }

  const requests = [];
  for (const item of body.requests) {
    if (!item || typeof item !== 'object') return new NextResponse(null, { status: 400 });
    const { eventId, id, method, path, status, durationMs, timestamp } = item;
    if (typeof id !== 'string' || !/^[a-z0-9._:-]{1,128}$/i.test(id)
      || typeof method !== 'string' || !/^[A-Z-]{1,24}$/.test(method)
      || typeof path !== 'string' || !path.startsWith('/') || /[?#\s]/.test(path) || path.length > 400
      || (status !== null && (!Number.isInteger(status) || status < 100 || status > 599))
      || !Number.isSafeInteger(durationMs) || durationMs < 0
      || !Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > 8640000000000000
      || (eventId !== undefined && (typeof eventId !== 'string' || !/^[a-f0-9-]{36}$/.test(eventId)))) {
      return new NextResponse(null, { status: 400 });
    }
    const payload = process.env.HTTP_LOG_BODIES !== 'false' && isBankPayloadRequest(method, path)
      ? sanitizeBankPayload(item.payload) : undefined;
    requests.push({ eventId, id, method, path, status, durationMs, timestamp, payload });
  }
  try {
    await storeRequestActivity(source, requests);
  } catch {
    return new NextResponse(null, { status: 503 });
  }
  receiveAgentActivity(source, []);
  return new NextResponse(null, { status: 204 });
}
