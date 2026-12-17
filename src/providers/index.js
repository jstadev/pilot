import { Agent as Claude } from './claude.js';
import { Agent as Codex } from './codex.js';
import { Agent as Compat } from './compat.js';
import { isCompat } from './catalog.js';
import { checkProvider } from './auth.js';
import { agentBinaries, downloads, useStateDir } from '../agent-binary.js';

export { loginMethods, loginStatus, login, logout } from './auth.js';

export { downloads };
export { complete } from './complete.js';

// The first-run window calls this when the user picks a provider: it downloads that provider's binary once. A compat
// provider runs over HTTP: it has no binary (null).
export const ensureAgent = async (provider) => {
  checkProvider(provider);
  return isCompat(provider) ? null : agentBinaries().ensure(provider);
};

export function createAgent({ provider = 'claude', ...options } = {}) {
  checkProvider(provider);
  // A sign-in uses the binaries of this instance's state folder.
  if (options.stateDir) useStateDir(options.stateDir);
  if (isCompat(provider)) return new Compat({ ...options, provider });
  return provider === 'codex' ? new Codex(options) : new Claude(options);
}
