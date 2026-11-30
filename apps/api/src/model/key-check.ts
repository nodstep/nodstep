/**
 * AI keys the provider has refused, so that a key which is set but does not
 * work is not mistaken for a connected AI model. Kept in memory only: a
 * restart forgets them, and the next call finds out again. A later call that
 * works with the same key removes it, so only keys the provider refuses, which
 * cannot be used, are ever held here. The keys in use are in the settings, in
 * the same memory, either way.
 */
const refused = new Set<string>();

export function noteKeyRefused(key: string | undefined): void {
  if (key) refused.add(key);
}

export function noteKeyWorks(key: string | undefined): void {
  if (key) refused.delete(key);
}

export function keyRefused(key: string | undefined): boolean {
  return Boolean(key) && refused.has(key!);
}
