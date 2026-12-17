import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type DependabotConfig = {
  version?: number;
  updates?: Array<{
    'package-ecosystem'?: string;
    directory?: string;
    schedule?: { interval?: string };
    'open-pull-requests-limit'?: number;
    ignore?: Array<{ 'dependency-name'?: string }>;
  }>;
};

/** @test GOAL-DEPENDENCY-UPDATES @intent Keep npm/Actions dependencies receiving reviewed weekly updates without auto-moving pinned gate tools. */
describe('Dependabot configuration', () => {
  it('checks npm dependencies weekly with a bounded PR queue', () => {
    const config = parse(readFileSync('.github/dependabot.yml', 'utf8')) as DependabotConfig;
    const npm = config.updates?.find((entry) => entry['package-ecosystem'] === 'npm');
    expect(config.version).toBe(2);
    expect(npm?.directory).toBe('/');
    expect(npm?.schedule?.interval).toBe('weekly');
    expect(npm?.['open-pull-requests-limit']).toBe(5);
  });

  it('checks GitHub Actions versions weekly', () => {
    const config = parse(readFileSync('.github/dependabot.yml', 'utf8')) as DependabotConfig;
    const actions = config.updates?.find(
      (entry) => entry['package-ecosystem'] === 'github-actions'
    );
    expect(actions?.directory).toBe('/');
    expect(actions?.schedule?.interval).toBe('weekly');
  });

  it('limits update automation to the declared npm and Actions ecosystems', () => {
    const config = parse(readFileSync('.github/dependabot.yml', 'utf8')) as DependabotConfig;
    expect(config.updates?.map((entry) => entry['package-ecosystem']).sort()).toEqual([
      'github-actions',
      'npm',
    ]);
  });
});
