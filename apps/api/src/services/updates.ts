/**
 * Finding out whether a newer version of Nodstep has been released, so that
 * system admins can be told. Once a day the web server asks GitHub for the
 * latest release of the public repository. The request carries nothing about
 * this server: no version, no address, no data. Nothing is downloaded or
 * installed; the admin updates the server the usual way.
 */
import { z } from 'zod';
import { isNewerVersion, parseVersion, RELEASES_REPO, type UpdateStatusDto } from '@nodstep/shared';
import { baseConfig, config } from '../config';
import { isMultiTenant } from '../tenancy';
import { ensureSettings } from './settings-store';
import { CURRENT_VERSION } from '../version';

const LATEST_RELEASE_URL = 'https://api.github.com/repos/' + RELEASES_REPO + '/releases/latest';
const DAY_MS = 24 * 60 * 60 * 1000;

/** What GitHub answers, as far as it is used. */
const ReleaseSchema = z.object({
  tag_name: z.string(),
  html_url: z.string(),
  published_at: z.string().nullable().optional(),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
});

interface Found {
  latest: UpdateStatusDto['latest'];
  checkedAt: string | null;
  error: string | null;
}
let found: Found = { latest: null, checkedAt: null, error: null };
/** The newest version already written to the log, so each is written once. */
let logged: string | null = null;

/**
 * Whether the server asks for new versions. With several companies hosted it
 * is the server's own setting; otherwise the one saved in the web UI wins.
 */
export const updateCheckOn = (): boolean => (isMultiTenant() ? baseConfig.UPDATE_CHECK : config.UPDATE_CHECK) === 'on';

/** Ask GitHub for the latest release. Keeps what it found, or why it could not ask. */
export async function checkForUpdate(fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    const res = await fetchImpl(LATEST_RELEASE_URL, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Nodstep-update-check' },
      signal: AbortSignal.timeout(15_000),
    });
    // No release published yet.
    if (res.status === 404) {
      found = { latest: null, checkedAt: new Date().toISOString(), error: null };
      return;
    }
    if (!res.ok) throw new Error('GitHub answered ' + res.status + '.');
    const release = ReleaseSchema.parse(await res.json());
    const version = parseVersion(release.tag_name);
    // Only a plain version number counts, and the link shown must lead to GitHub.
    const url = release.html_url.startsWith('https://github.com/') ? release.html_url : 'https://github.com/' + RELEASES_REPO + '/releases';
    const latest = version && !release.draft && !release.prerelease ? { version, url, publishedAt: release.published_at ?? null } : null;
    found = { latest, checkedAt: new Date().toISOString(), error: null };
    if (latest && isNewerVersion(latest.version, CURRENT_VERSION) && logged !== latest.version) {
      logged = latest.version;
      console.log('Nodstep ' + latest.version + ' is available; this server runs ' + CURRENT_VERSION + '. What is new: ' + latest.url);
    }
  } catch (err) {
    const why = err instanceof Error && err.name === 'TimeoutError' ? 'GitHub did not answer in time.' : err instanceof Error ? err.message : String(err);
    // What was found before still holds.
    found = { ...found, error: 'Could not check for a new version: ' + why };
  }
}

/** Forget what was found, for when checking is turned off. */
export function forgetUpdates(): void {
  found = { latest: null, checkedAt: null, error: null };
}

/** What the system admin is shown. */
export function updateStatus(): UpdateStatusDto {
  const hostedBy = isMultiTenant();
  const checking = updateCheckOn();
  // Company admins of a hosted company do not update the server, so they are not told.
  const latest = checking && !hostedBy ? found.latest : null;
  return {
    current: CURRENT_VERSION,
    checking,
    hostedBy,
    latest,
    newer: latest !== null && isNewerVersion(latest.version, CURRENT_VERSION),
    checkedAt: checking && !hostedBy ? found.checkedAt : null,
    error: checking && !hostedBy ? found.error : null,
  };
}

/** Check now and then once a day, for as long as the web server runs. */
export function startUpdateChecks(): void {
  const tick = async () => {
    // A change saved in the web UI is in memory by now.
    if (!isMultiTenant()) await ensureSettings().catch(() => undefined);
    if (updateCheckOn()) await checkForUpdate();
  };
  void tick();
  setInterval(() => void tick(), DAY_MS).unref();
}
