import { z } from 'zod';
import {
  type DirectoryCallOptions,
  type DirectoryCandidate,
  type DirectoryErrorCode,
  type DirectoryProvider,
  classifyDirectoryError,
} from '../integrations/directory.js';
import { normalizePhone } from './member-verification.service.js';
import {
  type PreviewBlockingRow,
  type PreviewPayload,
  PreviewTokenError,
  previewHashOf,
  signPreviewToken,
  verifyPreviewToken,
} from './preview-token.js';

const RESOLVE_DEADLINE_MS = 30_000;
const MAX_PROVIDER_CALLS = 200;
const MAX_RESULTS = 2000;

export class RespondentInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RespondentInputError';
  }
}

export class RespondentPreviewIncompleteError extends Error {
  readonly blocking: PreviewBlockingRow[];

  constructor(blocking: PreviewBlockingRow[]) {
    super('预览不完整（截断/超时/超限/存在未解决行），请缩小范围重新解析');
    this.name = 'RespondentPreviewIncompleteError';
    this.blocking = blocking;
  }
}

export class RespondentPreviewInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RespondentPreviewInvalidError';
  }
}

export type ResolveSource = 'userId' | 'phone' | 'name' | 'department' | 'group';

export type ResolveStatus =
  | 'ok'
  | 'ambiguous'
  | 'not_found'
  | 'not_configured'
  | 'permission_denied'
  | 'too_many_results'
  | 'upstream_error'
  | 'truncated';

export interface ResolveRow {
  rowIndex: number;
  source: ResolveSource;
  input: string;
  status: ResolveStatus;
  userId?: string;
  inputName?: string;
  dingtalkName?: string;
  message: string;
  candidates?: DirectoryCandidate[];
}

export interface ResolveResponse {
  total: number;
  ok: number;
  ambiguous: number;
  failed: number;
  deduped: number;
  truncated: boolean;
  timedOut: boolean;
  limited: boolean;
  previewToken?: string;
  results: ResolveRow[];
}

export interface ResolveInput {
  names?: string[] | undefined;
  userIds?: string[] | undefined;
  phones?: string[] | undefined;
  departmentIds?: number[] | undefined;
  groupIds?: string[] | undefined;
}

const nonEmptyString = (max: number) => z.string().trim().min(1).max(max);
const phoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[\d\s+\-()]+$/)
  .refine((value) => /^\d{11}$/.test(normalizePhone(value)), '手机号格式不正确');

const resolveInputSchema = z
  .object({
    names: z.array(nonEmptyString(100)).max(2000).optional(),
    userIds: z.array(nonEmptyString(128)).max(2000).optional(),
    phones: z.array(phoneSchema).max(2000).optional(),
    departmentIds: z.array(z.number().int().positive()).max(2000).optional(),
    groupIds: z.array(nonEmptyString(128)).max(2000).optional(),
  })
  .strict()
  .refine((input) => inputTotal(input) > 0, '至少提供一个解析条件')
  .refine((input) => inputTotal(input) <= MAX_RESULTS, '单次解析条件总数不能超过 2000');

function inputTotal(input: ResolveInput): number {
  return [input.names, input.userIds, input.phones, input.departmentIds, input.groupIds]
    .map((items) => items?.length ?? 0)
    .reduce((sum, count) => sum + count, 0);
}

/** Parse and validate a resolve request body. */
export function parseResolveInput(raw: unknown): ResolveInput {
  const parsed = resolveInputSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new RespondentInputError(issue?.message ?? '请求参数错误');
  }
  return parsed.data;
}

/** One row before its final 1-based rowIndex is assigned. */
type DraftRow = Omit<ResolveRow, 'rowIndex'>;

interface ResolveState {
  rows: DraftRow[];
  seen: Set<string>;
  deduped: number;
  truncated: boolean;
  timedOut: boolean;
  limited: boolean;
  calls: number;
}

const STATUS_BY_CODE: Record<DirectoryErrorCode, ResolveStatus> = {
  not_configured: 'not_configured',
  permission_denied: 'permission_denied',
  not_found: 'not_found',
  too_many_results: 'too_many_results',
  upstream_error: 'upstream_error',
};

function errorStatus(err: unknown): ResolveStatus {
  const mapped = classifyDirectoryError(err);
  return STATUS_BY_CODE[mapped.code];
}

function errorMessage(err: unknown): string {
  return classifyDirectoryError(err).message;
}

function addRow(state: ResolveState, row: DraftRow): void {
  if (state.rows.length >= MAX_RESULTS) {
    throw new RespondentInputError('解析结果超过 2000 行，请缩小范围');
  }
  state.rows.push(row);
}

function addCandidate(
  state: ResolveState,
  source: ResolveSource,
  input: string,
  candidate: DirectoryCandidate
): void {
  if (state.seen.has(candidate.userId)) {
    state.deduped += 1;
    return;
  }
  state.seen.add(candidate.userId);
  addRow(state, {
    source,
    input,
    status: 'ok',
    userId: candidate.userId,
    dingtalkName: candidate.name,
    ...(source === 'name' ? { inputName: input } : {}),
    message: '已解析',
  });
}

function addFailure(state: ResolveState, source: ResolveSource, input: string, err: unknown): void {
  addRow(state, {
    source,
    input,
    status: errorStatus(err),
    message: errorMessage(err),
  });
}

function timeoutRow(source: ResolveSource, input: string): DraftRow {
  return { source, input, status: 'upstream_error', message: '解析超时（30 秒），未解析' };
}

function nameRow(source: ResolveSource, input: string, candidates: DirectoryCandidate[]): DraftRow {
  const exact = candidates.filter((c) => c.name === input);
  if (exact.length === 1) {
    return {
      source,
      input,
      status: 'ok',
      userId: exact[0].userId,
      dingtalkName: exact[0].name,
      inputName: input,
      message: '已解析',
    };
  }
  if (candidates.length === 1) {
    return {
      source,
      input,
      status: 'ok',
      userId: candidates[0].userId,
      dingtalkName: candidates[0].name,
      inputName: input,
      message: '已解析',
    };
  }
  if (candidates.length === 0) {
    return { source, input, status: 'not_found', message: '钉钉通讯录中未找到该用户' };
  }
  return {
    source,
    input,
    status: 'ambiguous',
    inputName: input,
    message: `匹配到 ${candidates.length} 个同名/近似用户，请选择具体用户`,
    candidates: candidates.slice(0, 5),
  };
}

interface Runtime {
  state: ResolveState;
  deadline: number;
  maxCalls: number;
  signal: AbortSignal;
}

function expired(runtime: Runtime): boolean {
  return Date.now() >= runtime.deadline || runtime.signal.aborted;
}

async function callProvider<T>(
  runtime: Runtime,
  load: (opts: DirectoryCallOptions) => Promise<T>
): Promise<T> {
  if (runtime.state.calls >= runtime.maxCalls) throw new Error('too_many_results: 超过调用上限');
  runtime.state.calls += 1;
  return load({ signal: runtime.signal });
}

function isLimitError(err: unknown): boolean {
  return /调用上限/.test(err instanceof Error ? err.message : '');
}

function markLimit(state: ResolveState, err: unknown): void {
  if (isLimitError(err)) state.limited = true;
}

function pushTimeout(state: ResolveState, source: ResolveSource, input: string): void {
  state.timedOut = true;
  addRow(state, timeoutRow(source, input));
}

async function resolveOneUser(
  runtime: Runtime,
  provider: DirectoryProvider,
  userId: string
): Promise<void> {
  if (expired(runtime)) {
    pushTimeout(runtime.state, 'userId', userId);
    return;
  }
  try {
    const candidate = await callProvider(runtime, (opts) => provider.getUser(userId, opts));
    if (candidate) addCandidate(runtime.state, 'userId', userId, candidate);
    else
      addRow(runtime.state, {
        source: 'userId',
        input: userId,
        status: 'not_found',
        message: '钉钉通讯录中不存在该用户',
      });
  } catch (err) {
    markLimit(runtime.state, err);
    addFailure(runtime.state, 'userId', userId, err);
  }
}

async function resolveUserIds(
  runtime: Runtime,
  provider: DirectoryProvider,
  ids: string[]
): Promise<void> {
  for (const userId of ids) await resolveOneUser(runtime, provider, userId);
}

async function resolveOnePhone(
  runtime: Runtime,
  provider: DirectoryProvider,
  phone: string
): Promise<void> {
  if (expired(runtime)) {
    pushTimeout(runtime.state, 'phone', phone);
    return;
  }
  try {
    const candidate = await callProvider(runtime, (opts) => provider.lookupByPhone(phone, opts));
    if (candidate) addCandidate(runtime.state, 'phone', phone, candidate);
    else
      addRow(runtime.state, {
        source: 'phone',
        input: phone,
        status: 'not_found',
        message: '该手机号未在钉钉通讯录中注册',
      });
  } catch (err) {
    markLimit(runtime.state, err);
    addFailure(runtime.state, 'phone', phone, err);
  }
}

async function resolvePhones(
  runtime: Runtime,
  provider: DirectoryProvider,
  phones: string[]
): Promise<void> {
  for (const raw of phones) await resolveOnePhone(runtime, provider, normalizePhone(raw));
}

function recordNameRow(state: ResolveState, row: DraftRow): void {
  if (row.status !== 'ok' || !row.userId) {
    addRow(state, row);
    return;
  }
  if (state.seen.has(row.userId)) {
    state.deduped += 1;
    return;
  }
  state.seen.add(row.userId);
  addRow(state, row);
}

async function resolveOneName(
  runtime: Runtime,
  provider: DirectoryProvider,
  name: string
): Promise<void> {
  if (expired(runtime)) {
    pushTimeout(runtime.state, 'name', name);
    return;
  }
  try {
    const candidates = await callProvider(runtime, (opts) => provider.searchUsers(name, opts));
    recordNameRow(runtime.state, nameRow('name', name, candidates));
  } catch (err) {
    markLimit(runtime.state, err);
    addFailure(runtime.state, 'name', name, err);
  }
}

async function resolveNames(
  runtime: Runtime,
  provider: DirectoryProvider,
  names: string[]
): Promise<void> {
  for (const name of names) await resolveOneName(runtime, provider, name);
}

function addTruncatedRow(state: ResolveState, source: 'department' | 'group', input: string): void {
  state.truncated = true;
  addRow(state, {
    source,
    input,
    status: 'truncated',
    message:
      source === 'department'
        ? '部门成员超过 2000 人已截断，请缩小范围或分批导入'
        : '群成员超过 2000 人已截断，请缩小范围或分批导入',
  });
}

async function resolveOneList(
  runtime: Runtime,
  source: 'department' | 'group',
  rawInput: string | number,
  load: (
    input: string | number,
    opts: DirectoryCallOptions
  ) => Promise<{ items: DirectoryCandidate[]; truncated: boolean }>
): Promise<void> {
  const input = String(rawInput);
  if (expired(runtime)) {
    pushTimeout(runtime.state, source, input);
    return;
  }
  try {
    const result = await callProvider(runtime, (opts) => load(rawInput, opts));
    for (const candidate of result.items) addCandidate(runtime.state, source, input, candidate);
    if (result.truncated) addTruncatedRow(runtime.state, source, input);
  } catch (err) {
    markLimit(runtime.state, err);
    addFailure(runtime.state, source, input, err);
  }
}

async function resolveListSelector(
  runtime: Runtime,
  source: 'department' | 'group',
  inputs: Array<string | number>,
  load: (
    input: string | number,
    opts: DirectoryCallOptions
  ) => Promise<{ items: DirectoryCandidate[]; truncated: boolean }>
): Promise<void> {
  for (const rawInput of inputs) await resolveOneList(runtime, source, rawInput, load);
}

function emptyState(): ResolveState {
  return {
    rows: [],
    seen: new Set<string>(),
    deduped: 0,
    truncated: false,
    timedOut: false,
    limited: false,
    calls: 0,
  };
}

function countStatus(rows: DraftRow[], status: ResolveStatus): number {
  return rows.filter((r) => r.status === status).length;
}

function buildBlocking(rows: ResolveRow[]): PreviewBlockingRow[] {
  return rows
    .filter((row) => row.status !== 'ok')
    .map((row) => ({ rowIndex: row.rowIndex, status: row.status, message: row.message }));
}

function buildPreviewRows(rows: ResolveRow[]): Array<{ userId: string; name: string }> {
  return rows
    .filter((row) => row.status === 'ok')
    .map((row) => ({
      userId: row.userId as string,
      name: row.dingtalkName ?? row.inputName ?? '',
    }));
}

function tokenFor(
  planId: string,
  input: ResolveInput,
  results: ResolveRow[],
  state: ResolveState,
  blocking: PreviewBlockingRow[]
): string | undefined {
  const rows = buildPreviewRows(results);
  if (rows.length === 0) return undefined;
  return signPreviewToken({
    planId,
    incomplete: blocking.length > 0 || state.truncated || state.timedOut || state.limited,
    previewHash: previewHashOf(input, results),
    blocking,
    rows,
  });
}

function buildResponse(state: ResolveState, planId: string, input: ResolveInput): ResolveResponse {
  const results: ResolveRow[] = state.rows.map((row, index) => ({ ...row, rowIndex: index + 1 }));
  const ok = results.filter((r) => r.status === 'ok');
  const blocking = buildBlocking(results);
  const previewToken = tokenFor(planId, input, results, state, blocking);
  return {
    total: results.length,
    ok: ok.length,
    ambiguous: countStatus(state.rows, 'ambiguous'),
    failed: results.length - ok.length,
    deduped: state.deduped,
    truncated: state.truncated,
    timedOut: state.timedOut,
    limited: state.limited,
    ...(previewToken ? { previewToken } : {}),
    results,
  };
}

function orEmpty<T>(list: T[] | undefined): T[] {
  return list ?? [];
}

async function runSelectors(
  runtime: Runtime,
  provider: DirectoryProvider,
  input: ResolveInput
): Promise<void> {
  await resolveUserIds(runtime, provider, orEmpty(input.userIds));
  await resolvePhones(runtime, provider, orEmpty(input.phones));
  await resolveNames(runtime, provider, orEmpty(input.names));
  await resolveListSelector(runtime, 'department', orEmpty(input.departmentIds), (id, opts) =>
    provider.listDepartmentUsers(Number(id), opts)
  );
  await resolveListSelector(runtime, 'group', orEmpty(input.groupIds), (id, opts) =>
    provider.listGroupMembers(String(id), opts)
  );
}

export interface RespondentDirectoryOptions {
  deadlineMs?: number;
  maxProviderCalls?: number;
}

/** Resolve respondent criteria through a provider and commit a signed preview. */
export class RespondentDirectoryService {
  private provider: DirectoryProvider;
  private deadlineMs: number;
  private maxProviderCalls: number;

  constructor(provider: DirectoryProvider, options: RespondentDirectoryOptions = {}) {
    this.provider = provider;
    this.deadlineMs = options.deadlineMs ?? RESOLVE_DEADLINE_MS;
    this.maxProviderCalls = options.maxProviderCalls ?? MAX_PROVIDER_CALLS;
  }

  async resolve(planId: string, rawInput: unknown): Promise<ResolveResponse> {
    const input = parseResolveInput(rawInput);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deadlineMs);
    const runtime: Runtime = {
      state: emptyState(),
      deadline: Date.now() + this.deadlineMs,
      maxCalls: this.maxProviderCalls,
      signal: controller.signal,
    };
    try {
      await runSelectors(runtime, this.provider, input);
      return buildResponse(runtime.state, planId, input);
    } finally {
      clearTimeout(timer);
    }
  }

  async commit(
    planId: string,
    previewToken: string,
    userIds: string[],
    importMembers: (
      planId: string,
      rows: Array<{ userId: string; dingtalkName?: string }>
    ) => Promise<{ imported: number; skipped: number; interviewIds: string[] }>
  ): Promise<{ imported: number; skipped: number; interviewIds: string[] }> {
    let payload: PreviewPayload;
    try {
      payload = verifyPreviewToken(previewToken);
    } catch (err) {
      if (err instanceof PreviewTokenError) throw err;
      throw new RespondentPreviewInvalidError('预览令牌无效');
    }
    assertCommitable(payload, planId);
    const rows = selectedRows(payload, userIds);
    return runSerial(planId, () => importMembers(planId, rows));
  }
}

function assertCommitable(payload: PreviewPayload, planId: string): void {
  if (payload.planId !== planId) {
    throw new RespondentPreviewInvalidError('预览令牌不属于该计划，请重新解析');
  }
  if (payload.incomplete || payload.blocking.length > 0) {
    throw new RespondentPreviewIncompleteError(payload.blocking);
  }
}

function selectedRows(
  payload: PreviewPayload,
  userIds: string[]
): Array<{ userId: string; dingtalkName?: string }> {
  if (!Array.isArray(userIds) || userIds.length === 0) {
    throw new RespondentPreviewInvalidError('请选择要导入的受访者');
  }
  const byId = new Map(payload.rows.map((row) => [row.userId, row]));
  const unique = [...new Set(userIds)];
  return unique.map((userId) => {
    const row = byId.get(userId);
    if (!row) throw new RespondentPreviewInvalidError(`userId 不在预览结果中：${userId}`);
    return row.name ? { userId, dingtalkName: row.name } : { userId };
  });
}

const planQueues = new Map<string, Promise<void>>();

/** Serialize commits for one plan; concurrent duplicate imports are still
 * guarded by the DB unique constraint, this only reduces contention. */
async function runSerial<T>(planId: string, task: () => Promise<T>): Promise<T> {
  const previous = planQueues.get(planId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = previous.then(() => gate);
  planQueues.set(planId, current);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (planQueues.get(planId) === current) planQueues.delete(planId);
  }
}
