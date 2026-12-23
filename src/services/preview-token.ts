import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';

export const PREVIEW_TOKEN_TTL_MS = 10 * 60 * 1000;
export const MAX_PREVIEW_TOKEN_LENGTH = 500_000;

export interface PreviewRow {
  userId: string;
  name: string;
}

export interface PreviewBlockingRow {
  rowIndex: number;
  status: string;
  message: string;
}

export interface PreviewPayload {
  v: 1;
  kid: 'v1';
  purpose: 'respondent-import';
  planId: string;
  iat: number;
  exp: number;
  jti: string;
  incomplete: boolean;
  previewHash: string;
  blocking: PreviewBlockingRow[];
  rows: PreviewRow[];
}

export type PreviewTokenErrorCode = 'not_configured' | 'invalid' | 'expired' | 'too_large'; // pragma: allowlist secret

export class PreviewTokenError extends Error {
  readonly code: PreviewTokenErrorCode;

  constructor(code: PreviewTokenErrorCode, message: string) {
    super(message);
    this.name = 'PreviewTokenError';
    this.code = code;
  }
}

/** The dedicated signing secret; never falls back to another secret. */
function previewSecret(): string {
  const secret = process.env['PREVIEW_TOKEN_SECRET'] ?? '';
  if (secret.length < 32) {
    throw new PreviewTokenError(
      'not_configured',
      '未配置 PREVIEW_TOKEN_SECRET（至少 32 字符），无法生成或校验预览令牌'
    );
  }
  return secret;
}

function keyOf(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

/** Hash the resolve input + results so the token is bound to one preview. */
export function previewHashOf(input: unknown, results: unknown): string {
  return createHash('sha256').update(JSON.stringify({ input, results }), 'utf8').digest('hex');
}

/** Encrypt and encode a preview payload (AES-256-GCM, base64url parts). */
export function signPreviewToken(
  params: {
    planId: string;
    incomplete: boolean;
    previewHash: string;
    blocking: PreviewBlockingRow[];
    rows: PreviewRow[];
  },
  now = Date.now()
): string {
  const payload: PreviewPayload = {
    v: 1,
    kid: 'v1',
    purpose: 'respondent-import',
    planId: params.planId,
    iat: now,
    exp: now + PREVIEW_TOKEN_TTL_MS,
    jti: randomUUID(),
    incomplete: params.incomplete,
    previewHash: params.previewHash,
    blocking: params.blocking,
    rows: params.rows,
  };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyOf(previewSecret()), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const token = [iv, tag, encrypted].map((b) => b.toString('base64url')).join('.');
  if (token.length > MAX_PREVIEW_TOKEN_LENGTH) {
    throw new PreviewTokenError('too_large', '预览结果过大，请缩小范围分批解析');
  }
  return token;
}

function assertString(value: unknown): string {
  if (typeof value !== 'string') throw new PreviewTokenError('invalid', '预览令牌格式无效');
  return value;
}

function assertNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new PreviewTokenError('invalid', '预览令牌格式无效');
  }
  return value;
}

function parseBlocking(value: unknown): PreviewBlockingRow[] {
  if (!Array.isArray(value)) throw new PreviewTokenError('invalid', '预览令牌格式无效');
  return value.map((item) => {
    const record = item as Record<string, unknown>;
    return {
      rowIndex: assertNumber(record['rowIndex']),
      status: assertString(record['status']),
      message: assertString(record['message']),
    };
  });
}

function parseRows(value: unknown): PreviewRow[] {
  if (!Array.isArray(value)) throw new PreviewTokenError('invalid', '预览令牌格式无效');
  return value.map((item) => {
    const record = item as Record<string, unknown>;
    return { userId: assertString(record['userId']), name: assertString(record['name']) };
  });
}

function assertKeys(record: Record<string, unknown>, expected: string[]): void {
  const keys = Object.keys(record).sort();
  const wanted = [...expected].sort();
  if (keys.length !== wanted.length || keys.some((k, i) => k !== wanted[i])) {
    throw new PreviewTokenError('invalid', '预览令牌格式无效');
  }
}

function assertHeader(record: Record<string, unknown>): void {
  if (record['v'] !== 1 || record['kid'] !== 'v1' || record['purpose'] !== 'respondent-import') {
    throw new PreviewTokenError('invalid', '预览令牌格式无效');
  }
  if (typeof record['incomplete'] !== 'boolean') {
    throw new PreviewTokenError('invalid', '预览令牌格式无效');
  }
}

function parsePayload(raw: unknown): PreviewPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PreviewTokenError('invalid', '预览令牌格式无效');
  }
  const record = raw as Record<string, unknown>;
  assertKeys(record, [
    'v',
    'kid',
    'purpose',
    'planId',
    'iat',
    'exp',
    'jti',
    'incomplete',
    'previewHash',
    'blocking',
    'rows',
  ]);
  assertHeader(record);
  return {
    v: 1,
    kid: 'v1',
    purpose: 'respondent-import',
    planId: assertString(record['planId']),
    iat: assertNumber(record['iat']),
    exp: assertNumber(record['exp']),
    jti: assertString(record['jti']),
    incomplete: record['incomplete'] as boolean,
    previewHash: assertString(record['previewHash']),
    blocking: parseBlocking(record['blocking']),
    rows: parseRows(record['rows']),
  };
}

function splitToken(encoded: string): string[] {
  if (
    typeof encoded !== 'string' ||
    encoded.length === 0 ||
    encoded.length > MAX_PREVIEW_TOKEN_LENGTH
  ) {
    throw new PreviewTokenError('invalid', '预览令牌格式无效');
  }
  const parts = encoded.split('.');
  if (parts.length !== 3) throw new PreviewTokenError('invalid', '预览令牌格式无效');
  return parts;
}

function decryptPayload(parts: string[]): string {
  const [ivPart, tagPart, dataPart] = parts;
  const decipher = createDecipheriv(
    'aes-256-gcm',
    keyOf(previewSecret()),
    Buffer.from(ivPart, 'base64url')
  );
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

function assertTimeClaims(payload: PreviewPayload, now: number): void {
  if (payload.exp <= now) throw new PreviewTokenError('expired', '预览已过期，请重新解析');
  if (payload.iat > now + 60_000) throw new PreviewTokenError('invalid', '预览令牌格式无效');
}

function decodeToken(token: string, now: number): PreviewPayload {
  const plain = decryptPayload(splitToken(token));
  const payload = parsePayload(JSON.parse(plain) as unknown);
  assertTimeClaims(payload, now);
  return payload;
}

/** Decrypt and validate a preview token; rejects tampering and expiry. */
export function verifyPreviewToken(token: string, now = Date.now()): PreviewPayload {
  try {
    return decodeToken(token, now);
  } catch (err) {
    if (err instanceof PreviewTokenError) throw err;
    throw new PreviewTokenError('invalid', '预览令牌格式无效');
  }
}
