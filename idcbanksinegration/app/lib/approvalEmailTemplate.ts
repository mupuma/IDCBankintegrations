type Brand = { name: string; accent: string };

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

export function approvalInboxUrl(base: string | undefined) {
  try {
    const url = new URL(base ?? '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return new URL('/bank_details/payment_approvals', url).href;
  } catch {
    return null;
  }
}

export function approvalEmail(brand: Brand, paymentId: string, bank: string, stage: string, link: string | null) {
  const details = [['Payment reference', paymentId], ['Bank', bank], ['Approval stage', stage]];
  const subject = brand.name + ' payment approval required';
  const guidance = 'Sign in to the portal and open Payment Approvals to review the instruction and record your decision.';
  return {
    subject,
    text: [subject, '', ...details.map(([label, value]) => label + ': ' + value), '', guidance, link ?? ''].join('\n'),
    html: `<!doctype html><html lang="en"><body style="margin:0;background:#f1f5f9;color:#172337;font-family:Arial,sans-serif">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:24px 12px"><tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#fff;border:1px solid #dce4ed;border-top:4px solid ${brand.accent};border-radius:12px">
          <tr><td style="padding:28px">
            <img src="cid:portal-logo" width="145" alt="${escapeHtml(brand.name)}" style="display:block;max-width:145px;height:auto;margin:0 0 24px" />
            <h1 style="font-size:24px;line-height:1.25;margin:0 0 12px">Payment awaiting your approval</h1>
            <p style="font-size:15px;line-height:1.6;margin:0 0 20px">${guidance}</p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px">
              ${details.map(([label, value]) => `<tr><td style="padding:10px 14px;color:#475569;font-size:13px">${label}</td><td style="padding:10px 14px;font-size:14px;font-weight:bold">${escapeHtml(value)}</td></tr>`).join('')}
            </table>
            ${link ? `<p style="margin:24px 0 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:${brand.accent};color:#fff;padding:12px 18px;border-radius:6px;text-decoration:none;font-weight:bold">Open Payment Approvals</a></p>` : ''}
          </td></tr>
          <tr><td style="padding:16px 28px;border-top:1px solid #e2e8f0;color:#475569;font-size:12px">${escapeHtml(brand.name)} Payments Portal</td></tr>
        </table>
      </td></tr></table>
    </body></html>`,
  };
}

