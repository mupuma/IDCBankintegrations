'use client';

import { useCallback, useEffect, useState } from 'react';
import { ROLES, ROLE_LABELS, type Role } from '@/app/lib/permissions';
import Modal from '@/app/components/Modal';

interface PortalUserRow {
  id: number;
  username: string;
  email: string | null;
  role: Role;
  roleLabel: string;
  isActive: boolean;
}

const ROLE_OPTIONS = Object.values(ROLES);
const fieldClass = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100';

export default function UsersPage() {
  const [users, setUsers] = useState<PortalUserRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<Role>(ROLES.OPERATOR);

  const [editingUser, setEditingUser] = useState<PortalUserRow | null>(null);
  const [editRole, setEditRole] = useState<Role>(ROLES.OPERATOR);
  const [editPassword, setEditPassword] = useState('');

  const loadUsers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/v1/users', { credentials: 'include' });
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error || 'Could not load users');
      setUsers(Array.isArray(data.users) ? data.users : []);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to load users');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  function openCreate() {
    setNewUsername('');
    setNewEmail('');
    setNewPassword('');
    setNewRole(ROLES.OPERATOR);
    setFormError(null);
    setShowCreate(true);
  }

  function closeCreate() {
    if (saving) return;
    setShowCreate(false);
    setNewPassword('');
    setFormError(null);
  }

  function openEdit(user: PortalUserRow) {
    setEditingUser(user);
    setEditRole(user.role);
    setEditEmail(user.email ?? '');
    setEditPassword('');
    setFormError(null);
  }

  function closeEdit() {
    if (saving) return;
    setEditingUser(null);
    setEditPassword('');
    setFormError(null);
  }

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    setFormError(null);
    setMessage(null);
    setSaving(true);
    try {
      const response = await fetch('/api/v1/users', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: newUsername,
          email: newEmail,
          password: newPassword,
          role: newRole,
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        setFormError(data?.error || 'Failed to create user');
        return;
      }

      setMessage(`User ${newUsername} created.`);
      setNewUsername('');
      setNewPassword('');
      setNewRole(ROLES.OPERATOR);
      setShowCreate(false);
      void loadUsers();
    } catch {
      setFormError('Failed to create user');
    } finally {
      setSaving(false);
    }
  }

  async function handleUpdate(event: React.FormEvent) {
    event.preventDefault();
    const user = editingUser;
    if (!user) return;
    setFormError(null);
    setMessage(null);
    setSaving(true);

    const body: Record<string, unknown> = { role: editRole, isActive: user.isActive };
    if (editEmail.trim()) body.email = editEmail;
    if (editPassword.trim()) body.password = editPassword;

    try {
      const response = await fetch(`/api/v1/users/${user.id}`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const data = await response.json();
      if (!response.ok) {
        setFormError(data?.error || 'Failed to update user');
        return;
      }

      setMessage(`User ${user.username} updated.`);
      setEditingUser(null);
      setEditPassword('');
      void loadUsers();
    } catch {
      setFormError('Failed to update user');
    } finally {
      setSaving(false);
    }
  }

  async function toggleActive(user: PortalUserRow) {
    setError(null);
    setMessage(null);

    const response = await fetch(`/api/v1/users/${user.id}`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: !user.isActive }),
    });

    const data = await response.json();
    if (!response.ok) {
      setError(data?.error || 'Failed to update user status');
      return;
    }

    setMessage(`User ${user.username} ${user.isActive ? 'deactivated' : 'activated'}.`);
    void loadUsers();
  }

  const formErrorBox = formError ? (
    <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
      {formError}
    </div>
  ) : null;

  const roleSelect = (value: Role, onChange: (role: Role) => void) => (
    <select value={value} onChange={(event) => onChange(event.target.value as Role)} className={fieldClass}>
      {ROLE_OPTIONS.map((role) => (
        <option key={role} value={role}>
          {ROLE_LABELS[role]}
        </option>
      ))}
    </select>
  );

  const cancelButton = (onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      disabled={saving}
      className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
    >
      Cancel
    </button>
  );

  return (
    <div>
      <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">User Management</h1>
          <p className="mt-1 text-sm text-slate-500">
            Create portal users and assign roles with permission-based access.
          </p>
        </div>
        <button
          type="button"
          onClick={openCreate}
          className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        >
          Add user
        </button>
      </div>

      <div className="mb-6 grid gap-4 md:grid-cols-3">
        {(Object.keys(ROLE_LABELS) as Role[]).map((role) => (
          <div key={role} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <p className="text-sm font-bold text-slate-900">{ROLE_LABELS[role]}</p>
            <p className="mt-1 text-xs text-slate-500">
              {role === ROLES.ADMIN && 'Manages users and views audit logs. Cannot edit bank details or submit payments.'}
              {role === ROLES.APPROVER && 'Reviews assigned payment approvals. Payment initiation requires a separate operator account.'}
              {role === ROLES.BANK_DETAILS_MAKER && 'Creates and maintains bank details. Cannot submit payments to bank queues.'}
              {role === ROLES.OPERATOR && 'Submits payments to bank queues and manages payment recovery. Cannot edit bank details.'}
              {role === ROLES.VIEWER && 'Read-only access to bank details, payments, and queues.'}
            </p>
          </div>
        ))}
      </div>

      {error ? (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      ) : null}
      {message ? (
        <div role="status" className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
          {message}
        </div>
      ) : null}

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
        <table className="min-w-full divide-y divide-slate-200 text-sm">
          <thead className="bg-slate-50">
            <tr>
              <th className="px-4 py-3 text-left font-semibold text-slate-600">Username</th>
              <th className="px-4 py-3 text-left font-semibold text-slate-600">Email</th>
              <th className="px-4 py-3 text-left font-semibold text-slate-600">Role</th>
              <th className="px-4 py-3 text-left font-semibold text-slate-600">Status</th>
              <th className="px-4 py-3 text-right font-semibold text-slate-600">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                  Loading users…
                </td>
              </tr>
            ) : users.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                  No users found.
                </td>
              </tr>
            ) : (
              users.map((user) => (
                <tr key={user.id} className="hover:bg-slate-50/80">
                  <td className="px-4 py-3 font-medium text-slate-900">{user.username}</td>
                  <td className="px-4 py-3 text-slate-700">{user.email ?? 'Email needed'}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-slate-700">{user.roleLabel}</td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ${
                        user.isActive
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      {user.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex justify-end gap-2 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => openEdit(user)}
                        className="rounded-lg px-3 py-1 text-xs font-semibold text-blue-600 hover:bg-blue-50"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => void toggleActive(user)}
                        className="rounded-lg px-3 py-1 text-xs font-semibold text-amber-700 hover:bg-amber-50"
                      >
                        {user.isActive ? 'Deactivate' : 'Activate'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={showCreate}
        title="Add user"
        description="Create a portal user and choose their role."
        onClose={closeCreate}
        footer={
          <>
            {cancelButton(closeCreate)}
            <button
              type="submit"
              form="create-user-form"
              disabled={saving}
              className="rounded-lg bg-[#f26522] px-4 py-2 text-sm font-semibold text-white hover:bg-[#e05a1c] disabled:opacity-50"
            >
              {saving ? 'Creating…' : 'Create user'}
            </button>
          </>
        }
      >
        <form id="create-user-form" onSubmit={handleCreate} className="space-y-4">
          {formErrorBox}
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Username</span>
            <input
              value={newUsername}
              onChange={(event) => setNewUsername(event.target.value)}
              required
              autoComplete="off"
              className={fieldClass}
            />
          </label>
          <label className="block text-sm">
            Email
            <input type="email" value={newEmail} onChange={event => setNewEmail(event.target.value)}
              maxLength={254} required className={fieldClass} />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Password</span>
            <input
              type="password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              required
              autoComplete="new-password"
              className={fieldClass}
            />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Role</span>
            {roleSelect(newRole, setNewRole)}
          </label>
        </form>
      </Modal>

      <Modal
        open={editingUser !== null}
        title={editingUser ? `Edit ${editingUser.username}` : 'Edit user'}
        description="Change the role, or set a new password. Leave the password blank to keep the current one."
        onClose={closeEdit}
        footer={
          <>
            {cancelButton(closeEdit)}
            <button
              type="submit"
              form="edit-user-form"
              disabled={saving}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </>
        }
      >
        <form id="edit-user-form" onSubmit={handleUpdate} className="space-y-4">
          {formErrorBox}
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Role</span>
            {roleSelect(editRole, setEditRole)}
          </label>
          <label className="block text-sm">
            Email
            <input type="email" value={editEmail} onChange={event => setEditEmail(event.target.value)}
              maxLength={254} required className={fieldClass} />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">New password (optional)</span>
            <input
              type="password"
              value={editPassword}
              onChange={(event) => setEditPassword(event.target.value)}
              autoComplete="new-password"
              className={fieldClass}
            />
          </label>
        </form>
      </Modal>
    </div>
  );
}
