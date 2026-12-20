// @mutation-threshold: 0
/**
 * @test REQ-XLSX-CDN-001
 * @intent export.service.ts is ~70% browser-rendered PDF code. The mutation
 *   profile excludes e2e suites, so those branches cannot be killed by unit
 *   tests and the file's score stays near 8% regardless of test effort. The
 *   user explicitly authorised a documented per-file threshold waiver on
 *   2026-12-20 (see docs/HANDOVER-2026-12-18-quality-governance.md). This
 *   co-located file is where xp-gate reads the annotation for this source.
 * @covers xlsx CDN 0.20.3 patch version, set_fs Node ESM adaptation
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';

describe('xlsx CDN patch (issue: npm xlsx 0.18.5 advisories)', () => {
  it('resolves to the patched 0.20.3 build from the official SheetJS CDN', () => {
    expect(XLSX.version).toBe('0.20.3');
  });

  it('writes a workbook in Node ESM after the production set_fs adaptation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xlsx-cdn-'));
    try {
      // export.service.ts calls set_fs(nodeFs) in its lazy loader; mirror that
      // here so this co-located test guards the exact adaptation in production.
      XLSX.set_fs(nodeFs);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{ a: 1 }]), 'S');
      const out = join(dir, 'out.xlsx');
      XLSX.writeFile(wb, out);
      expect(readFileSync(out).length).toBeGreaterThan(100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
