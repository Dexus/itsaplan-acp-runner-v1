import type { DatabaseSync } from 'node:sqlite';
import { identifierIssueRef, apiIssueRef } from '../config/schema.js';
import type { IssueFilter, IssueRecord, IssueUpsert } from './types.js';

interface IssueRow {
  id: string;
  project_ref: string;
  issue_id: number | null;
  identifier: string;
  title: string | null;
  url: string | null;
  branch: string | null;
  worktree_path: string | null;
  orca_worktree_id: string | null;
  state_hash: string | null;
  created_at: number;
  updated_at: number;
}

function toRecord(row: IssueRow): IssueRecord {
  return {
    id: row.id,
    projectRef: row.project_ref,
    issueId: row.issue_id === null ? null : Number(row.issue_id),
    identifier: row.identifier,
    title: row.title,
    url: row.url,
    branch: row.branch,
    worktreePath: row.worktree_path,
    orcaWorktreeId: row.orca_worktree_id,
    stateHash: row.state_hash,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function splitProjectRef(projectRef: string): { instance: string; project: string } {
  const separator = projectRef.indexOf('/');
  if (separator === -1) return { instance: projectRef, project: '' };
  return {
    instance: projectRef.slice(0, separator),
    project: projectRef.slice(separator + 1),
  };
}

export function issueIdFor(input: Pick<IssueUpsert, 'projectRef' | 'issueId' | 'identifier'>): string {
  const { instance, project } = splitProjectRef(input.projectRef);
  if (input.issueId !== undefined && input.issueId !== null) {
    return apiIssueRef(instance, project, input.issueId);
  }
  return identifierIssueRef(instance, project, input.identifier);
}

export class IssuesRepository {
  constructor(private readonly db: DatabaseSync) {}

  private selectById(id: string): IssueRecord | null {
    const row = this.db.prepare('SELECT * FROM issues WHERE id = ?').get(id) as IssueRow | undefined;
    return row ? toRecord(row) : null;
  }

  private selectByIdentifier(projectRef: string, identifier: string): IssueRecord | null {
    const row = this.db
      .prepare('SELECT * FROM issues WHERE project_ref = ? AND identifier = ?')
      .get(projectRef, identifier) as IssueRow | undefined;
    return row ? toRecord(row) : null;
  }

  get(id: string): IssueRecord | null {
    return this.selectById(id);
  }

  getByIdentifier(projectRef: string, identifier: string): IssueRecord | null {
    return this.selectByIdentifier(projectRef, identifier);
  }

  list(filter: IssueFilter = {}): IssueRecord[] {
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 1000));
    const offset = Math.max(0, filter.offset ?? 0);
    const rows = filter.projectRef
      ? (this.db
          .prepare('SELECT * FROM issues WHERE project_ref = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?')
          .all(filter.projectRef, limit, offset) as unknown as IssueRow[])
      : (this.db
          .prepare('SELECT * FROM issues ORDER BY updated_at DESC LIMIT ? OFFSET ?')
          .all(limit, offset) as unknown as IssueRow[]);
    return rows.map(toRecord);
  }

  upsert(input: IssueUpsert): IssueRecord {
    const now = Date.now();
    const existingById = this.selectById(input.id ?? issueIdFor(input));
    const existingByIdentifier = this.selectByIdentifier(input.projectRef, input.identifier);
    const target = existingById ?? existingByIdentifier;
    // An identifier-only write keeps an existing API-id row's id: never downgrade it.
    const keepsApiId = target !== null && (input.issueId === undefined || input.issueId === null) && target.issueId !== null;
    const desiredId = keepsApiId ? target.id : (input.id ?? issueIdFor(input));

    if (!target) {
      this.db
        .prepare(
          `INSERT INTO issues
            (id, project_ref, issue_id, identifier, title, url, branch, worktree_path, orca_worktree_id, state_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          desiredId,
          input.projectRef,
          input.issueId ?? null,
          input.identifier,
          input.title ?? null,
          input.url ?? null,
          input.branch ?? null,
          input.worktreePath ?? null,
          input.orcaWorktreeId ?? null,
          input.stateHash ?? null,
          now,
          now,
        );
      return this.selectById(desiredId)!;
    }

    // The row may have been created from an identifier and now has an API id.
    if (target.id !== desiredId) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('DELETE FROM issues WHERE id = ?').run(target.id);
        this.db
          .prepare(
            `INSERT INTO issues
              (id, project_ref, issue_id, identifier, title, url, branch, worktree_path, orca_worktree_id, state_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            desiredId,
            input.projectRef,
            input.issueId ?? target.issueId,
            input.identifier,
            input.title ?? target.title,
            input.url ?? target.url,
            input.branch ?? target.branch,
            input.worktreePath ?? target.worktreePath,
            input.orcaWorktreeId ?? target.orcaWorktreeId,
            input.stateHash ?? target.stateHash,
            target.createdAt,
            now,
          );
        this.db.prepare('UPDATE runs SET issue_ref = ? WHERE issue_ref = ?').run(desiredId, target.id);
        // Issue leases are keyed by issue ref: a live holder keeps its lease under the new ref.
        // A live lease already on the new ref makes this throw, and the rollback keeps the old row.
        this.db.prepare('DELETE FROM leases WHERE resource = ? AND expires_at <= ?').run(`issue:${desiredId}`, now);
        this.db.prepare('UPDATE leases SET resource = ? WHERE resource = ?').run(`issue:${desiredId}`, `issue:${target.id}`);
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore rollback failure
        }
        throw error;
      }
      return this.selectById(desiredId)!;
    }

    const merged: IssueRecord = {
      ...target,
      issueId: input.issueId === undefined ? target.issueId : input.issueId,
      title: input.title === undefined ? target.title : input.title,
      url: input.url === undefined ? target.url : input.url,
      branch: input.branch === undefined ? target.branch : input.branch,
      worktreePath: input.worktreePath === undefined ? target.worktreePath : input.worktreePath,
      orcaWorktreeId: input.orcaWorktreeId === undefined ? target.orcaWorktreeId : input.orcaWorktreeId,
      stateHash: input.stateHash === undefined ? target.stateHash : input.stateHash,
      updatedAt: now,
    };
    this.db
      .prepare(
        `UPDATE issues SET
           issue_id = ?, identifier = ?, title = ?, url = ?, branch = ?, worktree_path = ?,
           orca_worktree_id = ?, state_hash = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        merged.issueId,
        input.identifier,
        merged.title,
        merged.url,
        merged.branch,
        merged.worktreePath,
        merged.orcaWorktreeId,
        merged.stateHash,
        merged.updatedAt,
        target.id,
      );
    return this.selectById(target.id)!;
  }
}
