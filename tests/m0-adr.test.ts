import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

describe('M0 ADR and runbook records', () => {
  it('records both ADRs with the required decision sections', () => {
    for (const file of [
      'docs/adr/ADR-0003-v2-freeze-and-feature-isolation.md',
      'docs/adr/ADR-0004-untrusted-web-search-input.md',
    ]) {
      const text = read(file);
      expect(text).toMatch(/状态|Status/);
      expect(text).toMatch(/背景|Context/);
      expect(text).toMatch(/决策|Decision/);
      expect(text).toMatch(/后果|Consequences/);
      expect(text).toMatch(/被否决的备选方案|Alternatives/);
      expect(text).toMatch(/默认关闭/);
    }
    const adr3 = read('docs/adr/ADR-0003-v2-freeze-and-feature-isolation.md');
    expect(adr3).toContain('v1.21.0');
    expect(adr3).toContain('release/1.x');
    expect(adr3).toContain('加法式');
    expect(adr3).toContain('回滚');
    expect(adr3).toContain('兼容读取');
    expect(adr3).toContain('隔离 worktree 分支');
    const adr4 = read('docs/adr/ADR-0004-untrusted-web-search-input.md');
    expect(adr4).toContain('不可信');
    expect(adr4).toContain('action');
    expect(adr4).toContain('不得执行');
  });

  it('documents freeze, backup verification, rollback and compatibility in the runbook', () => {
    const text = read('docs/runbooks/v1-freeze-and-rollback.md');
    expect(text).toContain('scripts/backup.sh');
    expect(text).toContain('BACKUP_DIR');
    expect(text).toContain('RETENTION_DAYS');
    expect(text).toContain('pg_restore --list');
    expect(text).toContain('scripts/restore.sh');
    expect(text).toContain('v1.21.0');
    expect(text).toContain('release/1.x');
    expect(text).toContain('/health');
    expect(text).toContain('/health/ready');
    expect(text).toContain('loadTemplateContent');
    expect(text).toContain('FORCE_RESTORE');
    expect(text).toContain('RESTORE_FORCE_CONFIRM');
  });
});
