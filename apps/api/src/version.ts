// The version is read from package.json when the program is built, so the built server carries it.
import pkg from '../package.json' with { type: 'json' };

/** The version of Nodstep this server runs, for example "0.1.0". */
export const CURRENT_VERSION: string = pkg.version;
