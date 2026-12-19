/**
 * Read a positive integer setting, falling back when it is absent, unparsable,
 * or non-positive.
 *
 * Three call sites repeated the same `parseInt` + `isNaN` + `<= 0` dance with
 * their own default; centralising it keeps the fallback rule in one place.
 */
export function positiveEnvInt(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] || String(fallback), 10);
  return Number.isNaN(raw) || raw <= 0 ? fallback : raw;
}
