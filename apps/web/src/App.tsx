import { useCallback, useEffect, useRef, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { mayWorkOnWorkflows, type MeDto, type SetupStatusDto } from '@nodstep/shared';
import { api, ApiError, errorMessage, whenSignedOut } from './api';
import { AuditPage } from './pages/AuditPage';
import { ConfirmEmailPage } from './pages/ConfirmEmailPage';
import { ConfirmRequestPage } from './pages/ConfirmRequestPage';
import { HomePage } from './pages/HomePage';
import { InboxPage } from './pages/InboxPage';
import { JobPage } from './pages/JobPage';
import { JobsPage } from './pages/JobsPage';
import { LoginPage } from './pages/LoginPage';
import { MailboxesPage } from './pages/MailboxesPage';
import { ReceivedEmailPage } from './pages/ReceivedEmailPage';
import { RulesPage } from './pages/RulesPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';
import { GroupsPage } from './pages/GroupsPage';
import { UsersPage } from './pages/UsersPage';
import { VerifyPage } from './pages/VerifyPage';
import { WorkflowPage, WorkflowsPage } from './pages/WorkflowsPage';
import { ActionsPage } from './pages/ActionsPage';
import { ConnectorsPage } from './pages/ConnectorsPage';
import { AiConnected } from './components';
import { UpdateBanner } from './UpdateBanner';
import { LogoMark } from './Logo';

type Session =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'setup'; codeRequired: boolean; adminCreated: boolean }
  | { state: 'installing'; me: MeDto }
  | { state: 'anonymous' }
  | { state: 'signedIn'; me: MeDto };

export function App() {
  const [session, setSession] = useState<Session>({ state: 'loading' });
  const location = useLocation();

  const refresh = useCallback(async () => {
    try {
      const status = await api<SetupStatusDto>('GET', '/api/setup/status');
      let me: MeDto | null = null;
      try {
        me = await api<MeDto>('GET', '/api/me');
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) throw err;
      }
      if (status.needsSetup) {
        // Until the installation is finished, the admin sees the installer and nothing else.
        if (me?.permissions.system.admin) return setSession({ state: 'installing', me });
        return setSession({ state: 'setup', codeRequired: status.codeRequired, adminCreated: status.adminCreated });
      }
      setSession(me ? { state: 'signedIn', me } : { state: 'anonymous' });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setSession({ state: 'anonymous' });
      else setSession({ state: 'error', message: errorMessage(err) });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    whenSignedOut(() => setSession((s) => (s.state === 'signedIn' ? { state: 'anonymous' } : s)));
    return () => whenSignedOut(null);
  }, []);

  if (session.state === 'loading') return <Centered>Loading…</Centered>;
  if (session.state === 'error') {
    return (
      <Centered>
        <p className="error">{session.message}</p>
        <button onClick={() => void refresh()}>Try again</button>
      </Centered>
    );
  }
  if (session.state === 'setup') return <SetupPage codeRequired={session.codeRequired} adminCreated={session.adminCreated} onDone={refresh} />;
  if (location.pathname === '/auth/verify') return <VerifyPage onDone={refresh} />;
  if (location.pathname === '/auth/confirm-email') return <ConfirmEmailPage />;
  if (location.pathname === '/auth/confirm-request') return <ConfirmRequestPage />;
  if (session.state === 'anonymous') return <LoginPage onSignedIn={refresh} />;

  // The installer has the same frame as the product, but no menu and only the installer in it.
  const installing = session.state === 'installing';
  const { me } = session;
  const isAdmin = me.permissions.system.admin;
  const canApproveRules = me.permissions.rules.approve.length > 0;
  const canEditWorkflows = mayWorkOnWorkflows(me.permissions);
  // Someone who only decides, such as a fallback approver, starts nothing: no "Ask the AI" or "New job" for them.
  const start = me.permissions.workflows.start;
  const mayStart = start === '*' || start.length > 0;
  const signOut = async () => {
    try {
      await api('POST', '/api/auth/logout');
      setSession({ state: 'anonymous' });
    } catch (err) {
      // Not signed out: the server still holds the session. Say so instead of doing nothing.
      setSession({ state: 'error', message: 'You are not signed out yet. ' + errorMessage(err) });
    }
  };

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">
          <LogoMark />
          Nodstep
        </span>
        <nav hidden={installing}>
          <NavLink to="/" end>
            Inbox
          </NavLink>
          <NavLink to="/jobs">Jobs</NavLink>
          {canEditWorkflows && <NavLink to="/workflows">Workflows</NavLink>}
          {(canEditWorkflows || isAdmin) && <NavLink to="/actions">Actions</NavLink>}
          {canApproveRules && <NavLink to="/rules">Rules</NavLink>}
          {isAdmin && <AdminMenu />}
        </nav>
        <span className="who">
          {installing ? <span>{me.user.email}</span> : <NavLink to="/account">{me.user.email}</NavLink>}
          <button className="link" onClick={() => void signOut()}>
            Sign out
          </button>
        </span>
      </header>
      {isAdmin && !installing && <UpdateBanner />}
      <main>
        <AiConnected.Provider value={me.aiConnected}>
        {installing ? (
          <SettingsPage installing onFinished={refresh} />
        ) : (
        <Routes>
          <Route path="/" element={<InboxPage mayStart={mayStart} />} />
          <Route path="/jobs" element={<JobsPage showTests={canEditWorkflows} mayStart={mayStart} />} />
          <Route path="/jobs/:id" element={<JobPage />} />
          {canEditWorkflows && <Route path="/workflows" element={<WorkflowsPage permissions={me.permissions} />} />}
          {canEditWorkflows && <Route path="/workflows/:id" element={<WorkflowPage canApproveRules={canApproveRules} isAdmin={isAdmin} />} />}
          {(canEditWorkflows || isAdmin) && <Route path="/actions" element={<ActionsPage isAdmin={isAdmin} />} />}
          {canApproveRules && <Route path="/rules" element={<RulesPage />} />}
          <Route path="/account" element={<HomePage me={me} />} />
          {isAdmin && <Route path="/users" element={<UsersPage meId={me.user.id} onSelfChange={refresh} />} />}
          {isAdmin && <Route path="/groups" element={<GroupsPage onSelfChange={refresh} />} />}
          {isAdmin && <Route path="/connectors" element={<ConnectorsPage />} />}
          {isAdmin && <Route path="/settings/:page?" element={<SettingsPage />} />}
          {isAdmin && <Route path="/email" element={<Navigate to="/settings/email" replace />} />}
          {isAdmin && <Route path="/mailboxes" element={<MailboxesPage />} />}
          {isAdmin && <Route path="/received-email" element={<ReceivedEmailPage />} />}
          {/* The old Quarantine page, linked from earlier notice emails. */}
          {isAdmin && <Route path="/quarantine" element={<Navigate to="/received-email?show=quarantined" replace />} />}
          {isAdmin && <Route path="/audit" element={<AuditPage />} />}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        )}
        </AiConnected.Provider>
      </main>
    </div>
  );
}

/** The system admin's pages, in one menu so the bar stays on one line. */
const ADMIN_PAGES = [
  ['/users', 'Users'],
  ['/groups', 'Groups'],
  ['/connectors', 'Connectors'],
  ['/settings', 'Settings'],
  ['/received-email', 'Received email'],
  ['/mailboxes', 'Shared mailboxes'],
  ['/audit', 'Audit log'],
] as const;

function AdminMenu() {
  const { pathname } = useLocation();
  const menu = useRef<HTMLDetailsElement>(null);
  const active = ADMIN_PAGES.some(([to]) => pathname === to || pathname.startsWith(to + '/'));
  // Closes after choosing a page, and on a click anywhere else.
  useEffect(() => {
    if (menu.current) menu.current.open = false;
  }, [pathname]);
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (menu.current && !menu.current.contains(e.target as Node)) menu.current.open = false;
    };
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, []);
  return (
    <details ref={menu} className={'menu' + (active ? ' active' : '')}>
      <summary>Admin</summary>
      <div className="menu-list">
        {ADMIN_PAGES.map(([to, label]) => (
          <NavLink key={to} to={to}>
            {label}
          </NavLink>
        ))}
      </div>
    </details>
  );
}

export function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="centered">
      <div className="card">
        <h1 className="brand">
          <LogoMark size={28} />
          Nodstep
        </h1>
        <p className="tagline">Your workflows. Your approval rules. AI does the work.</p>
        {children}
      </div>
    </div>
  );
}
