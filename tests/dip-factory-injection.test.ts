import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DingTalkClient } from '../src/integrations/dingtalk/client.js';
import { DingTalkStreamClient } from '../src/integrations/dingtalk/stream-client.js';
import { AlibabaLLM } from '../src/integrations/llm/alibaba.js';
import { OpenAICompatibleLLM } from '../src/integrations/llm/openai-compatible.js';
import { StreamMessageService } from '../src/services/stream-message.service.js';
import type { StreamMessageDedupCache } from '../src/utils/stream-message-dedup.js';

const ENV_KEYS = [
  'DINGTALK_APP_KEY',
  'DINGTALK_CLIENT_ID',
  'DINGTALK_APP_SECRET',
  'DINGTALK_CLIENT_SECRET',
  'DINGTALK_ROBOT_CODE',
  'DASHSCOPE_API_KEY',
  'DASHSCOPE_MODEL',
  'LLM_API_KEY',
  'VOLCENGINE_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'LLM_BASE_URL',
  'VOLCENGINE_BASE_URL',
  'LLM_MODEL',
  'VOLCENGINE_MODEL',
] as const;

const savedEnv = { ...process.env };

describe('collaborator factory injection (solid.dip)', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('DingTalkClient.fromEnv uses the injected factory with resolved credentials', () => {
    process.env['DINGTALK_APP_KEY'] = 'app-key';
    process.env['DINGTALK_APP_SECRET'] = 'app-secret'; // pragma: allowlist secret
    const sentinel = { marker: 'injected' } as unknown as DingTalkClient;
    const factory = vi.fn(() => sentinel);
    const client = DingTalkClient.fromEnv(factory);
    expect(client).toBe(sentinel);
    expect(factory).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledWith({
      appKey: 'app-key',
      appSecret: 'app-secret', // pragma: allowlist secret
    });
  });

  it('DingTalkStreamClient.fromEnv uses the injected factory with resolved config', () => {
    process.env['DINGTALK_CLIENT_ID'] = 'cid';
    process.env['DINGTALK_CLIENT_SECRET'] = 'csecret'; // pragma: allowlist secret
    process.env['DINGTALK_ROBOT_CODE'] = 'robot';
    const sentinel = { marker: 'injected' } as unknown as DingTalkStreamClient;
    const factory = vi.fn(() => sentinel);
    const client = DingTalkStreamClient.fromEnv(factory);
    expect(client).toBe(sentinel);
    expect(factory).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledWith({
      clientId: 'cid',
      clientSecret: 'csecret', // pragma: allowlist secret
      robotCode: 'robot',
    });
  });

  it('AlibabaLLM.fromEnv uses the injected factory with resolved options', () => {
    process.env['DASHSCOPE_API_KEY'] = 'dash-key'; // pragma: allowlist secret
    process.env['DASHSCOPE_MODEL'] = 'qwen-max';
    const sentinel = { marker: 'injected' } as unknown as AlibabaLLM;
    const factory = vi.fn(() => sentinel);
    const client = AlibabaLLM.fromEnv(factory);
    expect(client).toBe(sentinel);
    expect(factory).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledWith({
      apiKey: 'dash-key', // pragma: allowlist secret
      model: 'qwen-max',
    });
  });

  it('OpenAICompatibleLLM.fromEnv uses the injected factory with resolved options', () => {
    process.env['LLM_API_KEY'] = 'llm-key'; // pragma: allowlist secret
    const sentinel = { marker: 'injected' } as unknown as OpenAICompatibleLLM;
    const factory = vi.fn(() => sentinel);
    const client = OpenAICompatibleLLM.fromEnv(factory);
    expect(client).toBe(sentinel);
    expect(factory).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledWith({
      apiKey: 'llm-key', // pragma: allowlist secret
      baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v1/chat/completions',
      model: 'deepseek-v3.2',
      fallbackModels: [],
    });
  });

  it('StreamMessageService uses the injected dedup cache', async () => {
    const repo = {} as never;
    const remember = vi.fn(() => true);
    const cache = { remember } as unknown as StreamMessageDedupCache;
    const service = new StreamMessageService(repo, undefined, cache);
    const message = {
      data: JSON.stringify({ senderStaffId: 'u-1', text: { content: 'hi' }, msgtype: 'text' }),
      headers: { messageId: 'm-1' },
    };
    const result = await service.processStreamMessage(message);
    expect(result).toEqual({ success: false, error: 'Duplicate message' });
    expect(remember).toHaveBeenCalledWith('m-1');
  });
});
