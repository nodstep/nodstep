import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { UPDATE_GUIDE_URL, type UpdateStatusDto } from '@nodstep/shared';
import { api } from './api';

/** The version the admin closed the notice for, in this browser. It shows again for the next one. */
const DISMISSED = 'nodstep.update-dismissed';

const dismissedVersion = (): string | null => {
  try {
    return localStorage.getItem(DISMISSED);
  } catch {
    return null;
  }
};

/**
 * For system admins: a line under the menu bar when a newer version of
 * Nodstep has been released. Updating is done on the server, as the guide
 * says; nothing is installed from here.
 */
export function UpdateBanner() {
  const [status, setStatus] = useState<UpdateStatusDto | null>(null);
  const [dismissed, setDismissed] = useState(dismissedVersion);
  const { pathname } = useLocation();

  // Asked again on each page, so a change under Settings shows on the next page opened.
  useEffect(() => {
    // Not being told of an update is no reason to show an error.
    api<UpdateStatusDto>('GET', '/api/updates').then(setStatus, () => undefined);
  }, [pathname]);

  if (!status?.newer || !status.latest || dismissed === status.latest.version) return null;
  const { version, url } = status.latest;
  const close = () => {
    try {
      localStorage.setItem(DISMISSED, version);
    } catch {
      // Private browsing may refuse: it then stays closed until the page is opened again.
    }
    setDismissed(version);
  };

  return (
    <div className="update-bar" role="status">
      <span>
        <strong>Nodstep {version} is available.</strong> This server runs {status.current}.
      </span>
      <a href={url} target="_blank" rel="noreferrer">
        What's new
      </a>
      <a href={UPDATE_GUIDE_URL} target="_blank" rel="noreferrer">
        How to update
      </a>
      <Link to="/settings/updates">Settings</Link>
      <button className="link" onClick={close}>
        Dismiss
      </button>
    </div>
  );
}
