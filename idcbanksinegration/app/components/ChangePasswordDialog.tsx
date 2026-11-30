'use client';

import { useEffect, useId, useRef, useState } from 'react';

type Props = {
  firstLogin?: boolean;
  onClose: () => void;
  onSuccess: (role?: string) => void;
};

export default function ChangePasswordDialog({ firstLogin = false, onClose, onSuccess }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (newPassword !== confirmation) {
      setError('The new passwords do not match.');
      return;
    }
    setError('');
    setPending(true);
    try {
      const response = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstLogin, currentPassword, newPassword }),
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error || 'Unable to change your password.');
        return;
      }
      onSuccess(data.user?.role);
    } catch {
      setError('Unable to change your password. Try again.');
    } finally {
      setPending(false);
    }
  }

  const inputClass = 'mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2';
  return (
    <dialog ref={dialog} aria-labelledby={headingId} onCancel={event => {
      event.preventDefault();
      if (!pending) onClose();
    }} className="m-auto w-[min(28rem,calc(100%-2rem))] rounded-xl border border-slate-200 bg-white p-6 text-slate-900 shadow-xl backdrop:bg-slate-950/50">
      <h2 id={headingId} className="text-lg font-semibold">Change password</h2>
      {firstLogin && <p className="mt-2 text-sm text-slate-600">Replace your temporary password to continue signing in.</p>}
      <form onSubmit={submit} className="mt-5 space-y-4 text-sm">
        {!firstLogin && <label className="block font-medium">Current password
          <input autoFocus required type="password" autoComplete="current-password" className={inputClass}
            value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} />
        </label>}
        <label className="block font-medium">New password
          <input autoFocus={firstLogin} required minLength={12} type="password" autoComplete="new-password" className={inputClass}
            value={newPassword} onChange={event => setNewPassword(event.target.value)} />
          <span className="mt-1 block font-normal text-slate-600">Use at least 12 characters.</span>
        </label>
        <label className="block font-medium">Confirm new password
          <input required type="password" autoComplete="new-password" className={inputClass}
            value={confirmation} onChange={event => setConfirmation(event.target.value)} />
        </label>
        {error && <p role="alert" className="text-rose-700">{error}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" disabled={pending} onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2">
            {firstLogin ? 'Back to sign in' : 'Cancel'}
          </button>
          <button type="submit" disabled={pending} className="rounded-lg bg-slate-900 px-4 py-2 font-semibold text-white disabled:opacity-50">
            {pending ? 'Saving…' : 'Save password'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
