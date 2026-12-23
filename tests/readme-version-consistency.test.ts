import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const version = readFileSync('VERSION', 'utf8').trim();
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
  version: string;
  engines: Record<string, string>;
};
const readmeEn = readFileSync('README.md', 'utf8');
const readmeZh = readFileSync('README.zh-CN.md', 'utf8');

const created: string[] = [];
afterAll(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('README version and Node consistency', () => {
  it('keeps VERSION, package.json and both README badges at the same version', () => {
    expect(version).toBe('1.21.0');
    expect(pkg.version).toBe(version);
    expect(readmeEn).toContain(`badge/version-${version}-blue`);
    expect(readmeZh).toContain(`badge/version-${version}-blue`);
  });

  it('matches the README Node requirements to package.json engines and removes >=20.19', () => {
    expect(pkg.engines['node']).toBe('>=22.22.2');
    expect(readmeEn).toContain('node-%3E%3D22.22.2-brightgreen');
    expect(readmeZh).toContain('node-%3E%3D22.22.2-brightgreen');
    expect(readmeEn).toContain('Node.js >= 22.22.2');
    expect(readmeZh).toContain('Node.js >= 22.22.2');
    expect(readmeEn).not.toContain('>=20.19');
    expect(readmeZh).not.toContain('>=20.19');
  });

  it('points release notes at CHANGELOG and no longer lists v1.10.x', () => {
    expect(readmeEn).toContain("What's New");
    expect(readmeEn).toContain('CHANGELOG.md');
    expect(readmeEn).not.toContain('v1.10.x');
    expect(readmeZh).toContain('近期更新');
    expect(readmeZh).toContain('CHANGELOG.md');
    expect(readmeZh).not.toContain('v1.10.x');
  });
});

describe('sync-version README badges', () => {
  it('updates both README badges and is idempotent on a second run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-version-readme-'));
    created.push(dir);
    writeFileSync(join(dir, 'VERSION'), '2.0.0\n');
    writeFileSync(
      join(dir, 'package.json'),
      `${JSON.stringify({ name: 'fixture', version: '1.0.0', private: true }, null, 2)}\n`
    );
    writeFileSync(
      join(dir, 'AGENTS.md'),
      '# Fixture\n\n> Updated: 2026-10-03 (v1.0.0). Sprint note.\n'
    );
    const en = '# EN\n\n[![Version](https://img.shields.io/badge/version-1.0.0-blue)]()\n';
    const zh = '# 中文\n\n[![Version](https://img.shields.io/badge/version-1.0.0-blue)]()\n';
    writeFileSync(join(dir, 'README.md'), en);
    writeFileSync(join(dir, 'README.zh-CN.md'), zh);
    const run = () =>
      execFileSync(process.execPath, ['scripts/sync-version.cjs'], {
        cwd: process.cwd(),
        env: { ...process.env, SYNC_VERSION_ROOT: dir },
      });

    run();
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('badge/version-2.0.0-blue');
    expect(readFileSync(join(dir, 'README.zh-CN.md'), 'utf8')).toContain(
      'badge/version-2.0.0-blue'
    );
    const afterFirst = {
      en: readFileSync(join(dir, 'README.md'), 'utf8'),
      zh: readFileSync(join(dir, 'README.zh-CN.md'), 'utf8'),
    };
    run();
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe(afterFirst.en);
    expect(readFileSync(join(dir, 'README.zh-CN.md'), 'utf8')).toBe(afterFirst.zh);
  });
});
