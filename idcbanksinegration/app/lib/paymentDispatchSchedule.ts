export const BANK_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export interface DispatchSchedule {
  days: number[];
  mode: 'when_open' | 'next_working_day';
}

export const DEFAULT_DISPATCH_SCHEDULE: DispatchSchedule = { days: [1, 2, 3, 4, 5], mode: 'when_open' };

const DAY_MS = 86_400_000;
const LUSAKA_OFFSET_MS = 2 * 60 * 60 * 1000;

export function validDispatchSchedule(value: unknown): value is DispatchSchedule {
  if (!value || typeof value !== 'object') return false;
  const { days, mode } = value as Partial<DispatchSchedule>;
  return (mode === 'when_open' || mode === 'next_working_day')
    && Array.isArray(days) && days.length >= 1 && days.length <= 7
    && new Set(days).size === days.length && days.every(day => Number.isInteger(day) && day >= 0 && day <= 6);
}

export function dispatchMask(days: readonly number[]) {
  return days.reduce((mask, day) => mask | (1 << day), 0);
}

export function currentDayMask(now: Date) {
  return 1 << new Date(now.getTime() + LUSAKA_OFFSET_MS).getUTCDay();
}

export function nextDispatchAt(now: Date, weekdays: number, skipToday = false) {
  if (!(weekdays & 127)) throw new Error('Choose at least one bank dispatch day.');
  if (!skipToday && (weekdays & currentDayMask(now))) return now;
  const firstMidnight = Math.floor((now.getTime() + LUSAKA_OFFSET_MS) / DAY_MS) * DAY_MS - LUSAKA_OFFSET_MS;
  for (let day = 1; day <= 7; day++) {
    const candidate = new Date(firstMidnight + day * DAY_MS);
    if (weekdays & currentDayMask(candidate)) return candidate;
  }
  throw new Error('No eligible bank dispatch day.');
}

export function dispatchIsEligible(item: { dispatchNotBefore?: Date | string | null; dispatchWeekdays?: number | null }, now = new Date()) {
  return (!item.dispatchNotBefore || new Date(item.dispatchNotBefore).getTime() <= now.getTime())
    && (item.dispatchWeekdays == null || (item.dispatchWeekdays & currentDayMask(now)) !== 0);
}


export function bankDate(now: Date) {
  return new Date(now.getTime() + LUSAKA_OFFSET_MS).toISOString().slice(0, 10);
}

export function dispatchDatedPayment<T extends { transactionDate?: string | Date }>(payment: T, now = new Date()): T {
  const today = bankDate(now);
  const moveForward = (date: unknown) => {
    const text = date instanceof Date ? date.toISOString().slice(0, 10) : typeof date === 'string' ? date.slice(0, 10) : '';
    return /^\d{4}-\d{2}-\d{2}$/.test(text) && text < today ? today : date;
  };
  if ('request' in payment && payment.request && typeof payment.request === 'object' && 'items' in payment.request && Array.isArray(payment.request.items)) {
    const request = payment.request as { valueDate?: string; items: Record<string, unknown>[] };
    return { ...payment, request: { ...request, valueDate: moveForward(request.valueDate),
      items: request.items.map(item => ({ ...item, valueDate: moveForward(item.valueDate) })) } };
  }
  const transactionDate = moveForward(payment.transactionDate) as T['transactionDate'];
  return transactionDate === payment.transactionDate ? payment : { ...payment, transactionDate };
}
