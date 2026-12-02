'use client';

import { useEffect, useState } from 'react';

const initial = { host: '', port: '587', mode: 'starttls', username: '', password: '', sender: '' };
const field = 'block w-full rounded border border-slate-300 px-3 py-2';

export default function EmailSettingsPage() {
  const [configuration, setConfiguration] = useState(initial);
  const [otpEnabled, setOtpEnabled] = useState<boolean | null>(null);
  const [smtpSaved, setSmtpSaved] = useState(false);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState('');

  useEffect(() => {
    fetch('/api/v1/email_settings').then(async response => {
      if (!response.ok) throw new Error('Unable to load email settings.');
      const data = await response.json();
      setOtpEnabled(data.enabled);
      setSmtpSaved(Boolean(data.configuration));
      if (data.configuration) setConfiguration({ ...initial, ...data.configuration, port: String(data.configuration.port) });
    }).catch((error: Error) => setMessage(error.message)).finally(() => setBusy(false));
  }, []);

  async function submit(action: string) {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/v1/email_settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...configuration, action }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setMessage(action === 'test' ? 'Test email sent to your account.' : 'Settings saved and test email sent.');
      if (action === 'save') {
        setConfiguration(current => ({ ...current, password: '' }));
        setSmtpSaved(true);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to update email settings.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleOtp() {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/v1/email_settings', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !otpEnabled }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setOtpEnabled(data.enabled);
      if (data.enabled) window.location.assign('/login');
      else setMessage('Email sign-in codes are off.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to change email sign-in verification.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="max-w-2xl space-y-4">
    <h1 className="text-2xl font-semibold">Email Settings</h1>
    <section className="space-y-3 rounded-xl border bg-white p-5">
      <h2 className="font-semibold">Email sign-in verification</h2>
      <p className="text-sm text-slate-600">Require a six-digit email code for every account at sign-in.</p>
      {otpEnabled !== null && <p className="text-sm">Email sign-in codes are {otpEnabled ? 'on' : 'off'}.</p>}
      {otpEnabled === false && <p className="text-sm text-slate-600">
        {smtpSaved ? 'Turning this on signs you out so you can sign in with a code.' : 'Save SMTP settings below to turn on email codes.'}
      </p>}
      <button type="button" className="rounded border px-3 py-2 disabled:opacity-50"
        disabled={busy || otpEnabled === null || (!otpEnabled && !smtpSaved)} onClick={() => void toggleOtp()}>
        {otpEnabled ? 'Turn off email codes' : 'Turn on email codes'}
      </button>
    </section>
    <p className="text-sm text-slate-600">Configure email delivery for sign-in codes and payment approvals.</p>
    <form className="space-y-4 rounded-xl border bg-white p-5" onSubmit={event => {
      event.preventDefault();
      const button = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
      void submit(button?.value || 'save');
    }}>
      {([
        ['host', 'SMTP host', 'text'], ['port', 'SMTP port', 'number'], ['username', 'SMTP username', 'text'],
        ['password', 'SMTP password', 'password'], ['sender', 'Sender email', 'email'],
      ] as const).map(([key, label, type]) => <label className="block text-sm" key={key}>{label}
        <input className={field} type={type} value={configuration[key]} required={key !== 'username' && key !== 'password'}
          autoComplete={key === 'password' ? 'new-password' : 'off'}
          onChange={event => setConfiguration(current => ({ ...current, [key]: event.target.value }))} />
      </label>)}
      <label className="block text-sm">Encryption
        <select className={field} value={configuration.mode}
          onChange={event => setConfiguration(current => ({ ...current, mode: event.target.value }))}>
          <option value="starttls">STARTTLS</option>
          <option value="tls">TLS</option>
        </select>
      </label>
      <p className="text-sm text-slate-600">Leave the password blank to keep saved credentials. Use Send test email to verify delivery.</p>
      <div className="flex flex-wrap gap-3">
        <button className="rounded border px-3 py-2" disabled={busy} value="test">Send test email</button>
        <button className="rounded border px-3 py-2" disabled={busy} value="save">Save settings</button>
      </div>
    </form>
    {message && <p role="status">{message}</p>}
  </div>;
}
