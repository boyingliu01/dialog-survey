#!/usr/bin/env node
/**
 * Verify that splitting `plans.ts` into `plans.ts` + `plan-import.ts` MOVED code
 * rather than rewriting it.
 *
 * The claim needs evidence a reviewer can check, and `git diff -M -w` is not that
 * evidence: `-w` discards whitespace (significant inside template literals), and
 * copy detection only reports similarity above a threshold — a substantially
 * edited handler would still "show as a copy".
 *
 * So this compares CONTENT, line by line, by COUNT. Every meaningful line of the
 * old file must appear the same number of times across the two new files after
 * the mechanical renames the split required. Whatever does not match is printed,
 * and the script exits 1 unless the difference is on an explicit list below.
 *
 *   node scripts/verify-plan-split.mjs
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BASE = 'master';
const OLD = 'src/api/plans.ts';
const NEW = ['src/api/plans.ts', 'src/api/plan-import.ts'];

/**
 * Renames the split introduced. Each is a mechanical consequence of taking `opts`
 * as a parameter of the imported registrar instead of closing over it — not a
 * behavioural edit — and each is listed so a NEW rename cannot slip in silently.
 */
const RENAMES = [
  ['opts.browserPlanMutationGuard', 'deps.browserPlanMutationGuard'],
  ['opts.interviewPlanService', 'deps.interviewPlanService'],
  ['opts.interviewPlanRepo', 'deps.interviewPlanRepo'],
];

/**
 * Lines whose removal is expected, with the reason. This list IS the review
 * surface for "what changed beyond the move".
 */
const EXPLAINED_REMOVALS = new Map([
  [
    'const planService = deps.interviewPlanService;',
    'the local alias is gone; call sites reach deps.interviewPlanService directly',
  ],
  [
    'const plan = await deps.interviewPlanRepo.findById(planId);',
    'same alias removal for the repository',
  ],
  [
    'const planError = await rejectUnimportablePlan(id);',
    'the helper now receives the repository explicitly instead of closing over opts',
  ],
  [
    'importResult = await planService.importMembers(id, rows.map(toImportMember));',
    'same alias removal: planService became deps.interviewPlanService',
  ],
  [
    '{ preHandler: browserPlanMutationGuard },',
    'the guard now arrives through the deps object the imported registrar receives; ' +
      'deps.browserPlanMutationGuard is the same function',
  ],
]);

/**
 * Lines that only exist because the moved code became a separate module: the
 * parameter type, the deps interface, and the import statements. Listed LITERALLY
 * rather than matched by a pattern — a regex loose enough to catch "any line
 * ending in a comma" would also swallow a real logic change, and not swallowing
 * anything is the entire point.
 */
const STRUCTURAL_ADDITIONS = new Set([
  '): void {',
  'registerPlanImportRoutes(fastify, {',
  'planService,',
  'interviewPlanRepo: deps.interviewPlanRepo,',
  'browserPlanMutationGuard,',
  'export interface PlanImportRouteDeps {',
  'planService: InterviewPlanService;',
  'interviewPlanRepo: InterviewPlanRepository;',
  'browserPlanMutationGuard: preHandlerAsyncHookHandler;',
  'export function registerPlanImportRoutes(',
  'fastify: FastifyInstance,',
  'deps: PlanImportRouteDeps',
  'repo: InterviewPlanRepository,',
  'InvalidStateError,',
  'MemberConflictError,',
  'PlanNotFoundError,',
  'const plan = await repo.findById(planId);',
  '{ preHandler: deps.browserPlanMutationGuard },',
  'const planError = await rejectUnimportablePlan(deps.interviewPlanRepo, id);',
  'importResult = await deps.planService.importMembers(id, rows.map(toImportMember));',
  // Import-list and signature debris: `type InterviewPlanService,` joins the
  // existing `import type { ... }` block, and `});` / `}` close the registrar call
  // and the new function.
  'type InterviewPlanService,',
  '});',
  '}',
]);

/** Import statements and their continuation braces. */
function isImportScaffold(line) {
  return /^import\b/.test(line) || /^\}\s*from\b/.test(line) || /^\{\s*$/.test(line);
}

/** Lines worth comparing: skip blanks and pure comments. */
function meaningfulLines(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'));
}

/**
 * Read the OLD side from a revision, and the NEW side from the WORKING TREE.
 *
 * Reading both from git made the check useless against the thing it is meant to
 * catch: editing `plan-import.ts` on disk changed nothing, and the script still
 * reported "verified". The new side has to be the bytes that are about to be
 * committed.
 */
function readOld(path) {
  return execFileSync('git', ['show', `${BASE}:${path}`], { encoding: 'utf8' });
}

/** Read the working-tree copy of a file. */
function readNew(path) {
  return readFileSync(path, 'utf8');
}

/** Apply the mechanical renames. */
function normalise(line) {
  let out = line;
  for (const [from, to] of RENAMES) out = out.split(from).join(to);
  return out;
}

/** Occurrence count per line. */
function count(lines) {
  const map = new Map();
  for (const line of lines) map.set(line, (map.get(line) ?? 0) + 1);
  return map;
}

const before = count(meaningfulLines(readOld(OLD)).map(normalise));
const after = count(NEW.flatMap((p) => meaningfulLines(readNew(p))).map(normalise));

const removed = [];
for (const [line, n] of before) {
  const now = after.get(line) ?? 0;
  if (now < n) removed.push({ line, count: n - now });
}
const added = [];
for (const [line, n] of after) {
  const was = before.get(line) ?? 0;
  if (was < n) added.push({ line, count: n - was });
}

const badRemovals = removed.filter(({ line }) => !EXPLAINED_REMOVALS.has(line));
const badAdditions = added.filter(
  ({ line }) => !STRUCTURAL_ADDITIONS.has(line) && !isImportScaffold(line)
);

if (badRemovals.length > 0) {
  console.error('UNEXPLAINED REMOVALS — these lines of the old file are gone:');
  for (const { line, count: n } of badRemovals) console.error(`  ${n}x  ${line}`);
  console.error('If a removal is correct, add it to EXPLAINED_REMOVALS with the reason.');
  process.exit(1);
}

if (badAdditions.length > 0) {
  console.error('UNEXPLAINED ADDITIONS — this moved code was not purely moved:');
  for (const { line, count: n } of badAdditions) console.error(`  ${n}x  ${line}`);
  console.error(
    'If an addition is the split\u2019s own scaffolding, list it in STRUCTURAL_ADDITIONS.'
  );
  process.exit(1);
}

console.log(
  `plan-split verified: ${before.size} distinct content lines preserved; ` +
    `${removed.length} explained removal(s), ${added.length} explained addition(s)`
);
