/**
 * How each gate tool is asked for its version — and nothing else.
 *
 * Extracted from `verify-gate-tools.cjs` because that script runs at require time
 * (it shells out to three tools and exits 2 on a misconfig), so a test could only
 * reach this table by pattern-matching the source text. A regex over source is
 * how a contract test becomes decoration: the first version of the `package`
 * check matched `key:` with no quotes, `detect-secrets` is written `'detect-secrets':`
 * because of the hyphen, and the check therefore skipped the ONE entry it existed
 * for while passing on a config with `package` deleted.
 *
 * Deliberately holds NO distribution name: which package provides a command is a
 * property of the project and lives in tools/gate-tools.json's `package` field.
 * Two places to say it would be two places to disagree.
 */
const PROBES = {
  lizard: { command: 'lizard', args: ['--version'] },
  semgrep: { command: 'semgrep', args: ['--version'] },
  'detect-secrets': { command: 'detect-secrets-hook', args: ['--version'] },
};

module.exports = { PROBES };
