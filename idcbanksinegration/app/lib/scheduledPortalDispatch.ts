import { Op } from 'sequelize';
import { PaymentQueueRequest } from '../models/internal/PaymentQueueRequest';
import { getBankIntegration } from './bankIntegrations';
import { rehydrateAndProcessQueueRecord } from './bankQueue';
import { dispatchEligibility } from './paymentDispatchEligibility';

let timer: ReturnType<typeof setInterval> | undefined;

export function startScheduledPortalDispatch() {
  if (timer || getBankIntegration('ZANACO').dispatchStrategy !== 'portal-push') return;
  let running = false;
  async function dispatchDuePayments() {
    if (running) return;
    running = true;
    try {
      const due = await PaymentQueueRequest.findAll({
        where: { bankCode: 'ZANACO', status: 'queued', dispatchWeekdays: { [Op.ne]: null }, ...dispatchEligibility() },
        order: [['dispatchNotBefore', 'ASC'], ['id', 'ASC']],
        limit: 10,
      });
      await Promise.all(due.map(rehydrateAndProcessQueueRecord));
    } catch (error) {
      console.error('Scheduled bank dispatch failed', { name: error instanceof Error ? error.name : 'UnknownError' });
    } finally {
      running = false;
    }
  }
  timer = setInterval(() => void dispatchDuePayments(), 15_000);
  timer.unref();
}
