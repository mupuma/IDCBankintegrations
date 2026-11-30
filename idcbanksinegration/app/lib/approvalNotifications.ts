import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Op } from 'sequelize';
import { getSequelize } from './db';
import { AWAITING_APPROVAL, approvalScope, canDecide, readApproval, readWorkflow, stageApproverIds } from './paymentApprovals';
import { approvalEmail, approvalInboxUrl } from './approvalEmailTemplate';
import { normalizeEmail, sendLoginEmail, type SmtpConfiguration } from './loginSmtp';
import { LoginSmtpSettings } from '../models/internal/LoginOtp';
import { ApprovalWorkflow } from '../models/internal/ApprovalWorkflow';
import { PaymentQueueRequest } from '../models/internal/PaymentQueueRequest';
import { User } from '../models/internal/User';

const BRAND = { name: 'Infratel', accent: '#0b2d5c', logo: 'infratel.png' };
const RETRY_MS = 5 * 60 * 1000;
let timer: ReturnType<typeof setInterval> | undefined;

export async function deliverPendingApprovals() {
  const settings = await LoginSmtpSettings.findByPk(1);
  if (!settings) return;
  const smtp = JSON.parse(settings.configuration) as SmtpConfiguration;
  const db = await getSequelize();
  const claimed = await db.transaction(async transaction => {
    const row = await PaymentQueueRequest.findOne({
      where: { status: AWAITING_APPROVAL, approvalMailNextAt: { [Op.lte]: new Date() } },
      order: [['approvalMailNextAt', 'ASC'], ['id', 'ASC']], lock: transaction.LOCK.UPDATE, transaction,
    });
    if (!row) return null;
    const snapshot = readApproval(row);
    if (!snapshot || !snapshot.workflow.stages[snapshot.stage]) {
      await row.update({ approvalMailNextAt: null }, { transaction });
      return null;
    }
    const token = randomUUID();
    snapshot.mail = { ...snapshot.mail, token, sent: snapshot.mail?.sent ?? [], retry: snapshot.mail?.retry ?? {} };
    await row.update({
      approvalSnapshot: JSON.stringify(snapshot),
      approvalMailNextAt: new Date(Date.now() + RETRY_MS),
    }, { transaction });
    return { queueId: row.queueId, paymentId: row.paymentId, bank: row.bankCode, snapshot, token };
  });
  if (!claimed) return;

  const { queueId, snapshot, token } = claimed;
  const stage = snapshot.workflow.stages[snapshot.stage];
  const workflowRow = await ApprovalWorkflow.findByPk(approvalScope(snapshot));
  const workflow = workflowRow ? readWorkflow(workflowRow) : undefined;
  const progress = snapshot.mail!;
  const users = await User.findAll({
    where: { id: { [Op.in]: stageApproverIds(snapshot, workflow) }, isActive: true },
    attributes: ['id', 'role', 'email'],
  });
  const eligible = users.filter(user => canDecide(snapshot, user, workflow) && !progress.sent.includes(Number(user.id)));
  const ready = eligible.filter(user => (progress.retry[user.id] ?? 0) <= Date.now());
  const batch = ready.slice(0, 5);
  const logo = batch.length ? await readFile(join(process.cwd(), 'public', BRAND.logo)) : Buffer.alloc(0);
  const latest = await PaymentQueueRequest.findOne({ where: { queueId, status: AWAITING_APPROVAL } });
  const latestApproval = latest && readApproval(latest);
  if (latestApproval?.mail?.token !== token) return;
  const email = approvalEmail(BRAND, claimed.paymentId, claimed.bank, stage.name, approvalInboxUrl(process.env.PAYMENT_PORTAL_URL));
  const results = await Promise.all(batch.map(async user => {
    if (!canDecide(latestApproval, user, workflow)) return { id: Number(user.id), delivered: false };
    const address = normalizeEmail(user.email);
    if (!address) return { id: Number(user.id), delivered: false };
    try {
      await sendLoginEmail(smtp, address, email.subject, email.text, { html: email.html, logo, name: BRAND.name + ' Payments' });
      return { id: Number(user.id), delivered: true };
    } catch {
      console.warn('Approval email delivery deferred', { queueId, userId: user.id });
      return { id: Number(user.id), delivered: false };
    }
  }));

  await db.transaction(async transaction => {
    const row = await PaymentQueueRequest.findOne({ where: { queueId, status: AWAITING_APPROVAL }, lock: transaction.LOCK.UPDATE, transaction });
    const current = row && readApproval(row);
    if (!row || current?.mail?.token !== token) return;
    const mail = current.mail;
    for (const result of results) {
      if (result.delivered) {
        mail.sent.push(result.id);
        delete mail.retry[result.id];
      } else {
        mail.retry[result.id] = Date.now() + RETRY_MS;
      }
    }
    const outstanding = eligible.filter(user => canDecide(current, user, workflow) && !mail.sent.includes(Number(user.id)));
    const nextAt = outstanding.length ? Math.min(...outstanding.map(user => mail.retry[user.id] ?? Date.now())) : null;
    await row.update({
      approvalSnapshot: JSON.stringify(current),
      approvalMailNextAt: nextAt === null ? null : new Date(nextAt),
    }, { transaction });
  });
}

export function startApprovalNotifications() {
  if (timer) return;
  let running = false;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await deliverPendingApprovals(); }
    catch (error) { console.warn('Approval notification worker will retry', { name: error instanceof Error ? error.name : 'UnknownError' }); }
    finally { running = false; }
  }, 5_000);
  timer.unref();
}
