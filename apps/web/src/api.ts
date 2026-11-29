let onSignedOut: (() => void) | null = null;

/** Tell the app what to do when the server says nobody is signed in, such as after signing out in another tab. */
export function whenSignedOut(handler: (() => void) | null): void {
  onSignedOut = handler;
}

/** Call the API. Throws an Error carrying the server's message on failure. */
export async function api<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // The request never got an answer: the server is stopped, or the network is down.
    throw new Error('Nodstep did not answer. Check that it is running and that you are online, then try again.');
  }
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    // The session ended elsewhere: show the sign-in page rather than a page of "Sign in to continue".
    // Sign-in requests are left out, so a wrong password shows its own message.
    if (res.status === 401 && !path.startsWith('/api/auth/')) onSignedOut?.();
    const message = (data as { error?: string } | null)?.error ?? `Request failed (${res.status}).`;
    throw new ApiError(res.status, message);
  }
  return data as T;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : 'Something went wrong.');

export function formatDate(iso: string | null, withTime = false): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString(undefined, withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' });
}
