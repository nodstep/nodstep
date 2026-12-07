import { useState } from 'react';
import { PASSWORD_MIN_LENGTH } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { Centered } from '../App';

/**
 * The installer's first page. It creates the admin account the first time.
 * If the installation was started but not finished, it lets the admin back in
 * to carry on, with the setup code and a password.
 */
export function SetupPage({ codeRequired, adminCreated, onDone }: { codeRequired: boolean; adminCreated: boolean; onDone: () => Promise<void> }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== again) return setError('The two passwords are not the same.');
    setBusy(true);
    setError('');
    try {
      // The browser's own time zone is a good first guess for the company's.
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      await api('POST', '/api/setup', { email, password, timezone, ...(adminCreated ? {} : { name }), ...(codeRequired ? { code } : {}) });
      await onDone();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Centered>
      {adminCreated ? (
        <>
          <h2>Carry on setting up Nodstep</h2>
          <p>
            {codeRequired
              ? 'Setting up was started but not finished. Enter the setup code, the email address you used and your password to carry on where you left off. If you have forgotten the password, give a new one: for a day after you started, the setup code lets you choose it again.'
              : 'Setting up was started but not finished. Enter the email address you used and the password you chose to carry on where you left off.'}
          </p>
        </>
      ) : (
        <>
          <h2>Welcome. Let's set Nodstep up.</h2>
          <p>First, create the system admin: the person who looks after this installation. Everyone else is invited from inside.</p>
        </>
      )}
      <form onSubmit={submit}>
        {codeRequired && (
          <>
            <label>
              Setup code
              <input className="code-input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX-XXXX-XXXX" autoComplete="off" required autoFocus />
            </label>
            <p className="muted small">
              This shows you are the person who installed Nodstep. It is shown in the terminal where you ran <code>docker compose up</code>.
              If you cannot see it there, run <code>docker compose logs app</code> and look for "setup code", or open the app container's Logs in
              Docker Desktop. It works until setting up is finished.
            </p>
          </>
        )}
        {!adminCreated && (
          <label>
            Your name
            <input value={name} onChange={(e) => setName(e.target.value)} required autoFocus={!codeRequired} />
          </label>
        )}
        <label>
          Your work email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
        </label>
        <label>
          {adminCreated ? (codeRequired ? 'Password (your current one, or a new one)' : 'Your password') : 'Choose a password'}
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={PASSWORD_MIN_LENGTH} autoComplete="new-password" required />
        </label>
        <label>
          The same password again
          <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} minLength={PASSWORD_MIN_LENGTH} autoComplete="new-password" required />
        </label>
        <p className="muted small">At least {PASSWORD_MIN_LENGTH} characters. You will sign in with your email address and this password.</p>
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>
          {busy ? 'Working…' : adminCreated ? 'Carry on' : 'Create my account and continue'}
        </button>
      </form>
    </Centered>
  );
}
