/**
 * Telling a system admin that a newer version of Nodstep has been released.
 * The server asks GitHub for the latest release once a day. Nothing is
 * installed: the admin updates the server the usual way.
 */
import { z } from 'zod';

/** Where the releases are published. */
export const RELEASES_REPO = 'nodstep/nodstep';
/** The page that says how to update a server. */
export const UPDATE_GUIDE_URL = 'https://github.com/' + RELEASES_REPO + '/blob/main/docs/technical-guide.md#upgrading';

export const UpdateSettingsSchema = z
  .object({
    /** Ask GitHub once a day whether a newer version has been released. */
    check: z.boolean(),
  })
  .strict();

export interface UpdateStatusDto {
  /** The version this server runs, for example "0.1.0". */
  current: string;
  /** The server asks for new versions. */
  checking: boolean;
  /** Several companies are hosted: whoever runs the server is told of new versions, in its log. */
  hostedBy: boolean;
  /** The latest release found. Null: none found yet, or not checking. */
  latest: { version: string; url: string; publishedAt: string | null } | null;
  /** The latest release is newer than this server's version. */
  newer: boolean;
  /** When GitHub was last asked successfully. */
  checkedAt: string | null;
  /** Why the last check failed, if it did. */
  error: string | null;
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** "v1.2.3" or "1.2.3" as "1.2.3". Null for anything else, such as "1.2.3-beta.1". */
export function parseVersion(tag: string): string | null {
  const m = VERSION.exec(tag.trim());
  return m ? m[1] + '.' + m[2] + '.' + m[3] : null;
}

/** Whether version `a` is newer than version `b`. Both are "1.2.3". */
export function isNewerVersion(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}
