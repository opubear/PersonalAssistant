import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const prefix = 'qiyi-screen-';
const checked = new Set<string>();

export function reclaimScreenTemporaryDirectories(directory = tmpdir()) {
  const uid = process.getuid?.();
  if (uid === undefined || checked.has(directory)) return;
  checked.add(directory);
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of entries) {
    const owner = /^qiyi-screen-(\d+)-[a-zA-Z0-9]{6}$/.exec(entry);
    if (!owner) continue;
    const path = join(directory, entry);
    try {
      const info = lstatSync(path);
      if (!info.isDirectory() || info.uid !== uid || info.mode & 0o077) continue;
      process.kill(Number(owner[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        try {
          rmSync(path, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup. A busy or inaccessible directory can wait until next startup.
        }
      }
    }
  }
}

export function screenTemporaryDirectory(directory = tmpdir()) {
  reclaimScreenTemporaryDirectories(directory);
  return mkdtempSync(join(directory, prefix + process.pid + '-'));
}
