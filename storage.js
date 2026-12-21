import fs from 'node:fs';
import path from 'node:path';

export function defaultStoragePath() {
  const root = process.env.DSH_PROFILE_DIR || process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || process.cwd(), '.config');
  return path.join(root, 'dsh-client-bridge', 'state.json');
}

export function loadJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') console.warn('[dsh-client-bridge] state read failed', error?.message || error);
    return fallback;
  }
}

export function saveJsonAtomic(filePath, value) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

export function createPersistentState(filePath, initialState) {
  let value = loadJson(filePath, initialState);
  return {
    get: () => value,
    update(mutator) {
      const next = mutator(value);
      value = next === undefined ? value : next;
      saveJsonAtomic(filePath, value);
      return value;
    },
    replace(next) {
      value = next;
      saveJsonAtomic(filePath, value);
      return value;
    },
  };
}
