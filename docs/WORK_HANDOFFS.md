# Work handoffs across project sessions

Live contract for scoped assignment, evidence transfer, and Lead-bound review loops across project sessions. See [project orchestration](ARCHITECTURE.md#project-orchestration) for runtime overview.

## One dispatch, one scope

Use the durable input message in the receiving workspace to identify a dispatch. A session can receive unrelated assignments over time. A dispatch names one objective when it covers tasks, plus the selected task and issue IDs. A task ID is local to its objective. An issue can link to several objectives, including through a group or module. Do not infer one from an ambiguous link.

| Action                                                            | Effect                                                                                                                                                                                                                |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start_session` or a new assignment via `manage_session(message)` | Accept explicit `task_ids` and `issue_ids`. Preserve existing single-task calls. Validate the whole selection before dispatch. Link eligible tasks to this assignment and worker. Leave unrelated work alone.         |
| Ordinary `message`                                                | Preserve questions, corrections and supplementary instructions. No implicit assignment, acceptance or reopening. A supplement does not erase the current assignment.                                                  |
| `finish_task(summary)`                                            | Inherit the unambiguous delivered assignment. Default to its outstanding scope. Permit a subset. Resolve ambiguity before sending and return actionable candidates. Move only covered, still-matching work to review. |
| `manage_session(accept)`                                          | Accept the selected items of a specific report. The receipt lists items still pending Lead review. Acceptance alone neither contacts the worker nor closes an issue nor archives a session.                           |
| `manage_session(rework)`                                          | Name the report and supply a reason. Return only the selected items to the originating worker, optionally citing another report as evidence. The new input links back to the reviewed report.                         |

An objective’s linked issues already supply context for non-isolated assignments. Explicit `issue_ids` add separate verdict items. Accepting all tasks alone leaves these issues pending.

For review, default to the report being answered only when its identity is unambiguous. Otherwise require `report_id`. Omitting the subset acts on the remaining eligible items of that report. Reject a stale or conflicting selection before any mutation. An old verdict cannot complete a newer attempt, even after removal and reuse of the same task label.

Only an unsettled assignment input or a linked rework continuation supplies the default scope. An ordinary supplement arriving before that assignment is delivered leaves its active scope intact; once delivered, a subsequent unbound question settles that input alone, even if another task on the board is still marked in progress. Do not infer assignment from an already-settled report or backfill bindings from prose. A blocked investigation or a refuted hypothesis can be a useful delivery. Neither proves the objective complete. Keep `report_progress` for actionable blockers and preserve the distinction between reporting progress and answering a Lead request.

## Evidence and context

An example uses symbolic report IDs. The Lead sends report R1 for verification via `inspect_report_id`. The reviewer returns report R2 with a counterexample. The Lead requests rework on R1 citing `evidence_report_id` R2. The reviewer receives the original claim and validation criterion. The author receives the original counterexample. Neither needs the other session's full transcript. Internal subagent checks stay inside the owning session.

- Bind each reference to a permitted project, source workspace and durable message or report identity. Recheck access and membership when resolving it. Preserve isolated worker restrictions, unreported sessions and read-only Asides. Evidence cannot delegate new authority.
- Preserve the exact submitted text. Include it inline when small. Otherwise provide a marked excerpt and a stable, paged route to the full source. A report can refer to a separate artifact. Branch, HEAD and tracked status describe the working tree at submission. A diff of committed revisions excludes uncommitted edits.
- Give a fresh assignee the goal, applicable decisions, assignment, linked issues, reason for this turn and explicit source references. Include versioned Note references only when linked. If a Note has changed, distinguish its current contents from the reviewed version.
- On continuation, send the current action and new evidence with relevant changes. Reuse only a known delivered baseline. On clear, uncertain delivery, compaction or missing baseline, rebuild bounded current context from permitted records. Avoid a second per-agent transcript or a background summarizer. Do not replay an uncertain action.
- If a required source is missing or ambiguous, identify it to the caller before commissioning a review. Do not substitute the most recent answer from that worker. Lead instructions may omit background only when YAAT actually supplies it. Free-form tasks still need their own scope and constraints.

## Persistence and recovery

Keep current task state and assignment/report pointers on the objective. Issue ownership describes responsibility and has no dispatch side effect. Changing an owner never starts a model. Use explicit links on persisted messages for dispatch and rework. Preserve a durable verdict on the reviewed evidence even for silent acceptance. The history index may accelerate lookup and must be disposable.

The [report journal](../service/src/project/report-journal.ts) owns report text, deduplicates calls and records pending board effects. Compaction retains `payload.text`, scoped user excerpts and delivery and assignment identities. It drops frozen plans, transient board progress and Git diff bodies.

Only older entries compacted without text depend on Lead history. Resolve the unique receipt by message ID. For a [recovery batch](../service/src/project/lead-recovery.ts), use the exact range for that report ID and worker, never a text search or the latest submission. Chat and Board resolve the same journal reference on expansion. A jump to a particular message still needs that message. An internally settled report has no Lead receipt, so the reader can open the submitting session directly.

[ProjectManager](../service/src/project/manager.ts) serializes starts, assignment changes, rework, and verdicts (`startSession`, `manageWork`) through the [project lock](../service/src/project/commit-lock.ts) while ordinary unbound messages (`messageSession`) dispatch directly. Recheck membership, current targets, permission, and pending dialogs before dispatch.

Resolve retries by call identity before choosing a target. Persist the resolved report and subset with the action before applying effects. A retry after R1 must not select R2 just because R2 is now the sole pending report. A fresh call without a verifiable link needs an explicit target.

File replacement and history commits have separate crash boundaries. Extend the frozen report plan with the selected assignment and report IDs. Apply effects only while those pointers still match. Reconcile interrupted actions by durable identity, including a verdict saved before the task update. Distinguish queued, delivered, rejected and unknown delivery. Preserve user cancellation. No automatic retry after an uncertain write.

Reject invalid explicit IDs before journaling a new call. If the target disappeared during work, preserve the report and identify the skipped board update. Acknowledge an already recorded submission even if its board write failed. Tell the caller to correct the board separately. Keep report receipt distinct from Lead acceptance.

## User control and Board

Keep user messages attributed to their original recipients. Supply bounded references to relevant corrections throughout the assignment, including earlier constraints when the last message is only sign-off. After direct user critique or rework, wait for explicit sign-off, a request to report back, or a later Lead follow-up within its scope. Keep pending questions, user attention and pending Lead review distinct. Only clear cues for the inputs actually answered. Preserve attention on later user turns across restart.

Extend the existing Objective card and detail pane. Show assigned sessions, work in review and the latest evidenced handoff. Expand issue history on demand and link to the source. Keep the dependency graph about objectives. Missing history must be visible as such. No new default context sharing, timer or per-project workflow database is required.

## Direct review

A Lead can bind another reporting worker with `review_session_id` at dispatch. The owner can edit this binding in Peek and Agents. The Lead uses `manage_session` with action `review` to bind or change a reviewer, mode or round limit, and `release_review` to return control to Lead. Select the worker by `session_id` and the implementation assignment by `assignment_id`. Supply `report_id` for an already held submission. Queued, active and free-form assignments are eligible. Review commissions and `inspect_report_id` assignments cannot chain to another reviewer.

| Mode                                     | Default rounds | Reviewer context                                                                                                                                                                                                   |
| ---------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Acceptance (`report_challenge`, default) | 4              | Author report, submission directory, Git branch, HEAD and tracked status when available.                                                                                                                           |
| Code Blind (`code_blind`)                | 2              | Committed changes to a clean tracked tree. Round one omits the author report and its paging reference. Later rounds include the report and incremental diff, or a full diff and available range-diff after rebase. |

The Lead or owner can set `max_rounds` from 1 to 10. The host records the starting commit at dispatch so switching to Code Blind later preserves earlier work. Unknown starting revisions are reported. Untracked files are outside the diff. Code Blind supplies the review of the frozen candidate at delivery in place of a separate internal reviewer.

Work Context includes scoped criteria, user corrections and available prior findings. Isolated reviewers receive assignment excerpts without session-reading instructions. If a previous reviewer stops reporting, the host identifies unavailable findings and delivers the current submission. Proxy messages keep Lead routing. Chat attributes the delivery to the author or reviewer.

The journal holds the submission while the reviewer calls `finish_task` with a verdict. A successful `pass` accepts the covered items on the Board and sends a digest to Lead. Integration is separate. A successful `rework` within budget goes back to the author. Escalation, exhausted rounds or a failed review delivery return that report to Lead. A receipt describes the recorded settlement, including any pending board change.

Stop, ordinary messages and blocker reports preserve bindings. A replacement or release invalidates the old reviewer input. Late verdicts cannot settle a newer commission. A failure on a shared reviewer affects only the corresponding report. Losing the reviewer session itself releases its bindings.
