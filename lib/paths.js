import os from 'node:os';
import path from 'node:path';

/** Resolve DSH home: explicit config > DSH_HOME > ~/.dsh. */
export function resolveHome(options = {}) {
  const explicit = options.dshHome;
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit);
  const env = process.env.DSH_HOME;
  if (typeof env === 'string' && env.trim() !== '') return path.resolve(env.trim());
  return path.join(os.homedir(), '.dsh');
}

/** Resolve the archive roots once per plugin load. */
export function resolvePaths(options = {}) {
  const home = resolveHome(options);
  const pick = (key, fallback) => {
    const value = options[key];
    return typeof value === 'string' && value.trim() !== ''
      ? path.resolve(value)
      : path.resolve(home, ...fallback);
  };
  return {
    home,
    weaveDir: pick('weaveDir', ['storages', 'dsh-compaction-weave']),
    spineDir: pick('spineDir', ['compaction-spine', 'shadow']),
    logpruneDir: pick('logpruneDir', ['记忆', '日志存档']),
    sessionsDir: pick('sessionsDir', ['sessions']),
  };
}
