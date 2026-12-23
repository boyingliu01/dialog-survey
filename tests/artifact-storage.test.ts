import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ArtifactStorageError,
  ArtifactWriteError,
  ReportsDirectory,
  validateArtifactFileName,
} from '../src/utils/artifact-storage.js';

const dirs: string[] = [];

function tempReportsDir(mode = 0o700): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1b-storage-'));
  dirs.push(dir);
  fs.chmodSync(dir, mode);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('M1b artifact storage security', () => {
  it('rejects traversal/unsafe names and group-writable directories', () => {
    expect(validateArtifactFileName('id.md')).toBe('id.md');
    for (const bad of ['', '../x.md', 'a/b.md', 'a\\b.md', '.hidden', 'a..b.md', 'a:b']) {
      expect(() => validateArtifactFileName(bad)).toThrow(ArtifactStorageError);
    }
    expect(() => new ReportsDirectory(tempReportsDir(0o770))).toThrow(ArtifactStorageError);
  });

  it('writes final files exclusively and never overwrites/removes pre-existing files', () => {
    const dir = tempReportsDir();
    const store = new ReportsDirectory(dir);
    const pathA = store.writeFinalExclusive('a.md', 'first');
    expect(fs.readFileSync(pathA, 'utf8')).toBe('first');
    expect(fs.statSync(pathA).mode & 0o777).toBe(0o600);
    expect(() => store.writeFinalExclusive('a.md', 'second')).toThrow(ArtifactWriteError);
    expect(fs.readFileSync(pathA, 'utf8')).toBe('first');
    try {
      store.writeFinalExclusive('a.md', 'second');
    } catch (err) {
      expect(err).toBeInstanceOf(ArtifactWriteError);
      expect((err as ArtifactWriteError).retainRow).toBe(false);
    }
    store.close();
  });

  it('never follows symlinks when cleaning owned files or temp entries', () => {
    const dir = tempReportsDir();
    const outside = tempReportsDir();
    fs.writeFileSync(path.join(outside, 'target.txt'), 'keep');
    const store = new ReportsDirectory(dir);
    store.writeFinalExclusive('f.md', 'owned');
    fs.symlinkSync(path.join(outside, 'target.txt'), path.join(dir, 'f.md.tmp'));
    store.removeArtifactAndTemp('f.md');
    expect(fs.existsSync(path.join(dir, 'f.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'f.md.tmp'))).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'target.txt'), 'utf8')).toBe('keep');
    const linkDir = tempReportsDir();
    const targetLink = path.join(linkDir, 'secret');
    fs.symlinkSync(path.join(outside, 'target.txt'), targetLink);
    expect(() => new ReportsDirectory(linkDir)).not.toThrow();
    expect(validateArtifactFileName('f.md')).toBe('f.md');
    store.close();
  });
});
