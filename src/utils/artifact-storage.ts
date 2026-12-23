import fs from 'node:fs';
import path from 'node:path';

/**
 * Canonical REPORTS_DIR directory-handle storage.
 *
 * Every file operation is performed through `/proc/self/fd/<dirfd>/<name>`,
 * validates a single safe basename immediately before the syscall, and checks
 * the held directory identity before and after. Symlinks are never followed:
 * unlinking a symlink entry removes the link itself.
 */
export class ArtifactStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactStorageError';
  }
}

export class ArtifactWriteError extends ArtifactStorageError {
  readonly retainRow: boolean;

  constructor(message: string, retainRow: boolean) {
    super(message);
    this.name = 'ArtifactWriteError';
    this.retainRow = retainRow;
  }
}

const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function fileNameCharsValid(fileName: string): boolean {
  return (
    fileName.length > 0 &&
    fileName.length <= 200 &&
    !fileName.includes('..') &&
    FILE_NAME_RE.test(fileName)
  );
}

export function validateArtifactFileName(fileName: string): string {
  if (typeof fileName !== 'string' || !fileNameCharsValid(fileName)) {
    throw new ArtifactStorageError(`Invalid artifact fileName: ${String(fileName)}`);
  }
  return fileName;
}

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function openDirFlags(): number {
  const constants = fs.constants;
  return constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
}

function createFlags(): number {
  const constants = fs.constants;
  return constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
}

export class ReportsDirectory {
  readonly canonicalPath: string;
  private readonly fd: number;
  private readonly initialStat: fs.Stats;
  private readonly procDirPath: string;

  constructor(reportsDir = process.env['REPORTS_DIR'] || './reports') {
    fs.mkdirSync(reportsDir, { recursive: true });
    this.canonicalPath = fs.realpathSync(reportsDir);
    const stat = fs.statSync(this.canonicalPath);
    this.validateDirStat(stat);
    this.fd = fs.openSync(this.canonicalPath, openDirFlags());
    this.initialStat = fs.fstatSync(this.fd);
    this.validateDirStat(this.initialStat);
    this.procDirPath = `/proc/self/fd/${this.fd}`;
    if (!fs.existsSync(this.procDirPath)) {
      fs.closeSync(this.fd);
      throw new ArtifactStorageError('Directory-relative /proc/self/fd access unavailable');
    }
    this.assertStable();
  }

  private validateDirStat(stat: fs.Stats): void {
    this.assertDirectoryMode(stat);
    this.assertDirectoryOwner(stat);
  }

  private assertDirectoryMode(stat: fs.Stats): void {
    if (!stat.isDirectory()) throw new ArtifactStorageError('REPORTS_DIR is not a directory');
    if ((stat.mode & 0o022) !== 0) {
      throw new ArtifactStorageError('REPORTS_DIR must not be group/other writable');
    }
  }

  private assertDirectoryOwner(stat: fs.Stats): void {
    const euid = typeof process.geteuid === 'function' ? process.geteuid() : undefined;
    if (euid !== undefined && stat.uid !== euid) {
      throw new ArtifactStorageError('REPORTS_DIR must be owned by the service user');
    }
  }

  private assertHandleIdentity(): void {
    const fdStat = fs.fstatSync(this.fd);
    if (fdStat.dev !== this.initialStat.dev || fdStat.ino !== this.initialStat.ino) {
      throw new ArtifactStorageError('REPORTS_DIR handle identity changed');
    }
  }

  private canonicalPathStat(): fs.Stats {
    try {
      return fs.lstatSync(this.canonicalPath);
    } catch {
      throw new ArtifactStorageError('REPORTS_DIR path no longer exists');
    }
  }

  private assertPathMatchesInitial(pathStat: fs.Stats): void {
    const differs =
      !pathStat.isDirectory() ||
      pathStat.dev !== this.initialStat.dev ||
      pathStat.ino !== this.initialStat.ino;
    if (differs) throw new ArtifactStorageError('REPORTS_DIR was replaced');
  }

  private assertStable(): void {
    this.assertHandleIdentity();
    this.assertPathMatchesInitial(this.canonicalPathStat());
  }

  private procPathFor(fileName: string): string {
    const name = validateArtifactFileName(fileName);
    return `${this.procDirPath}/${name}`;
  }

  canonicalFilePath(fileName: string): string {
    return path.join(this.canonicalPath, validateArtifactFileName(fileName));
  }

  lstatOrNull(fileName: string): fs.Stats | null {
    this.assertStable();
    const target = this.procPathFor(fileName);
    try {
      const stat = fs.lstatSync(target);
      this.assertStable();
      return stat;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') {
        this.assertStable();
        return null;
      }
      throw new ArtifactStorageError(`Unable to lstat ${fileName}: ${String(err)}`);
    }
  }

  writeFinalExclusive(fileName: string, content: string | Buffer): string {
    const name = validateArtifactFileName(fileName);
    this.assertStable();
    const target = this.procPathFor(name);
    let fd: number | null = null;
    let openedStat: fs.Stats | null = null;
    try {
      fd = fs.openSync(target, createFlags(), 0o600);
      openedStat = fs.fstatSync(fd);
      this.assertStable();
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      this.assertStable();
      return path.join(this.canonicalPath, name);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Closing an already-failed write must not mask the original error.
        }
      }
      const retainRow = openedStat ? this.cleanupOpenedFile(name, openedStat) : false;
      throw new ArtifactWriteError(`Artifact write failed for ${name}: ${String(err)}`, retainRow);
    }
  }

  /** Remove the opened-and-created final file only if its inode is still ours. */
  private cleanupOpenedFile(fileName: string, opened: fs.Stats): boolean {
    try {
      const current = fs.lstatSync(this.procPathFor(fileName));
      const ours = current.isFile() && current.dev === opened.dev && current.ino === opened.ino;
      if (!ours) return false;
      fs.unlinkSync(this.procPathFor(fileName));
      this.assertStable();
      return false;
    } catch (err) {
      return errorCode(err) !== 'ENOENT';
    }
  }

  unlinkIfPresent(fileName: string): void {
    this.assertStable();
    const target = this.procPathFor(fileName);
    const stat = this.lstatOrNull(fileName);
    if (!stat) return;
    if (stat.isDirectory()) {
      throw new ArtifactStorageError(`Refusing to unlink directory entry ${fileName}`);
    }
    try {
      fs.unlinkSync(target);
    } catch (err) {
      throw new ArtifactStorageError(`Unable to unlink ${fileName}: ${String(err)}`);
    }
    this.assertStable();
  }

  removeArtifactAndTemp(fileName: string): void {
    const name = validateArtifactFileName(fileName);
    this.unlinkIfPresent(name);
    this.unlinkIfPresent(`${name}.tmp`);
  }

  listNames(): string[] {
    this.assertStable();
    try {
      const names = fs.readdirSync(this.procDirPath);
      this.assertStable();
      return names;
    } catch (err) {
      throw new ArtifactStorageError(`Unable to list REPORTS_DIR: ${String(err)}`);
    }
  }

  isPresent(fileName: string): boolean {
    return this.lstatOrNull(fileName) !== null;
  }

  close(): void {
    try {
      fs.closeSync(this.fd);
    } catch {
      // Already closed.
    }
  }
}
