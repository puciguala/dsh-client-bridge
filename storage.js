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

export function createStateSaver(filePath, state, now = () => performance.now()) {
  let lastWrite = -Infinity;
  return (force = false) => {
    if (!force && now() - lastWrite < 5000) return;
    // ponytail: background records are best-effort; user settings force a durable write.
    saveJsonAtomic(filePath, state);
    lastWrite = now();
  };
}
