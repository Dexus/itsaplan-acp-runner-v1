import { NotImplementedError } from '../util/errors.js';
import type { ResultFile } from './types.js';

/** Read and validate `.itsaplan/runs/<runId>.json`. Phase 2 replaces this. */
export async function readResultFile(_path: string): Promise<ResultFile> {
  throw new NotImplementedError('report.result.read');
}

export function parseResultFile(_text: string): ResultFile {
  throw new NotImplementedError('report.result.parse');
}
