import { createHash, randomBytes } from 'node:crypto';

/** A random URL-safe token with 256 bits of entropy. */
export const newToken = (): string => randomBytes(32).toString('base64url');

/** Tokens are stored only as hashes, so a database leak does not expose them. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');
