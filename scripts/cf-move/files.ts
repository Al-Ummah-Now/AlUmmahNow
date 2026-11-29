import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function readJson<T>(path: string): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    throw new Error('Missing or invalid JSON file ' + path);
  }
}

export function writeText(path: string, content: string) {
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  const temp = path + '.' + process.pid + '.tmp';
  writeFileSync(temp, content, {mode: 0o600, flag: 'wx'});
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

export function writeJson(path: string, value: unknown) {
  writeText(path, JSON.stringify(value, null, 2) + '\n');
}
