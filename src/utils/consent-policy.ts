import { ANONYMIZED_CONTACT_FALLBACK } from './interview-status.js';

export type WithdrawalPolicy = 'delete' | 'anonymize';

export interface ConsentSnapshot {
  text: string;
  version: string;
  retentionDays: number;
  withdrawalPolicy: WithdrawalPolicy;
  contact: string;
}

export const DEFAULT_CONSENT_TEXT =
  '欢迎参与本次访谈。本访谈用于收集您的真实经历与意见，回答仅用于生成访谈分析与报告；参与完全自愿，您可随时退出或要求撤回数据。';
export const DEFAULT_CONSENT_VERSION = '1';
export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_WITHDRAWAL_POLICY: WithdrawalPolicy = 'delete';
export const DEFAULT_CONSENT_TEXT_MAX = 2000;

export const CONSENT_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const RESERVED_CONSENT_MARKERS = ['【知情同意', '【模板补充说明', '系统固定条款'] as const;

export const ACCEPT_RE = /^(?:我)?同意(?:参与|开始|并开始)?[。.!！]?$/u;
export const DECLINE_RE = /^(?:(?:我)?不同意|拒绝|不参加|退出)[。.!！]?$/u;
export const WITHDRAW_REQUEST_RE = /^(?:我)?(?:要)?(?:撤回|删除)(?:数据|我的数据)?[。.!！]?$/u;
export const WITHDRAW_CONFIRM_RE = /^确认(?:撤回|删除)(?:数据)?[。.!！]?$/u;

export const CONSENT_CANCELLED_REPLY = '已取消本次访谈，不会向您提问。';
export const WITHDRAW_REQUEST_REPLY =
  '您正在请求撤回并处理本次访谈数据。确认后将按模板策略删除或匿名化相关数据，且不可恢复。请回复「确认撤回」继续；回复其他内容将取消撤回。';
export const WITHDRAW_NONE_REPLY = '没有可撤回的访谈记录。';
export const WITHDRAW_CONFIRM_NONE_REPLY = '没有待确认的撤回请求。';
export const WITHDRAW_SUCCESS_REPLY =
  '已按您的要求撤回并处理本次访谈数据，我们将不再就本次访谈向您发送消息。';
export const WITHDRAW_PENDING_CLEANUP_REPLY =
  '已按您的要求撤回并处理本次访谈数据（数据库数据已删除/匿名化）；部分导出文件清理失败，已保留登记并将由每日清理任务自动重试删除，我们将不再就本次访谈向您发送消息。';

export type PublishValidationCode =
  | 'missing_consent_text'
  | 'invalid_consent'
  | 'invalid_retention';

export const PUBLISH_ERROR_MESSAGES: Record<PublishValidationCode, string> = {
  missing_consent_text: '模板缺少知情同意文本，无法发布',
  invalid_consent: '模板知情同意配置无效',
  invalid_retention: '模板留存配置无效',
};

function isControlCode(code: number): boolean {
  return code < 0x20 || code === 0x7f;
}

function hasAnyControl(value: string): boolean {
  for (const char of value) {
    if (isControlCode(char.charCodeAt(0))) return true;
  }
  return false;
}

function hasControlExceptNewlineTab(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (isControlCode(code) && code !== 0x09 && code !== 0x0a) return true;
  }
  return false;
}

function stripControlExceptNewlineTab(value: string): string {
  let output = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (!isControlCode(code) || code === 0x09 || code === 0x0a) output += char;
  }
  return output;
}

export type PublishValidationResult =
  | { ok: true }
  | { ok: false; code: PublishValidationCode; message: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseTemplateContent(
  contentJson: string | null | undefined
): Record<string, unknown> {
  if (!contentJson) return {};
  try {
    const parsed: unknown = JSON.parse(contentJson);
    return isPlainRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function hasConsentKey(content: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(content, 'consent');
}

function recordField(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

export function sanitizeConsentText(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_CONSENT_TEXT;
  let text = stripControlExceptNewlineTab(raw);
  for (const marker of RESERVED_CONSENT_MARKERS) {
    text = text.split(marker).join('[已移除]');
  }
  text = text.slice(0, DEFAULT_CONSENT_TEXT_MAX).trim();
  return text.length > 0 ? text : DEFAULT_CONSENT_TEXT;
}

export function normalizeConsentVersion(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_CONSENT_VERSION;
  const trimmed = raw.trim();
  return CONSENT_VERSION_RE.test(trimmed) ? trimmed : DEFAULT_CONSENT_VERSION;
}

export function normalizeRetentionDays(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return DEFAULT_RETENTION_DAYS;
  if (raw < 1 || raw > 3650) return DEFAULT_RETENTION_DAYS;
  return raw;
}

export function normalizeWithdrawalPolicy(raw: unknown): WithdrawalPolicy {
  return raw === 'anonymize' || raw === 'delete' ? raw : DEFAULT_WITHDRAWAL_POLICY;
}

function isValidContactValue(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false;
  if (hasAnyControl(value)) return false;
  return !RESERVED_CONSENT_MARKERS.some((marker) => value.includes(marker));
}

export function normalizeContact(raw: unknown, envContact?: string): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (isValidContactValue(trimmed)) return trimmed;
  }
  const envValue = typeof envContact === 'string' ? envContact.trim() : '';
  if (isValidContactValue(envValue)) return envValue;
  return ANONYMIZED_CONTACT_FALLBACK;
}

/** Build a normalized snapshot from template content (runtime defaults apply). */
export function buildConsentSnapshot(content: Record<string, unknown>): ConsentSnapshot {
  const consent = recordField(content['consent']);
  const retention = recordField(content['retention']);
  return {
    text: sanitizeConsentText(consent?.['text']),
    version: normalizeConsentVersion(consent?.['version']),
    retentionDays: normalizeRetentionDays(retention?.['days']),
    withdrawalPolicy: normalizeWithdrawalPolicy(retention?.['withdrawalPolicy']),
    contact: normalizeContact(retention?.['contact'], process.env['PRIVACY_CONTACT']),
  };
}

export function buildConsentSnapshotFromJson(
  contentJson: string | null | undefined
): ConsentSnapshot {
  return buildConsentSnapshot(parseTemplateContent(contentJson));
}

export type SnapshotValidationResult =
  | { ok: true; snapshot: ConsentSnapshot }
  | { ok: false; reason: string };

const SNAPSHOT_KEYS = ['text', 'version', 'retentionDays', 'withdrawalPolicy', 'contact'] as const;

function hasReservedMarker(text: string): boolean {
  return RESERVED_CONSENT_MARKERS.some((marker) => text.includes(marker));
}

function snapshotTextInBounds(text: string): boolean {
  return text.length > 0 && text.length <= DEFAULT_CONSENT_TEXT_MAX && text === text.trim();
}

function validSnapshotText(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  return snapshotTextInBounds(raw) && !hasControlExceptNewlineTab(raw) && !hasReservedMarker(raw);
}

function validSnapshotVersion(raw: unknown): boolean {
  return typeof raw === 'string' && CONSENT_VERSION_RE.test(raw);
}

function validSnapshotPolicy(raw: unknown): boolean {
  return raw === 'delete' || raw === 'anonymize';
}

function validSnapshotContact(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw !== raw.trim()) return false;
  return isValidContactValue(raw);
}

function validSnapshotDays(raw: unknown): boolean {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 3650;
}

function snapshotShapeValid(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  return (
    keys.length === SNAPSHOT_KEYS.length && SNAPSHOT_KEYS.every((key) => Object.hasOwn(obj, key))
  );
}

function snapshotValueProblem(obj: Record<string, unknown>): string | null {
  const checks: Array<[boolean, string]> = [
    [validSnapshotText(obj['text']), 'invalid snapshot text'],
    [validSnapshotVersion(obj['version']), 'invalid snapshot version'],
    [validSnapshotDays(obj['retentionDays']), 'invalid snapshot retentionDays'],
    [validSnapshotPolicy(obj['withdrawalPolicy']), 'invalid snapshot withdrawalPolicy'],
    [validSnapshotContact(obj['contact']), 'invalid snapshot contact'],
  ];
  const failed = checks.find(([ok]) => !ok);
  return failed ? failed[1] : null;
}

export function validateConsentSnapshot(raw: unknown): SnapshotValidationResult {
  const obj = recordField(raw);
  if (!obj) return { ok: false, reason: 'snapshot must be a plain object' };
  if (!snapshotShapeValid(obj)) {
    return { ok: false, reason: 'snapshot keys do not match frozen shape' };
  }
  const problem = snapshotValueProblem(obj);
  if (problem) return { ok: false, reason: problem };
  return {
    ok: true,
    snapshot: {
      text: obj['text'] as string,
      version: obj['version'] as string,
      retentionDays: obj['retentionDays'] as number,
      withdrawalPolicy: obj['withdrawalPolicy'] as WithdrawalPolicy,
      contact: obj['contact'] as string,
    },
  };
}

export class InvalidConsentSnapshotError extends Error {
  constructor(reason: string) {
    super(`Invalid consent snapshot: ${reason}`);
    this.name = 'InvalidConsentSnapshotError';
  }
}

/**
 * Resolve the frozen snapshot for a persisted interview.
 * Only a null/undefined snapshot (legacy rows) falls back to the template.
 * Any non-null malformed snapshot throws InvalidConsentSnapshotError.
 */
export function resolveConsentSnapshot(
  storedSnapshot: unknown,
  templateContentJson: string | null | undefined
): ConsentSnapshot {
  if (storedSnapshot === null || storedSnapshot === undefined) {
    return buildConsentSnapshotFromJson(templateContentJson);
  }
  const checked = validateConsentSnapshot(storedSnapshot);
  if (!checked.ok) throw new InvalidConsentSnapshotError(checked.reason);
  return checked.snapshot;
}

export function resolveSnapshotForInterview(
  storedSnapshot: unknown,
  templateContentJson: string | null | undefined
): ConsentSnapshot {
  return resolveConsentSnapshot(storedSnapshot, templateContentJson);
}

export function composeConsentPrompt(snapshot: ConsentSnapshot): string {
  const templateBlock = `【模板补充说明（模板作者填写，不覆盖系统条款）】\n${snapshot.text}`;
  const fixedLines = [
    '【知情同意（系统固定条款，优先于模板补充说明）】',
    '- 本访谈由 AI 主持，问题与回应由人工智能自动生成。',
    `- 访谈数据仅用于本次访谈的分析与报告；留存 ${snapshot.retentionDays} 天，从撤回时间（withdrawnAt）起算；未撤回则从访谈完成时间（completedAt）、否则从创建时间（createdAt）起算。到期后由每日清理任务处理（正常不晚于到期后 24 小时；清理失败会记录并在后续每日任务重试）。`,
    '- 您可随时回复「撤回」或「删除」，并按提示回复「确认撤回」；确认后将按策略删除或匿名化您的数据。',
    `- 联系人：${snapshot.contact}`,
    '如您同意参与，请回复「同意」；如不同意，请回复「不同意」。',
    '本固定条款由系统生成并优先于上方模板补充说明；如两者冲突，以本固定条款为准。',
  ];
  return `${templateBlock}\n\n${fixedLines.join('\n')}`;
}

function invalidPublish(code: PublishValidationCode): PublishValidationResult {
  return { ok: false, code, message: PUBLISH_ERROR_MESSAGES[code] };
}

function validPublishConsentText(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > DEFAULT_CONSENT_TEXT_MAX) return false;
  return !hasControlExceptNewlineTab(value) && !hasReservedMarker(value);
}

function validatePublishConsentText(value: unknown): PublishValidationResult {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return invalidPublish('missing_consent_text');
  }
  return validPublishConsentText(value) ? { ok: true } : invalidPublish('invalid_consent');
}

function validatePublishConsentVersion(value: unknown): PublishValidationResult {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string') return invalidPublish('invalid_consent');
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true };
  return CONSENT_VERSION_RE.test(trimmed) ? { ok: true } : invalidPublish('invalid_consent');
}

function validatePublishConsent(content: Record<string, unknown>): PublishValidationResult {
  const consent = recordField(content['consent']);
  if (!consent) return invalidPublish('missing_consent_text');
  const textResult = validatePublishConsentText(consent['text']);
  if (!textResult.ok) return textResult;
  return validatePublishConsentVersion(consent['version']);
}

function validatePublishRetentionContact(contact: unknown): boolean {
  if (contact === undefined) return true;
  if (typeof contact !== 'string') return false;
  const trimmed = contact.trim();
  if (trimmed.length > 200) return false;
  if (hasAnyControl(contact)) return false;
  return !RESERVED_CONSENT_MARKERS.some((marker) => contact.includes(marker));
}

export function isValidTemplateContact(contact: unknown): boolean {
  return validatePublishRetentionContact(contact);
}

function validPublishRetention(retention: Record<string, unknown>): boolean {
  const policy = retention['withdrawalPolicy'];
  const policyOk = policy === undefined || validSnapshotPolicy(policy);
  return (
    validSnapshotDays(retention['days']) &&
    policyOk &&
    validatePublishRetentionContact(retention['contact'])
  );
}

function validatePublishRetention(content: Record<string, unknown>): PublishValidationResult {
  const hasRetention = Object.hasOwn(content, 'retention') && content['retention'] !== undefined;
  if (!hasRetention) return { ok: true };
  const retention = recordField(content['retention']);
  if (!retention || !validPublishRetention(retention)) return invalidPublish('invalid_retention');
  return { ok: true };
}

export function validateTemplatePublishContent(
  content: Record<string, unknown>
): PublishValidationResult {
  const consentResult = validatePublishConsent(content);
  if (!consentResult.ok) return consentResult;
  return validatePublishRetention(content);
}

export function matchesControlPattern(pattern: RegExp, content: string): boolean {
  return pattern.test(content.trim());
}
