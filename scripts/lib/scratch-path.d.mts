/** The scratch path for replacing `base` — a sibling, never os.tmpdir(). */
export function scratchPathFor(base: string): string;

/** Every candidate path was already occupied. */
export class ScratchExhaustedError extends Error {
  readonly base: string;
  readonly attempts: number;
}

/** Options for {@link createScratchFile}. */
export interface CreateScratchFileOptions {
  /** The file being replaced. */
  base: string;
  /** What to write into the scratch file. */
  content: string;
  /** Retries on collision; must be >= 1. Defaults to 5. */
  attempts?: number;
  /** Path source, injectable for tests. Defaults to `scratchPathFor(base)`. */
  nextPath?: () => string;
  /** Where a cleanup failure is reported. Defaults to `console.error`. */
  onCleanupFailure?: (message: string) => void;
}

/** Create a scratch file next to `base` atomically (O_EXCL), returning its path. */
export function createScratchFile(options: CreateScratchFileOptions): string;

/** Best-effort removal; true when the file is gone. */
export function removeScratchFile(path: string): boolean;
