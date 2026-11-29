import { createHash } from 'node:crypto';

/**
 * AI keys the provider has refused, so that a key which is set but does not
 * work is not mistaken for a connected AI model. Only a fingerprint of each
 * key is kept, in memory: a restart forgets it, and the next call finds out
 * again. A later call that works with the same key clears it.
 */
const refused = new Set<string>();
const fingerprint = (key: string): string => createHash('sha256').update(key).digest('hex');

export function noteKeyRefused(key: string | undefined): void {
  if (key) refused.add(fingerprint(key));
}

export function noteKeyWorks(key: string | undefined): void {
  if (key) refused.delete(fingerprint(key));
}

export function keyRefused(key: string | undefined): boolean {
  return Boolean(key) && refused.has(fingerprint(key!));
}
