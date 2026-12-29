# Work handoffs across project sessions

Proposed design against `b0f7d8dd`, tracked under Board objective `project/work-handoffs`. See [project orchestration](ARCHITECTURE.md#project-orchestration) for current behavior.

## Objective

**`project/work-handoffs` · Evidence-based delegation and review**

Let a user give one goal to a Lead and independent specialists. A specialist can develop and challenge a solution, another session can test it, and the original specialist can continue from the exact failure evidence. The user can intervene without becoming the courier or maintaining a parallel task log.

The first milestone must work with the Board closed. For example, the user asks an engineer to integrate a solver improvement and a specialist to establish correctness. The specialist chooses the approach. The engineer can request independent verification without paraphrasing the proof. A failed benchmark returns to the same specialist with the sample, revision and outstanding criterion. A successful proof alone does not establish performance.

### Work in dependency order

1. **P0 · Bind work.** Support multiple tasks per dispatch, precise delivery, partial review and explicit rework. Preserve ordinary follow-ups and isolate stale reports.
2. **P0 · Transfer evidence.** Send bounded work context, support third-party inspection and return original evidence. Verify restart, retries, compaction and missing sources.
3. **P1 · Keep the user in control.** Surface direct corrections and unresolved handoffs. Preserve user-directed work, Stop and attention behavior.
4. **P1 · Show dispatch.** Add optional issue ownership, a compact objective summary and drill-down to actual deliveries and reviews. Compare live and reopened views.

User-owned session participation without Lead management, composer-assisted discussion and cross-backend handoff are separate questions. None is required for this flow.

## One dispatch, one scope

Use the durable input message in the receiving workspace to identify a dispatch. A session can receive unrelated assignments over time. A dispatch names one objective when it covers tasks, plus the selected task and issue IDs. A task ID is local to its objective. An issue can link to several objectives, including through a group or module. Do not infer one from an ambiguous link.

| Action                                                            | Proposed effect                                                                                                                                                                                                       |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start_session` or a new assignment via `manage_session(message)` | Accept explicit `task_ids` and `issue_ids`. Preserve existing single-task calls. Validate the whole selection before dispatch. Link eligible tasks to this assignment and worker. Leave unrelated work alone.         |
| Ordinary `message`                                                | Preserve questions, corrections and supplementary instructions. No implicit assignment, acceptance or reopening. A supplement does not erase the current assignment.                                                  |
| `finish_task(summary)`                                            | Inherit the unambiguous delivered assignment. Default to its outstanding scope. Permit a subset. Resolve ambiguity before sending and return actionable candidates. Move only covered, still-matching work to review. |
| `manage_session(accept)`                                          | Accept the selected items of a specific report. Omitted items remain pending. Acceptance alone neither contacts the worker nor closes an issue nor archives a session.                                                |
| `manage_session(rework)`                                          | Name the report and supply a reason. Return only the selected items to the originating worker, optionally citing another report as evidence. The new input links back to the reviewed report.                         |

For review, default to the report being answered only when its identity is unambiguous. Otherwise require `report_id`. Omitting the subset acts on the remaining eligible items of that report. Reject a stale or conflicting selection before any mutation. An old verdict cannot complete a newer attempt, even after removal and reuse of the same task label.

Only an unsettled assignment input or a linked rework continuation supplies the default scope. An ordinary supplement arriving before that assignment is delivered leaves its active scope intact; once delivered, a subsequent unbound question settles that input alone, even if another task on the board is still marked in progress. Do not infer assignment from an already-settled report or backfill bindings from prose. A blocked investigation or a refuted hypothesis can be a useful delivery. Neither proves the objective complete. Keep `report_progress` for actionable blockers and preserve the distinction between reporting progress and answering a Lead request.

## Evidence and context

An example uses symbolic report IDs. The Lead sends report R1 for verification via `inspect_report_id`. The reviewer returns report R2 with a counterexample. The Lead requests rework on R1 citing `evidence_report_id` R2. The reviewer receives the original claim and validation criterion. The author receives the original counterexample. Neither needs the other session's full transcript. Internal subagent checks stay inside the owning session.

- Bind each reference to a permitted project, source workspace and durable message or report identity. Recheck access and membership when resolving it. Preserve isolated worker restrictions, unreported sessions and read-only Asides. Evidence cannot delegate new authority.
- Preserve the exact submitted text. Include it inline when small. Otherwise provide a marked excerpt and a stable, paged route to the full source. A report can refer to a separate artifact. A branch, HEAD and dirty flag cannot identify uncommitted bytes. Identify the actual reviewed artifact or state that its version is unverified.
- Give a fresh assignee the goal, applicable decisions, assignment, linked issues, reason for this turn and explicit source references. Include versioned Note references only when linked. If a Note has changed, distinguish its current contents from the reviewed version.
- On continuation, send the current action and new evidence with relevant changes. Reuse only a known delivered baseline. On clear, uncertain delivery, compaction or missing baseline, rebuild bounded current context from permitted records. Avoid a second per-agent transcript or a background summarizer. Do not replay an uncertain action.
- If a required source is missing or ambiguous, identify it to the caller before commissioning a review. Do not substitute the most recent answer from that worker. Lead instructions may omit background only when YAAT actually supplies it. Free-form tasks still need their own scope and constraints.

## Persistence and recovery

Keep current task state and assignment/report pointers on the objective. Issue ownership describes responsibility and has no dispatch side effect. Changing an owner never starts a model. Use explicit links on persisted messages for dispatch and rework. Preserve a durable verdict on the reviewed evidence even for silent acceptance. The history index may accelerate lookup and must be disposable.

The [report journal](../service/src/project/report-journal.ts) deduplicates calls and records pending board effects. Its settled entries discard the payload and frozen plan. [Lead recovery](../service/src/project/lead-recovery.ts) can deliver a batch without an individual Lead message for every report. A worker ID alone identifies no particular submission.

For new linked reports, retain a verified source locator through journal compaction. Use the exact Lead receipt where available. For a batch, persist per-report identity and original text with the durable recovery message or an equivalent verified source before discarding the only copy. A search hit, rendered tool preview or session name is insufficient. History deletion can make a reference unavailable.

Today [ProjectManager](../service/src/project/manager.ts) serializes starts through the [project lock](../service/src/project/commit-lock.ts) but dispatches ordinary messages directly. Route assignment changes, rework and verdicts through the serialized writer. Recheck membership, current targets and permission at commit. Keep the pending-dialog check before dispatch.

Resolve retries by call identity before choosing a target. Persist the resolved report and subset with the action before applying effects. A retry after R1 must not select R2 just because R2 is now the sole pending report. A fresh call without a verifiable link needs an explicit target.

File replacement and history commits have separate crash boundaries. Extend the frozen report plan with the selected assignment and report IDs. Apply effects only while those pointers still match. Reconcile interrupted actions by durable identity, including a verdict saved before the task update. Distinguish queued, delivered, rejected and unknown delivery. Preserve user cancellation. No automatic retry after an uncertain write.

Reject invalid explicit IDs before journaling a new call. If the target disappeared during work, preserve the report and identify the skipped board update. Acknowledge an already recorded submission even if its board write failed. Tell the caller to correct the board separately. Keep report receipt distinct from Lead acceptance.

## User control and Board

Keep user messages attributed to their original recipients. Supply bounded references to relevant corrections throughout the assignment, including earlier constraints when the last message is only sign-off. After direct user critique or rework, wait for explicit sign-off, a request to report back, or a later Lead follow-up within its scope. Keep pending questions, user attention and pending Lead review distinct. Only clear cues for the inputs actually answered. Preserve attention on later user turns across restart.

Extend the existing Objective card and detail pane. Show assigned sessions, work in review and the latest evidenced handoff. Expand issue history on demand and link to the source. Keep the dependency graph about objectives. A busy session alone does not show which task it is executing. Missing history must be visible as such. No new default context sharing, timer or per-project workflow database is required. A Lead-bound review loop is supported when explicitly attached at dispatch (`review_session_id`, `review_mode`, `max_rounds`): the host acts as Lead's proxy over `report-journal.ts` (`held_for_review`), routes author deliveries and bounded rework directly under a hard round cap, auto-accepts on `pass` with a wake digest (integration/merge stays with Lead and the user), and permanently cancels back to ordinary Lead review on user, Lead or author `report_progress` intervention. This mechanism guards against hallucination, anchoring and state drift under benign worker agents rather than adversarial actors.

## Acceptance scenarios

- Delegate three tasks once. Accept two and return the third with evidence. Unmentioned items stay unchanged. A delayed verdict on the old report cannot accept the revision.
- Reuse the worker for a new task, then ask an unrelated question. The answer leaves the new task in progress and the previous delivery closed. A user can interrupt, revise a constraint and release the work without repeating it to the Lead.
- Give a separate reviewer an exact, identifiable report. Return its failure evidence to the author. Check the actual content each recipient receives and the exclusion of unrelated chat.
- Simulate an invalid ID, a deleted objective, a lost acknowledgement and a restart between writes. Check persisted effects and recipient messages for missing, duplicate or misapplied work.
- Recover several reports in one outage batch. After journal compaction, archive and index rebuild, resolve each source independently. A deleted source yields an explicit unavailable result.
- Verify that normal chat, isolated work, Stop, direct user follow-ups and progress notices keep their existing behavior. Live and reconnected clients must agree on work status and source links.
