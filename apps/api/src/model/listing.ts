/** What each provider's model lister gives back. See catalog.ts. */
import type { ModelOption } from '@nodstep/shared';

/** What a provider listed: the main models, and every id it named. */
export interface Listing {
  models: Listed[];
  offered: string[];
}

export interface Listed extends ModelOption {
  family: string;
  /** Seconds since 1970, for picking the newest of a family. */
  created: number;
}

/** Why a provider's model list could not be had, in words for an admin. */
export async function listingFailure(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  let message = '';
  try {
    message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? '';
  } catch {
    // Not JSON: the status says enough.
  }
  if (res.status === 401 || res.status === 403) return 'The provider refused the API key.';
  return 'The provider answered ' + res.status + (message ? ': ' + message : '.');
}
