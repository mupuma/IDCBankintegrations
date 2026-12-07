export type RecoveryAction = 'edit_details' | 'retry_connection' | 'check_status' | 'retry_reporting' | 'retry_accounting' | 'new_attempt' | 'repost_not_sent';
export type RecoveryEvidence = {
  protocol?: string; notSent?: boolean; retryable?: boolean; confirmedRejected?: boolean;
};
export function recoveryActions(bank: string, status: string, evidence: RecoveryEvidence = {}, accounting?: string) {
  const actions: RecoveryAction[] = [];
  if (!['IZB', 'ZANACO', 'ZICB'].includes(bank)) return actions;
  if (bank === 'ZICB' && status === 'paid') return actions;
  if (['success', 'paid', 'queued'].includes(status)) return actions;
  if (bank === 'ZICB' && status === 'unknown' && !evidence.confirmedRejected) actions.push('repost_not_sent');
  if (bank === 'ZANACO' && ['processing', 'unknown', 'accepted', 'failed', 'rejected', 'needs_review'].includes(status)) actions.push('retry_reporting');
  if (bank !== 'IZB' && !evidence.notSent && ['processing', 'submitting', 'unknown', 'accepted', 'needs_review', 'failed', 'rejected'].includes(status)) actions.push('check_status');
  if (evidence.notSent && evidence.retryable && ['failed', 'rejected', 'processing'].includes(status)) actions.push('retry_connection');
  if (['failed', 'rejected'].includes(status) && (evidence.confirmedRejected || (evidence.notSent && !evidence.retryable))) actions.push('edit_details', 'new_attempt');
  return actions;
}

export function correctedPayment(original: Record<string, any>, corrections: unknown, bank?: string) {
  if (!corrections || typeof corrections !== 'object' || Array.isArray(corrections)) throw new Error('Corrections must be an object');
  const allowed = PAYMENT_DETAIL_FIELDS;
  const output = { ...original };
  for (const [key, value] of Object.entries(corrections)) {
    if (key === 'transactionType' && bank === 'ZICB') {
      if (!ZICB_RECOVERY_TRANSACTION_TYPES.some(type => type === value)) throw new Error('Select a supported ZICB transaction type');
      output.transactionType = value;
      continue;
    }
    if (!allowed.includes(key)) throw new Error(`Cannot change ${key} when retrying a payment`);
    if (key === 'physicalAddress') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Physical address must be an object');
      const address = value as Record<string, unknown>;
      if (Object.keys(address).some(field => !['plotNo', 'streetName', 'town'].includes(field))) throw new Error('Unsupported address field');
      const nextAddress = { ...original.physicalAddress };
      for (const [field, value] of Object.entries(address)) {
        if (typeof value !== 'string' || value.length > 255) throw new Error(`Invalid physical address ${field}`);
        nextAddress[field] = value.trim();
      }
      output.physicalAddress = nextAddress;
    } else {
      if (typeof value !== 'string' || value.length > 255) throw new Error(`Invalid ${key}`);
      output[key] = value.trim();
      if (key === 'tpin') output.tpIn = output[key];
    }
  }
  return output;
}

export const ZICB_RECOVERY_TRANSACTION_TYPES = ['DDACCT', 'RTGS', 'INT'] as const;

export const PAYMENT_DETAIL_FIELDS = ['accountName', 'accountNumber', 'bankName', 'branchCode', 'swiftCode', 'sortCode', 'tpin', 'purposeCode', 'sectorCode', 'physicalAddress', 'email', 'phoneNumber', 'countryOfOrigin'];
export function paymentDetailChanges(before: Record<string, any>, after: Record<string, any>) {
  return [...PAYMENT_DETAIL_FIELDS, 'transactionType'].flatMap(field => {
    const oldValue = (field === 'tpin' ? before.tpin ?? before.tpIn : before[field]) ?? null;
    const newValue = (field === 'tpin' ? after.tpin ?? after.tpIn : after[field]) ?? null;
    return JSON.stringify(oldValue) === JSON.stringify(newValue) ? [] : [{ field, before: oldValue, after: newValue }];
  });
}
