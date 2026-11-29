/**
 * Compile-time version. Compiled Bun binaries have no package.json, so this
 * constant is the single source of truth at runtime. Keep it in sync with
 * package.json when releasing.
 */
export const VERSION = '0.1.0';
export const PACKAGE_NAME = 'itsaplan-acp-runner';
export const BIN_NAME = 'itsaplan-acp';
