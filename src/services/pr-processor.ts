/**
 * Core business logic: process a single PR, find linked work items,
 * generate release notes via Claude, and patch work items.
 *
 * Uses dependency injection so tests can supply mock implementations
 * without touching module resolution.
 */

import type {
  AppConfig,
  AzureDevOpsPullRequest,
  LedgerRecord,
  PRProcessResult,
  PRWorkItemRef,
  WorkItemResponse,
} from '../types/index.ts';
import type { ReleaseNoteContext } from './release-note-generator.ts';
import type { PRCodeChanges } from './code-diff.ts';

import * as sdk from '../sdk/azure-devops-client.ts';
import * as gen from './release-note-generator.ts';
import * as codeDiff from './code-diff.ts';
import { solutionFromAreaPath } from './solution.ts';
import { AUTOMATIC } from '../utils/triggered-by.ts';

// ---------------------------------------------------------------------------
// Dependency injection interface
// ---------------------------------------------------------------------------

export interface PRProcessorDeps {
  getPRWorkItems: (
    config: AppConfig,
    repoId: string,
    prId: number,
  ) => Promise<PRWorkItemRef[]>;

  getWorkItem: (
    config: AppConfig,
    workItemId: number,
  ) => Promise<WorkItemResponse>;

  getPRCodeChanges: (
    config: AppConfig,
    repoId: string,
    baseCommit: string,
    targetCommit: string,
    maxChars?: number,
  ) => Promise<PRCodeChanges>;

  updateWorkItemField: (
    config: AppConfig,
    workItemId: number,
    fieldName: string,
    value: string,
  ) => Promise<WorkItemResponse>;

  updateWorkItemFields: (
    config: AppConfig,
    workItemId: number,
    fields: Array<{ fieldName: string; value: string }>,
  ) => Promise<WorkItemResponse>;

  generateReleaseNote: (
    config: AppConfig,
    context: ReleaseNoteContext,
    onCost?: (usd: number) => void,
  ) => Promise<string>;
}

/** Default production dependencies wired to the real modules. */
/** Work item types the PR flow never writes a release note to. */
export const SKIPPED_WORK_ITEM_TYPES: readonly string[] = ['Task'];

const defaultDeps: PRProcessorDeps = {
  getPRWorkItems: sdk.getPRWorkItems,
  getWorkItem: sdk.getWorkItem,
  getPRCodeChanges: codeDiff.getPRCodeChanges,
  updateWorkItemField: sdk.updateWorkItemField,
  updateWorkItemFields: sdk.updateWorkItemFields,
  generateReleaseNote: gen.generateReleaseNote,
};

// ---------------------------------------------------------------------------
// Logging helper
// ---------------------------------------------------------------------------

function log(message: string): void {
  const ts = new Date(Date.now() + 3600000).toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${ts}] ${message}`);
}

// ---------------------------------------------------------------------------
// Main processor
// ---------------------------------------------------------------------------

export async function processPR(
  config: AppConfig,
  pr: AzureDevOpsPullRequest,
  deps: PRProcessorDeps = defaultDeps,
): Promise<PRProcessResult> {
  const result: PRProcessResult = {
    prId: pr.pullRequestId,
    processed: 0,
    skipped: 0,
    errors: 0,
  };

  log(`Processing PR #${pr.pullRequestId}: ${pr.title}`);

  // 1. Get linked work items
  const workItemRefs = await deps.getPRWorkItems(
    config,
    pr.repository.id,
    pr.pullRequestId,
  );

  if (workItemRefs.length === 0) {
    log(`  PR #${pr.pullRequestId}: No linked work items, skipping`);
    return result;
  }

  // 2. Get changed files and their diff (for context — failure is non-fatal)
  let changedFiles: string[] = [];
  let diff = '';
  try {
    ({ files: changedFiles, diff } = await deps.getPRCodeChanges(
      config,
      pr.repository.id,
      pr.lastMergeTargetCommit.commitId,
      pr.lastMergeSourceCommit.commitId,
    ));
  } catch (err) {
    log(
      `  PR #${pr.pullRequestId}: Warning — could not fetch code changes: ${err}`,
    );
    // Continue without code changes — they're just extra context
  }

  // 3. For each work item
  for (const ref of workItemRefs) {
    const workItemId = Number(ref.id);
    // What the ledger line for this work item carries; filled in as it is known.
    let costUsd = 0;
    let title = '';
    let product: string | null = null;
    const addLedger = (
      outcome: LedgerRecord['outcome'],
      detail: { reason?: string; error?: string } = {},
    ) => {
      (result.ledger ??= []).push({
        at: new Date().toISOString(),
        workItemId,
        outcome,
        costUsd: Math.round(costUsd * 10_000) / 10_000,
        ...(title ? { title } : {}),
        ...(product ? { product } : {}),
        triggeredBy: AUTOMATIC,
        prId: pr.pullRequestId,
        ...detail,
      });
    };
    try {
      // 3a. Get the full work item
      const workItem = await deps.getWorkItem(config, workItemId);
      title = String(workItem.fields['System.Title'] ?? '');
      product = solutionFromAreaPath(String(workItem.fields['System.AreaPath'] ?? ''));

      // 3a2. Tasks are development steps, not deliverables: release notes belong on the Bug or
      // User Story. Their workflow also has no 'Resolved' state, so a closed Task cannot be
      // reopened for the write below. Skip them before spending a Claude call.
      const type = String(workItem.fields['System.WorkItemType'] ?? '');
      if (SKIPPED_WORK_ITEM_TYPES.includes(type)) {
        log(`  WI #${workItemId}: ${type}, release notes are not written to this type, skipping`);
        result.skipped++;
        continue;
      }

      // 3b. Check assigned-to filter (safeguard)
      if (config.assignedToFilter) {
        const assignedTo = workItem.fields['System.AssignedTo'] as
          | { displayName?: string }
          | undefined;
        const displayName = assignedTo?.displayName ?? '';
        const allowedNames = config.assignedToFilter.split(',').map((n) => n.trim());
        if (displayName !== '' && !allowedNames.includes(displayName)) {
          log(
            `  WI #${workItemId}: Assigned to "${displayName}", not in "${config.assignedToFilter}", skipping`,
          );
          result.skipped++;
          continue;
        }
      }

      // 3c. Check if release notes field is already populated
      const existingNotes = workItem.fields[config.releaseNotesField];
      if (existingNotes && String(existingNotes).trim() !== '') {
        log(`  WI #${workItemId}: Release notes already exist, skipping`);
        result.skipped++;
        continue;
      }

      // 3d. Build context and generate release note
      const workItemTitle = String(workItem.fields['System.Title'] ?? '');
      const workItemType = String(
        workItem.fields['System.WorkItemType'] ?? '',
      );
      const workItemDescription = String(
        workItem.fields['System.Description'] ?? '',
      );

      const context: ReleaseNoteContext = {
        prTitle: pr.title,
        prDescription: pr.description ?? '',
        changedFiles,
        codeDiff: diff,
        workItemTitle,
        workItemType,
        workItemDescription,
      };

      log(`  WI #${workItemId}: Generating release note...`);
      const releaseNote = await deps.generateReleaseNote(config, context, (usd) => {
        costUsd += usd;
      });

      if (config.dryRun) {
        log(`  WI #${workItemId}: [DRY RUN] Generated:\n    "${releaseNote}"`);
        result.processed++;
        continue;
      }

      // 3e. Update the work item — preserve Custom.Version to avoid rule validation errors
      const state = String(workItem.fields['System.State'] ?? '');
      const version = workItem.fields['Custom.Version'] as string | undefined;
      log(`  WI #${workItemId}: State="${state}", Version="${version}"`);
      const versionValue = version ?? 'No selection made';
      const fields: Array<{ fieldName: string; value: string }> = [
        { fieldName: config.releaseNotesField, value: releaseNote },
        { fieldName: 'Custom.Version', value: versionValue },
      ];

      if (state === 'Closed') {
        // Closed work items can't be edited directly — reopen to Resolved first
        log(`  WI #${workItemId}: Reopening to Resolved to allow editing...`);
        await deps.updateWorkItemFields(config, workItemId, [
          { fieldName: 'System.State', value: 'Resolved' },
          { fieldName: 'Custom.Version', value: versionValue },
        ]);
        // Set release note and close in one PATCH
        await deps.updateWorkItemFields(config, workItemId, [
          ...fields,
          { fieldName: 'System.State', value: 'Closed' },
        ]);
        log(`  WI #${workItemId}: Release note written and work item re-closed`);
      } else {
        await deps.updateWorkItemFields(config, workItemId, fields);
        log(`  WI #${workItemId}: Release note written`);
      }
      if (releaseNote !== gen.NO_RELEASE_NOTE_MARKER) {
        (result.written ??= []).push({ workItemId, solution: product });
        addLedger('completed');
      } else {
        addLedger('skipped', { reason: 'no customer-facing change' });
      }
      result.processed++;
    } catch (err) {
      log(`  WI #${workItemId}: Error — ${err}`);
      result.errors++;
      addLedger('failed', { error: String(err) });
      // Continue with other work items
    }
  }

  return result;
}
