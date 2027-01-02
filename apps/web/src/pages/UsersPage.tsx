import { useCallback, useEffect, useState } from 'react';
import { mayEmailTheAi, roleLabel, type InvitationLinkDto, type RoleDto, type SettingsDto, type SignInMethodsDto, type UserConnectorDto, type UserDto } from '@nodstep/shared';
import { askConfirm } from '../confirm';
import { api, errorMessage, formatDate } from '../api';

interface Draft {
  id: string | null;
  name: string;
  email: string;
  status: 'active' | 'disabled';
  roleIds: string[];
  isAdmin: boolean;
  managerId: string;
  /** yyyy-mm-dd, or empty for no expiry. */
  expires: string;
  /** New users only: email the invitation now, or hold it back until Nodstep is ready. */
  sendInvitation: boolean;
}


/** The account stays usable until the end of the chosen day. */
/** How a person acts in one connector: with their own key or sign-in, or not yet. */
const connectorState = (c: UserConnectorDto): string =>
  c.state === 'key'
    ? 'Key from a system admin'
    : c.state === 'signed-in'
      ? c.renewsItself
        ? 'Signed in'
        : "Signed in (can't be renewed)"
      : c.state === 'ended'
        ? 'Sign-in ended'
        : 'Not signed in';

const toExpiry = (day: string): string | null => (day ? new Date(`${day}T23:59:59`).toISOString() : null);
const toDay = (iso: string | null): string => {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function UsersPage({ meId, onSelfChange }: { meId: string; onSelfChange: () => Promise<void> }) {
  const [users, setUsers] = useState<UserDto[]>([]);
  const [roles, setRoles] = useState<RoleDto[]>([]);
  /** Who may email the AI, from Settings; null until loaded or if it cannot be read. */
  const [allowed, setAllowed] = useState<{ domains: string[]; addresses: string[] } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  /** A new invitation link just made, shown so it can be copied by hand if the clipboard is not available. */
  const [invite, setInvite] = useState<(InvitationLinkDto & { name: string; copied: boolean }) | null>(null);
  /** What happened to the invitation just sent: delivered, held in the mail catcher, or not sent at all. */
  const [sent, setSent] = useState<{ name: string; email: string; delivery: SignInMethodsDto['delivery']; again?: boolean } | null>(null);
  /** The name of someone just added without an invitation. */
  const [held, setHeld] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [u, r] = await Promise.all([api<UserDto[]>('GET', '/api/users'), api<RoleDto[]>('GET', '/api/roles')]);
      setUsers(u);
      setRoles(r);
      setError('');
      // Only to warn about an address that cannot email the AI; the page works without it.
      api<SettingsDto>('GET', '/api/settings').then((s) => setAllowed(s.email), () => setAllowed(null));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const edit = (u: UserDto) => {
    setFormError('');
    setDraft({
      id: u.id,
      name: u.name,
      email: u.email,
      status: u.status,
      roleIds: u.roles.map((r) => r.id),
      isAdmin: u.isAdmin,
      managerId: u.managerId ?? '',
      expires: toDay(u.expiresAt),
      sendInvitation: false,
    });
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setFormError('');
    try {
      if (draft.id) {
        await api('PATCH', `/api/users/${draft.id}`, {
          name: draft.name,
          email: draft.email,
          status: draft.status,
          roleIds: draft.roleIds,
          isAdmin: draft.isAdmin,
          managerId: draft.managerId || null,
          expiresAt: toExpiry(draft.expires),
        });
      } else {
        const created = await api<UserDto>('POST', '/api/users', {
          name: draft.name,
          email: draft.email,
          roleIds: draft.roleIds,
          isAdmin: draft.isAdmin,
          managerId: draft.managerId || null,
          expiresAt: toExpiry(draft.expires),
          sendInvitation: draft.sendInvitation,
        });
        if (draft.sendInvitation) {
          // Say where the invitation went. Without email, the link to pass on is made at once.
          const { delivery } = await api<SignInMethodsDto>('GET', '/api/auth/methods');
          setSent({ name: created.name, email: created.email, delivery });
          if (delivery.kind === 'log') await copyLink(created);
        } else {
          setHeld(created.name);
        }
      }
      const wasSelf = draft.id === meId;
      setDraft(null);
      // Changing your own groups or admin status can remove your access to this page.
      if (wasSelf) await onSelfChange();
      await load();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  // For when email does not reach the person: a fresh link the admin passes on themselves.
  const unlinkChat = async (u: UserDto) => {
    if (!u.chatAccount) return;
    const { channel, name } = u.chatAccount;
    if (!(await askConfirm('Unlink the ' + channel + ' account ' + name + ' from ' + u.name + '? Nodstep stops acting on messages from it until they link it again.', { confirmLabel: 'Unlink' }))) return;
    setError('');
    try {
      await api('DELETE', '/api/users/' + u.id + '/chat');
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  /** Email the invitation, the first one or again with a new link; earlier links stop working. */
  const resend = async (u: UserDto) => {
    const question = u.invited
      ? 'Email a new invitation to ' + u.name + ' at ' + u.email + '? Any earlier invitation link for them stops working.'
      : 'Email the invitation to ' + u.name + ' at ' + u.email + '? With it they choose their password and can sign in.';
    if (!(await askConfirm(question, { confirmLabel: u.invited ? 'Resend' : 'Send', danger: false }))) return;
    setError('');
    setInvite(null);
    setSent(null);
    setHeld(null);
    try {
      await api('POST', `/api/users/${u.id}/resend-invitation`);
      const { delivery } = await api<SignInMethodsDto>('GET', '/api/auth/methods');
      setSent({ name: u.name, email: u.email, delivery, again: u.invited });
      if (delivery.kind === 'log') await copyLink(u);
      // Someone not invited before now is.
      else if (!u.invited) await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const copyLink = async (u: UserDto) => {
    setError('');
    setInvite(null);
    setHeld(null);
    try {
      const made = await api<InvitationLinkDto>('POST', `/api/users/${u.id}/invitation-link`);
      let copied = false;
      try {
        await navigator.clipboard.writeText(made.link);
        copied = true;
      } catch {
        // The link is on the page to copy by hand.
      }
      setInvite({ ...made, name: u.name, copied });
      // A link made for someone not invited before counts as their invitation.
      if (!u.invited) await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const toggleRole = (id: string) =>
    setDraft((d) => d && { ...d, roleIds: d.roleIds.includes(id) ? d.roleIds.filter((r) => r !== id) : [...d.roleIds, id] });

  return (
    <>
      <div className="row">
        <h1>Users</h1>
        <button
          className="primary"
          onClick={() => {
            setFormError('');
            setSent(null);
            setHeld(null);
            setInvite(null);
            // New users start in the default groups, such as Staff.
            setDraft({
              id: null,
              name: '',
              email: '',
              status: 'active',
              roleIds: roles.filter((r) => r.isDefault).map((r) => r.id),
              isAdmin: false,
              managerId: '',
              expires: '',
              sendInvitation: true,
            });
          }}
        >
          Add user
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {held && (
        <p className="callout note">
          Added {held}. No invitation was sent. When you are ready, use Send invitation next to their name.{' '}
          <button className="link" onClick={() => setHeld(null)}>
            Close
          </button>
        </p>
      )}
      {sent && (
        <p className="callout note">
          {sent.delivery.kind === 'inbox' ? (
            <>{sent.again ? 'Sent a new invitation to ' + sent.name : 'Invited ' + sent.name}. The invitation was emailed to {sent.email}.</>
          ) : sent.delivery.kind === 'catcher' ? (
            <>
              {sent.again ? 'Sent a new invitation to ' + sent.name : 'Invited ' + sent.name}. Email is not set up yet, so the invitation went to the built-in mail catcher
              {sent.delivery.catcherUrl ? (
                <>
                  {' '}
                  at{' '}
                  <a href={sent.delivery.catcherUrl} target="_blank" rel="noreferrer">
                    {sent.delivery.catcherUrl}
                  </a>
                </>
              ) : null}
              , not to {sent.email}. Use Copy invitation link to pass it on yourself.
            </>
          ) : (
            <>{sent.again ? 'Made a new invitation for ' + sent.name : 'Invited ' + sent.name}. Sending email is turned off, so no invitation was emailed. Pass on the link below yourself.</>
          )}{' '}
          <button className="link" onClick={() => setSent(null)}>
            Close
          </button>
        </p>
      )}
      {invite && (
        <section className="panel highlight">
          <h2>Invitation link for {invite.name}</h2>
          <p>
            {invite.copied ? 'Copied. ' : 'Copy this link. '}Send it to {invite.name} yourself, for example in a chat message. With it they choose
            their password. It works once, until {formatDate(invite.expiresAt)}. Any earlier invitation link for them no longer works.
          </p>
          <div className="copyable">{invite.link}</div>
          <div className="actions">
            <button onClick={() => setInvite(null)}>Done</button>
          </div>
        </section>
      )}
      <p className="muted">
        What people may do comes from their groups, set up under Groups: which workflows they may start, and whose steps they may approve. A
        system admin may do everything, including managing users, groups and settings, and writing workflows and rules. Workflow steps that ask "the requester's manager" go to the person chosen as Direct manager here.
      </p>

      {draft && (
        <form className="panel" onSubmit={save}>
          <h2>{draft.id ? `Edit ${draft.name} (${draft.email})` : 'Add a user'}</h2>
          <div className="grid">
            <label>
              Name
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} required autoFocus />
            </label>
            <label>
              Email
              <input type="email" value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} required />
              {draft.id && draft.email.trim().toLowerCase() !== users.find((u) => u.id === draft.id)?.email && (
                <span className="note muted small">The new address is used at once. Both addresses are told by email.</span>
              )}
              {allowed && draft.email.includes('@') && !mayEmailTheAi(draft.email, allowed) && (
                <span className="note muted small">This address cannot email the AI yet. Add it, or its domain, under Settings, in Email.</span>
              )}
            </label>
            <label>
              Direct manager (optional)
              <select value={draft.managerId} onChange={(e) => setDraft({ ...draft, managerId: e.target.value })}>
                <option value="">None</option>
                {users
                  .filter((u) => u.id !== draft.id)
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                      {u.status === 'disabled' ? ' (disabled)' : ''}
                    </option>
                  ))}
              </select>
              <span className="note muted small">Asked by steps for "the requester's manager", unless disabled.</span>
            </label>
            <label>
              Access expires (optional)
              <input type="date" value={draft.expires} onChange={(e) => setDraft({ ...draft, expires: e.target.value })} />
              <span className="note muted small">The account is disabled at the end of this day.</span>
            </label>
            {draft.id && (
              <label>
                Status
                <select value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as Draft['status'] })}>
                  <option value="active">Active</option>
                  <option value="disabled">Disabled</option>
                </select>
                <span className="note muted small">A disabled user cannot sign in, and is signed out at once.</span>
              </label>
            )}
          </div>
          <label className="check">
            <input type="checkbox" checked={draft.isAdmin} onChange={(e) => setDraft({ ...draft, isAdmin: e.target.checked })} />
            System admin: may do everything, including managing users, groups and settings, and writing workflows and rules
          </label>
          <fieldset>
            <legend>Groups</legend>
            {roles.map((r) => (
              <label key={r.id} className="check">
                <input type="checkbox" checked={draft.roleIds.includes(r.id)} onChange={() => toggleRole(r.id)} />
                {roleLabel(r.name)}
              </label>
            ))}
            {draft.roleIds.length === 0 && !draft.isAdmin && <p className="muted small">Choose at least one group, or make the user a system admin.</p>}
          </fieldset>
          {!draft.id && (
            <>
              <label className="check">
                <input type="checkbox" checked={draft.sendInvitation} onChange={(e) => setDraft({ ...draft, sendInvitation: e.target.checked })} />
                Send the invitation now
              </label>
              {!draft.sendInvitation && (
                <p className="muted small">
                  They are added without being told, for example while Nodstep is still being set up. They can already email the AI, if their
                  address is allowed under Settings, in Email. When you are ready, use Send invitation next to their name.
                </p>
              )}
            </>
          )}
          <p className="muted">
            Adding someone, or changing their groups or system admin tick, is recorded in the audit log and emailed to all system admins.
          </p>
          {formError && <p className="error">{formError}</p>}
          <div className="actions">
            <button className="primary" disabled={busy || (draft.roleIds.length === 0 && !draft.isAdmin)}>
              {draft.id ? 'Save changes' : draft.sendInvitation ? 'Add and send invitation' : 'Add user'}
            </button>
            <button type="button" onClick={() => setDraft(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Email</th>
            <th>System admin</th>
            <th>Groups</th>
            <th>Direct manager</th>
            <th>Status</th>
            <th>Connectors</th>
            <th>Access expires</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id}>
              <td>{u.name}</td>
              <td>{u.email}</td>
              <td>{u.isAdmin ? 'Yes' : ''}</td>
              <td>{u.roles.map((r) => roleLabel(r.name)).join(', ') || <span className="muted">None</span>}</td>
              <td>{users.find((m) => m.id === u.managerId)?.name ?? ''}</td>
              <td>
                <span className={`badge ${u.status}`}>{u.status === 'active' ? 'Active' : 'Disabled'}</span>
                {!u.hasPassword && <div className="muted small">{u.invited ? 'Has not chosen a password yet' : 'Not invited yet'}</div>}
                {u.chatAccount && (
                  <div className="muted small">
                    {u.chatAccount.channel}: {u.chatAccount.name}
                  </div>
                )}
              </td>
              <td>
                {u.connectors.length === 0 ? (
                  <span className="muted">None</span>
                ) : (
                  u.connectors.map((c) => (
                    <div key={c.name} className={c.state === 'ended' ? 'error small' : c.state === 'none' ? 'muted small' : 'small'}>
                      {c.name}: {connectorState(c)}
                    </div>
                  ))
                )}
              </td>
              <td>{formatDate(u.expiresAt) || 'Never'}</td>
              <td className="right">
                <button className="link" onClick={() => edit(u)} aria-label={'Edit ' + u.name}>
                  Edit
                </button>
                {!u.hasPassword && u.status === 'active' && (
                  <>
                    <br />
                    <button className="link" onClick={() => void resend(u)}>
                      {u.invited ? 'Resend invitation' : 'Send invitation'}
                    </button>
                    <br />
                    <button className="link" onClick={() => void copyLink(u)}>
                      Copy invitation link
                    </button>
                  </>
                )}
                {u.chatAccount && (
                  <>
                    <br />
                    <button className="link" onClick={() => void unlinkChat(u)}>
                      Unlink {u.chatAccount.channel}
                    </button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
