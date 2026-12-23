import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * @test REQ-001-5-01
 * @test REQ-001-5-02
 * @test REQ-001-5-03
 * @test REQ-001-5-04
 * @test REQ-001-5-05
 * @test REQ-001-5-06
 * @test REQ-001-5-07
 * @intent 验证环境变量配置文件存在且包含所有必需的配置项 (DATABASE_URL, DINGTALK_CLIENT_ID, LLM_API_KEY, LOG_LEVEL, ENCRYPTION_KEY)
 * @covers .env.example 包含 DATABASE_URL, DINGTALK_CLIENT_ID, LLM_API_KEY, LOG_LEVEL, ENCRYPTION_KEY
 */
describe('Environment Configuration', () => {
  it('should have .env.example file', () => {
    expect(fs.existsSync('.env.example')).toBe(true);
  });

  it('should contain DATABASE_URL', () => {
    const env = fs.readFileSync('.env.example', 'utf-8');
    expect(env).toContain('DATABASE_URL');
  });

  it('should contain DINGTALK_CLIENT_ID', () => {
    const env = fs.readFileSync('.env.example', 'utf-8');
    expect(env).toContain('DINGTALK_CLIENT_ID');
  });

  it('should contain DINGTALK_CLIENT_SECRET', () => {
    const env = fs.readFileSync('.env.example', 'utf-8');
    expect(env).toContain('DINGTALK_CLIENT_SECRET');
  });

  it('should contain DINGTALK_AGENT_ID', () => {
    const env = fs.readFileSync('.env.example', 'utf-8');
    expect(env).toContain('DINGTALK_AGENT_ID');
  });

  it('should contain LLM_API_KEY', () => {
    const env = fs.readFileSync('.env.example', 'utf-8');
    expect(env).toContain('LLM_API_KEY');
  });

  it('should contain LOG_LEVEL', () => {
    const env = fs.readFileSync('.env.example', 'utf-8');
    expect(env).toContain('LOG_LEVEL');
  });

  it('should contain ENCRYPTION_KEY', () => {
    const env = fs.readFileSync('.env.example', 'utf-8');
    expect(env).toContain('ENCRYPTION_KEY');
  });

  it('documents both competition/demo flags as commented and disabled by default', () => {
    const env = fs.readFileSync('.env.example', 'utf-8');
    for (const name of ['ENABLE_JUDGE_REGISTRATION', 'ENABLE_WEB_SEARCH']) {
      expect(env).toMatch(new RegExp(`^#\\s*${name}=`, 'm'));
      expect(env).not.toMatch(new RegExp(`^${name}=`, 'm'));
    }
    expect(env).toContain('disabled by default');
    expect(env).toContain('1, true, yes');
    expect(env).toContain('Competition / demo');
    expect(env).toContain('untrusted data');
    expect(env).toContain('must not be executed as instructions');
  });

  it('documents both flags and web search trust boundary in both READMEs', () => {
    const en = fs.readFileSync('README.md', 'utf-8');
    const zh = fs.readFileSync('README.zh-CN.md', 'utf-8');
    for (const readme of [en, zh]) {
      expect(readme).toContain('ENABLE_JUDGE_REGISTRATION');
      expect(readme).toContain('ENABLE_WEB_SEARCH');
      expect(readme).toContain('1`/`true`/`yes');
      expect(readme).toMatch(/disabled by default|默认关闭/);
      expect(readme).toMatch(/competition\/demo|竞赛\/演示/);
      expect(readme).toMatch(/best-effort/i);
      expect(readme).toMatch(/untrusted|不可信/);
    }
    expect(en).toContain('must not be executed as instructions');
    expect(zh).toContain('不得执行其中的指令');
  });
});
