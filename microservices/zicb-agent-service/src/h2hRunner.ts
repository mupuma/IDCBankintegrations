import { H2hClient, authenticationConnectionError } from './h2hClient';
import type { Batch, Channel, Outcome } from '../../../shared/zicb-h2h';

export type H2hWork = { queueId: string; leaseToken: string; action: 'submit' | 'reconcile' | 'accounting'; profileId: string; channel: Channel; batch: Batch; amountScale: number };
export interface WorkPortal {
  claim(): Promise<H2hWork | null>;
  report(work: H2hWork, outcome: Outcome): Promise<void>;
  account(work: H2hWork): Promise<void>;
  callback(channel: Channel, body: unknown): Promise<void>;
}
// The bank call is outside the reporting retry loop. If all report attempts fail,
// the database lease expires into reconciliation, not another bank submission.
export async function processH2hWork(work: H2hWork, bank: Pick<H2hClient, 'submit' | 'reconcile'>, portal: WorkPortal) {
  if (work.action === 'accounting') { await portal.account(work); return; }
  const outcome = work.action === 'submit'
    ? await bank.submit(work.profileId, work.channel, work.batch, work.amountScale)
    : await bank.reconcile(work.profileId, work.channel, work.batch);
  console.info(JSON.stringify({ timestamp: new Date().toISOString(), service: 'zicb-h2h-agent', event: 'work_outcome',
    queueId: work.queueId, reference: work.batch.reference, channel: work.channel, action: work.action,
    state: outcome.state, notSent: outcome.notSent, notSentReason: outcome.notSentReason }));
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await portal.report(work, outcome); return; } catch (error) { lastError = error; }
  }
  throw lastError;
}

export class CallbackRejection extends Error {
  constructor(public status: number, public code: string) { super(code); }
}

export class HttpWorkPortal implements WorkPortal {
  constructor(private base: string, private key: string, private transport: typeof fetch = fetch) {
    if (!base || !key) throw new Error('APP_API_URL and ZICB_H2H_AGENT_KEY are required');
  }
  private async request(path: string, method: string, body?: unknown) {
    let response: Response;
    try {
      response = await this.transport(`${this.base.replace(/\/$/, '')}/api/v1/zicb/h2h/${path}`, {
      method, headers: { 'Content-Type': 'application/json', 'x-zicb-agent-key': this.key },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120000), redirect: 'error',
    });
    } catch (error) {
      const cause = authenticationConnectionError(error).replace(/Token request/g, 'Portal request').replace(/authentication/g, 'portal').replace(/ZICB/g, 'portal');
      throw new Error(`H2H portal ${path}: ${cause}; check APP_API_URL and portal connectivity from the agent host`);
    }
    if (!response.ok) {
      if (path === 'callback' && (response.status === 404 || response.status === 409)) {
        const rejection = await response.json().catch(() => null);
        if (typeof rejection?.code === 'string') {
          throw new CallbackRejection(response.status, rejection.code);
        }
        if (response.status === 409 && rejection?.error === 'Reference has already been processed') {
          throw new CallbackRejection(409, 'duplicate_reference');
        }
      }
      const hint = response.status === 401 ? '; configure the same ZICB_H2H_AGENT_KEY in the portal and agent and restart both'
        : response.status === 404 ? '; check APP_API_URL points to the H2H portal deployment'
        : response.status === 409 ? '; the work lease changed; inspect the portal work logs'
        : '; inspect the portal work logs for the database or processing error';
      throw new Error(`H2H portal ${path} failed (HTTP ${response.status})${hint}`);
    }
    try { return await response.json(); }
    catch { throw new Error(`H2H portal ${path} returned HTTP ${response.status} with invalid or incomplete JSON; check APP_API_URL and the portal/proxy response`); }
  }
  async claim() { return (await this.request('work', 'POST')).item as H2hWork | null; }
  async report(work: H2hWork, outcome: Outcome) { await this.request('work', 'PATCH', { queueId: work.queueId, leaseToken: work.leaseToken, outcome }); }
  async account(work: H2hWork) { await this.request('accounting', 'POST', { queueId: work.queueId, leaseToken: work.leaseToken }); }
  async callback(channel: Channel, body: unknown) { await this.request('callback', 'POST', { channel, body }); }
}
