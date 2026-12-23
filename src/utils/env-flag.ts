/**
 * Shared truthy-flag parser for opt-in features.
 *
 * The competition/demo features (judge registration and web search) are off by
 * default and enabled only through an explicit environment flag. Keeping the
 * truthy rule in one place means every call site agrees on what "enabled"
 * means: `1`, `true`, `yes` (case-insensitive, surrounding whitespace ignored).
 */
export function isEnvFlagEnabled(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[name] ?? '';
  return ['1', 'true', 'yes'].includes(raw.trim().toLowerCase());
}
