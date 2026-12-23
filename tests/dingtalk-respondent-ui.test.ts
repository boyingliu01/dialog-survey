import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const template = readFileSync(
  join(process.cwd(), 'src/views/admin/content/plan-detail.njk'),
  'utf8'
);

describe('plan detail DingTalk picker UI', () => {
  it('offers the three selection entry points and wires the API', () => {
    expect(template).toContain('从钉钉选择');
    expect(template).toContain('组织架构');
    expect(template).toContain('钉钉群');
    expect(template).toContain('姓名搜索');
    expect(template).toContain('/api/dingtalk/departments');
    expect(template).toContain('/api/dingtalk/users/search');
    expect(template).toContain('/api/dingtalk/groups');
    expect(template).toContain('/respondents/resolve');
    expect(template).toContain('/respondents/commit');
  });

  it('handles ambiguous, retry, truncation and manual group id fallback', () => {
    expect(template).toContain('用姓名搜索定位');
    expect(template).toContain('重试解析');
    expect(template).toContain('结果不完整');
    expect(template).toContain('输入群 ID');
    expect(template).toContain('CSV 导入');
    expect(template).toContain('添加成员');
  });
});
