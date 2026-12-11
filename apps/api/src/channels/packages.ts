/**
 * Chat channel packages: chat apps added to one installation's image, from
 * outside Nodstep's own code. A package is server code and runs with the
 * server's full rights, so it is only ever loaded from the channels
 * directory, chosen when the image is built, once, at start-up. Nothing in
 * the web UI, the API, the database or the data folder can add one.
 *
 * Each package is a folder named by the channel's id, holding a
 * `channel.json` and one self-contained ES module:
 *
 *   /app/channels/example-chat/channel.json   {"id": "example-chat", "version": "1.0.0", "nodstep": "0.8.0", "entry": "channel.js"}
 *   /app/channels/example-chat/channel.js     export default { id, name, version, create }
 *
 * A package that is not right is skipped and said why, never crashes
 * Nodstep: the rest starts as usual, and people are told by email instead.
 */
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { ChannelModule } from '@nodstep/channel-sdk';
import { CURRENT_VERSION } from '../version';
import { channelById, installChannel } from './registry';

/**
 * The oldest Nodstep version whose channels still work with this one. Raised
 * to the new version by any release that changes the channel interface in a
 * way that breaks channels built for an older one; the changelog says so.
 */
export const OLDEST_CHANNEL_VERSION = '0.8.0';

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

const Manifest = z
  .object({
    id: z.string().regex(ID),
    version: z.string().min(1).max(40),
    /** The Nodstep version the channel was built for: the version of the @nodstep/channel-sdk it was built with. */
    nodstep: z.string().regex(VERSION, 'nodstep must be a version such as 0.8.0'),
    /** The module's file name, in the same folder. */
    entry: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.m?js$/, 'entry must be a file name in the same folder, ending in .js or .mjs'),
  })
  .strict();

export interface PackageProblem {
  /** The folder in the channels directory, or "" for the directory itself. */
  folder: string;
  reason: string;
}

export interface LoadedPackage {
  id: string;
  version: string;
  nodstep: string;
  sha256: string;
}

const loaded: LoadedPackage[] = [];
const problems: PackageProblem[] = [];

/** What start-up loaded, and what it skipped and why. For system admins. */
export const channelPackages = (): { loaded: LoadedPackage[]; problems: PackageProblem[] } => ({ loaded: [...loaded], problems: [...problems] });

const parts = (version: string): number[] => VERSION.exec(version)!.slice(1).map(Number);
function compare(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

/**
 * Why the user Nodstep runs as could change this, or null when it cannot:
 * root owns it and nobody else may write to it. A channel only it could have
 * put there is no protection if Nodstep itself could replace it.
 */
function changeable(path: string, stat: Stats): string | null {
  const me = process.getuid?.();
  if (me === 0) return 'Nodstep runs as root, which can change anything';
  if (me !== undefined && stat.uid === me) return path + ' belongs to the user Nodstep runs as';
  if (stat.mode & 0o002) return path + ' may be changed by anyone';
  try {
    accessSync(path, constants.W_OK);
    return path + ' may be changed by the user Nodstep runs as';
  } catch {
    return null;
  }
}

/** A package's folder holds this much at most: it is meant to be one file and its manifest. */
const MOST_ENTRIES = 200;

/**
 * Everything in a package's folder, the folder itself first, or why it is
 * not right: only files and folders, no links, which could point at code
 * anywhere. Its code may import other files of its own, so each of them is
 * checked, not only the entry.
 */
function contents(folder: string): { paths: string[] } | { problem: string } {
  const paths = [folder];
  for (let i = 0; i < paths.length; i++) {
    const stat = lstatSync(paths[i]!);
    if (stat.isSymbolicLink()) return { problem: paths[i] + ' is a link. A package holds only files and folders.' };
    if (!stat.isDirectory() && !stat.isFile()) return { problem: paths[i] + ' is neither a file nor a folder.' };
    if (stat.isDirectory()) paths.push(...readdirSync(paths[i]!).map((name) => join(paths[i]!, name)));
    if (paths.length > MOST_ENTRIES) return { problem: 'It holds more than ' + MOST_ENTRIES + ' files and folders. Bundle its code into one file.' };
  }
  return { paths };
}

/**
 * Load every package in `dir`. With `trustedFolderOnly` (always, outside
 * tests), nothing loads unless the user Nodstep runs as could not have
 * changed the directory, the package's folder or anything in it.
 */
export async function loadChannelPackages(dir: string, options: { trustedFolderOnly: boolean } = { trustedFolderOnly: true }): Promise<{ loaded: LoadedPackage[]; problems: PackageProblem[] }> {
  const found: LoadedPackage[] = [];
  const skipped: PackageProblem[] = [];
  const result = () => {
    loaded.push(...found);
    problems.push(...skipped);
    return { loaded: found, problems: skipped };
  };

  let top: Stats;
  try {
    top = statSync(dir);
  } catch {
    return result(); // No channels directory: no packages.
  }
  if (!top.isDirectory()) {
    skipped.push({ folder: '', reason: dir + ' is not a directory.' });
    return result();
  }
  const open = options.trustedFolderOnly ? changeable(dir, top) : null;
  if (open) {
    skipped.push({ folder: '', reason: 'Nothing in ' + dir + ' was loaded: ' + open + '. It must belong to root and be writable by nobody else.' });
    return result();
  }

  for (const folder of readdirSync(dir).sort()) {
    if (folder.startsWith('.')) continue;
    const skip = (reason: string) => skipped.push({ folder, reason });
    try {
      const path = join(dir, folder);
      const stat = lstatSync(path);
      if (!stat.isDirectory()) {
        skip('Not a folder. Each channel package is a folder named by its id.');
        continue;
      }
      if (!ID.test(folder)) {
        skip('A package folder is named by the channel id: lower-case letters, digits and hyphens, starting with a letter.');
        continue;
      }
      const manifestPath = join(path, 'channel.json');
      const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
      if (!manifestStat?.isFile()) {
        skip('It has no channel.json.');
        continue;
      }
      if (manifestStat.size > 64 * 1024) {
        skip('Its channel.json is too large.');
        continue;
      }
      const parsed = Manifest.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
      if (!parsed.success) {
        skip('Its channel.json is not right: ' + parsed.error.issues.map((i) => (i.path.join('.') || 'it') + ': ' + i.message).join('; ') + '.');
        continue;
      }
      const manifest = parsed.data;
      if (manifest.id !== folder) {
        skip('Its channel.json says its id is "' + manifest.id + '", but the folder is named "' + folder + '".');
        continue;
      }
      // Checked before any of its code runs.
      if (compare(manifest.nodstep, CURRENT_VERSION) > 0) {
        skip('It was built for Nodstep ' + manifest.nodstep + ', newer than this one (' + CURRENT_VERSION + '). Upgrade Nodstep, or use a version of the package built for this one.');
        continue;
      }
      if (compare(manifest.nodstep, OLDEST_CHANNEL_VERSION) < 0) {
        skip('It was built for Nodstep ' + manifest.nodstep + '. The chat channel interface has changed since, so it needs a version built for Nodstep ' + OLDEST_CHANNEL_VERSION + ' or later.');
        continue;
      }
      if (channelById(manifest.id)) {
        skip('A chat channel named "' + manifest.id + '" is already installed.');
        continue;
      }
      const entry = join(path, manifest.entry);
      const entryStat = lstatSync(entry, { throwIfNoEntry: false });
      if (!entryStat?.isFile()) {
        skip('Its entry ' + manifest.entry + ' is not a file in the folder.');
        continue;
      }
      const all = contents(path);
      if ('problem' in all) {
        skip('Not loaded: ' + all.problem);
        continue;
      }
      if (options.trustedFolderOnly) {
        const reason = all.paths.map((f) => changeable(f, lstatSync(f))).find(Boolean);
        if (reason) {
          skip('Not loaded: ' + reason + '. It must belong to root and be writable by nobody else.');
          continue;
        }
      }

      const sha256 = createHash('sha256').update(readFileSync(entry)).digest('hex');
      let module: ChannelModule | undefined;
      try {
        module = ((await import(pathToFileURL(entry).href)) as { default?: ChannelModule }).default;
      } catch (err) {
        skip('Its code failed to load: ' + (err instanceof Error ? err.message : String(err)));
        continue;
      }
      if (!module || typeof module !== 'object' || typeof module.create !== 'function') {
        skip('Its entry does not export a chat channel as its default export.');
        continue;
      }
      if (module.id !== manifest.id || module.version !== manifest.version) {
        skip('Its code says it is "' + String(module.id) + '" version ' + String(module.version) + ', but its channel.json says "' + manifest.id + '" version ' + manifest.version + '.');
        continue;
      }
      try {
        installChannel(module, undefined, { nodstep: manifest.nodstep, sha256 });
      } catch (err) {
        skip('It could not start: ' + (err instanceof Error ? err.message : String(err)));
        continue;
      }
      found.push({ id: manifest.id, version: manifest.version, nodstep: manifest.nodstep, sha256 });
    } catch (err) {
      skip('It could not be read: ' + (err instanceof Error ? err.message : String(err)));
    }
  }
  return result();
}

/** Load the packages in the channels directory at start-up, and say in the log what was loaded and what was not. */
export async function loadChannels(dir: string): Promise<void> {
  const { loaded: found, problems: skipped } = await loadChannelPackages(dir);
  for (const p of found) console.log('Chat channel package ' + p.id + ' ' + p.version + ' (built for Nodstep ' + p.nodstep + '), SHA-256 ' + p.sha256 + '.');
  for (const p of skipped) console.warn('Chat channel package ' + (p.folder ? p.folder + ' ' : '') + 'skipped: ' + p.reason);
}
