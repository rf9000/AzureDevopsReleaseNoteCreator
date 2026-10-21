/**
 * Azure DevOps REST API wrapper with retry support.
 */

import type {
  AppConfig,
  AzureDevOpsPullRequest,
  PRWorkItemRef,
  WorkItemResponse,
  WorkItemUpdate,
  DiffResponse,
  GitItemResponse,
} from '../types/index.ts';

/** Custom error for Azure DevOps API failures. */
export class AzureDevOpsError extends Error {
  override readonly name = 'AzureDevOpsError';
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

/**
 * Low-level fetch wrapper that builds the ADO REST URL, adds auth headers,
 * and throws `AzureDevOpsError` on non-ok responses.
 */
export async function adoFetch<T>(
  config: AppConfig,
  path: string,
  options?: RequestInit,
): Promise<T> {
  const url = `${config.orgUrl}/${config.project}/_apis/${path}`;
  const authHeader =
    'Basic ' + Buffer.from(':' + config.pat).toString('base64');

  const headers: Record<string, string> = {
    Authorization: authHeader,
    'Content-Type': 'application/json',
    ...(options?.headers as Record<string, string> | undefined),
  };

  const res = await fetch(url, {
    ...options,
    headers,
  });

  if (!res.ok) {
    const body = await res.text();
    throw new AzureDevOpsError(
      `Azure DevOps API error ${res.status}: ${body}`,
      res.status,
    );
  }

  return (await res.json()) as T;
}

/** Default retry delays in milliseconds (exponential backoff). */
const DEFAULT_RETRY_DELAYS = [1000, 2000, 4000];

/**
 * Wraps `adoFetch` with exponential-backoff retry.
 *
 * - Retries on status >= 500 or network errors.
 * - Immediately re-throws 4xx errors.
 * - `retryDelays` controls the wait between attempts (default [1000, 2000, 4000]).
 */
export async function adoFetchWithRetry<T>(
  config: AppConfig,
  path: string,
  options?: RequestInit,
  retryDelays: number[] = DEFAULT_RETRY_DELAYS,
): Promise<T> {
  const maxAttempts = retryDelays.length + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await adoFetch<T>(config, path, options);
    } catch (err: unknown) {
      const isLastAttempt = attempt === maxAttempts;

      if (err instanceof AzureDevOpsError) {
        // 4xx errors are not retryable — throw immediately.
        if (err.statusCode < 500) {
          throw err;
        }
        // 5xx — retry unless this was the last attempt.
        if (isLastAttempt) {
          throw err;
        }
      } else {
        // Network / unexpected error — retry unless last attempt.
        if (isLastAttempt) {
          throw err;
        }
      }

      const delay = retryDelays[attempt - 1] ?? 0;
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  // Unreachable, but satisfies the type checker.
  throw new Error('adoFetchWithRetry: unexpected code path');
}

// ---------------------------------------------------------------------------
// Public API functions
// ---------------------------------------------------------------------------

/** List completed pull requests for a repository. */
export async function listCompletedPRs(
  config: AppConfig,
  repoId: string,
  top = 50,
): Promise<AzureDevOpsPullRequest[]> {
  const path = `git/repositories/${repoId}/pullrequests?searchCriteria.status=completed&$top=${top}&api-version=7.0`;
  const data = await adoFetchWithRetry<{ value: AzureDevOpsPullRequest[] }>(
    config,
    path,
  );
  return data.value;
}

/** Get a single pull request by ID. */
export async function getPullRequest(
  config: AppConfig,
  repoId: string,
  prId: number,
): Promise<AzureDevOpsPullRequest> {
  const path = `git/repositories/${repoId}/pullrequests/${prId}?api-version=7.0`;
  return adoFetchWithRetry<AzureDevOpsPullRequest>(config, path);
}

/** Get work item references linked to a pull request. */
export async function getPRWorkItems(
  config: AppConfig,
  repoId: string,
  prId: number,
): Promise<PRWorkItemRef[]> {
  const path = `git/repositories/${repoId}/pullrequests/${prId}/workitems?api-version=7.0`;
  const data = await adoFetchWithRetry<{ value: PRWorkItemRef[] }>(
    config,
    path,
  );
  return data.value;
}

/** Revision history of a work item, oldest first. */
export async function getWorkItemUpdates(
  config: AppConfig,
  workItemId: number,
): Promise<WorkItemUpdate[]> {
  const path = `wit/workItems/${workItemId}/updates?api-version=7.1`;
  const data = await adoFetchWithRetry<{ value?: WorkItemUpdate[] }>(config, path);
  return data.value ?? [];
}

/** Fetch a single work item by ID with all fields expanded. */
export async function getWorkItem(
  config: AppConfig,
  workItemId: number,
): Promise<WorkItemResponse> {
  const path = `wit/workitems/${workItemId}?$expand=all&api-version=7.0`;
  return adoFetchWithRetry<WorkItemResponse>(config, path);
}

/**
 * Compare two commits. ADO diffs from their merge base by default, which is
 * what a pull request shows. `$top` lifts the default page of 100 changes.
 */
export async function getCommitDiff(
  config: AppConfig,
  repoId: string,
  baseCommit: string,
  targetCommit: string,
): Promise<DiffResponse> {
  const path = `git/repositories/${repoId}/diffs/commits?baseVersion=${baseCommit}&baseVersionType=commit&targetVersion=${targetCommit}&targetVersionType=commit&$top=2000&api-version=7.0`;
  return adoFetchWithRetry<DiffResponse>(config, path);
}

/**
 * Fetch a file's text at a commit, or `null` when ADO reports it as binary.
 * `$format=json` makes ADO return the JSON envelope instead of the raw file.
 */
export async function getFileContentAtCommit(
  config: AppConfig,
  repoId: string,
  filePath: string,
  commitId: string,
): Promise<string | null> {
  const path = `git/repositories/${repoId}/items?path=${encodeURIComponent(filePath)}&versionDescriptor.version=${commitId}&versionDescriptor.versionType=commit&includeContent=true&$format=json&api-version=7.0`;
  const data = await adoFetchWithRetry<GitItemResponse>(config, path);
  if (data.contentMetadata?.isBinary) return null;
  return data.content ?? '';
}

/**
 * Query work item IDs that carry a given tag (WIQL).
 *
 * WIQL returns references only (IDs) — hydrate each with `getWorkItem` to read fields/relations.
 */
export async function queryWorkItemsByTag(
  config: AppConfig,
  tag: string,
): Promise<number[]> {
  // Escape single quotes in the tag to keep the WIQL string valid.
  const safeTag = tag.replace(/'/g, "''");
  const query = `SELECT [System.Id] FROM WorkItems WHERE [System.Tags] CONTAINS '${safeTag}'`;
  const data = await adoFetchWithRetry<{ workItems?: Array<{ id: number }> }>(
    config,
    `wit/wiql?api-version=7.0`,
    {
      method: 'POST',
      body: JSON.stringify({ query }),
    },
  );
  return (data.workItems ?? []).map((w) => w.id);
}

/** Fetch the discussion comments on a work item (most recent revision text). */
export async function getWorkItemComments(
  config: AppConfig,
  workItemId: number,
): Promise<string[]> {
  const path = `wit/workItems/${workItemId}/comments?api-version=7.0-preview.3`;
  const data = await adoFetchWithRetry<{ comments?: Array<{ text?: string }> }>(
    config,
    path,
  );
  return (data.comments ?? [])
    .map((c) => c.text ?? '')
    .filter((t) => t.trim() !== '');
}

/**
 * Post a comment to a work item's discussion. ADO renders comment text as HTML.
 */
export async function addWorkItemComment(
  config: AppConfig,
  workItemId: number,
  commentHtml: string,
): Promise<void> {
  const path = `wit/workItems/${workItemId}/comments?api-version=7.0-preview.3`;
  await adoFetchWithRetry<unknown>(config, path, {
    method: 'POST',
    body: JSON.stringify({ text: commentHtml }),
  });
}

/**
 * Fetch human discussion comments across all threads on a pull request.
 * Skips system-generated entries (e.g. auto-complete, status changes) and deleted comments.
 */
export async function getPRThreadComments(
  config: AppConfig,
  repoId: string,
  prId: number,
): Promise<string[]> {
  const path = `git/repositories/${repoId}/pullrequests/${prId}/threads?api-version=7.0`;
  const data = await adoFetchWithRetry<{
    value?: Array<{
      comments?: Array<{ commentType?: string; content?: string; isDeleted?: boolean }>;
    }>;
  }>(config, path);

  const texts: string[] = [];
  for (const thread of data.value ?? []) {
    for (const comment of thread.comments ?? []) {
      if (comment.isDeleted) continue;
      if (comment.commentType && comment.commentType !== 'text') continue;
      const content = (comment.content ?? '').trim();
      if (content !== '') texts.push(content);
    }
  }
  return texts;
}

/** Update (or add) a field on a work item using JSON Patch. */
export async function updateWorkItemField(
  config: AppConfig,
  workItemId: number,
  fieldName: string,
  value: string,
): Promise<WorkItemResponse> {
  const path = `wit/workitems/${workItemId}?api-version=7.0`;
  return adoFetchWithRetry<WorkItemResponse>(config, path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json-patch+json' },
    body: JSON.stringify([{ op: 'add', path: `/fields/${fieldName}`, value }]),
  });
}

/**
 * Update multiple fields on a work item in a single JSON Patch.
 *
 * Each field defaults to `op: 'add'`. Pass `op: 'replace'` for fields that must
 * be overwritten rather than merged — notably `System.Tags`, where `add` unions
 * the new value with the existing tags (so it can never remove a tag).
 */
export async function updateWorkItemFields(
  config: AppConfig,
  workItemId: number,
  fields: Array<{ fieldName: string; value: string; op?: 'add' | 'replace' }>,
): Promise<WorkItemResponse> {
  const path = `wit/workitems/${workItemId}?api-version=7.0`;
  const ops = fields.map((f) => ({
    op: f.op ?? 'add',
    path: `/fields/${f.fieldName}`,
    value: f.value,
  }));
  return adoFetchWithRetry<WorkItemResponse>(config, path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json-patch+json' },
    body: JSON.stringify(ops),
  });
}
