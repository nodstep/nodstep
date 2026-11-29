import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from '../config';
import { HttpError } from '../errors';

/**
 * Connector and shared-mailbox credentials are encrypted at rest with AES-256-GCM. The key comes
 * from the environment, not the database, so a copy of the database alone
 * does not reveal them.
 */
function key(): Buffer {
  if (!config.CONNECTOR_SECRET_KEY) {
    throw new HttpError(400, 'Passwords and keys cannot be saved yet: the server has no encryption key. Ask whoever runs the server to set CONNECTOR_SECRET_KEY, or to make its data folder writable so it can create one.');
  }
  return createHash('sha256').update(config.CONNECTOR_SECRET_KEY).digest();
}

export function encryptSecrets(value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return 'v1:' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export function decryptSecrets<T>(stored: string | null): T | null {
  if (!stored) return null;
  const raw = Buffer.from(stored.replace(/^v1:/, ''), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as T;
}
