import { createHash } from 'node:crypto';
import { RequestActivity } from '../models/internal/RequestActivity';
import { connectDatabase } from './db';

export interface RequestActivityEntry {
  eventId?: string;
  id: string;
  method: string;
  path: string;
  status: number | null;
  durationMs: number;
  timestamp: number;
  payload?: string;
}

export async function storeRequestActivity(source: string, entries: RequestActivityEntry[]) {
  if (!entries.length) return;
  await connectDatabase();
  await RequestActivity.bulkCreate(entries.map(({ id, eventId, ...entry }) => ({
    ...entry,
    eventId: createHash('sha256').update(JSON.stringify([source, eventId ?? [id, entry.method, entry.path, entry.timestamp]])).digest('hex'),
    correlationId: id,
    source,
    payload: entry.payload ?? null,
  })), { ignoreDuplicates: true });
}
