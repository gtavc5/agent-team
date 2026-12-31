## 1 system done
  text "🤖 **A** joined the team"
## 2 user done
  text "fault-step:stream-abort"
## 3 agent done ctx <observed>/100000
  text "*\\[interrupted\\]*"
## 4 user done
  text "fault-step:workflow-abort"
## 5 agent done ctx <observed>/100000
  text "*\\[interrupted\\]*"
  tool subagent "**subagent** ```json { \"async\": false, \"tasks\": [ { \"agent\": \"pi-e2e-child\", \"task\": \"nested-hold\", …" → error "Run fan-out: 2/64 used, 62 remaining Workflow failed: This operation was aborted…" <elapsed>ms
  card pi-e2e-child stopped <elapsed>ms "nested-hold"
    summary "Stopped with the parent turn (user Stop)."
  card pi-e2e-child stopped <elapsed>ms "nested-hold"
    summary "Stopped with the parent turn (user Stop)."
## 6 user done
  text "fault-step:workflow-reject"
## 7 agent done ctx <observed>/100000
  text "Workflow rejection handled."
  tool subagent "**subagent** ```json { \"async\": false, \"tasks\": [ { \"agent\": \"pi-e2e-child\", \"task\": \"nested-reject\"…" → error "Run fan-out: 2/64 used, 62 remaining Workflow failed: Error: tasks failed" <elapsed>ms
  card pi-e2e-child rejected <elapsed>ms "nested-reject"
    summary "Acceptance rejected: Required criterion 'criterion-1' was reported as not-satisfied."
  card pi-e2e-child rejected <elapsed>ms "nested-reject"
    summary "Acceptance rejected: Required criterion 'criterion-1' was reported as not-satisfied."
## 8 user done
  text "fault-step:foreground-timeout"
## 9 agent done ctx <observed>/100000
  text "Foreground timeout handled."
  tool subagent "**subagent** ```json { \"agent\": \"pi-e2e-child\", \"async\": false, \"label\": \"pi-e2e-timeout-child\", \"ta…" → error "Run fan-out: 1/64 used, 63 remaining Subagent timed out after 2500ms. Output: Su…" <elapsed>ms
  card pi-e2e-child failed <elapsed>ms "nested-timeout"
    tool hold_fixture "**hold_fixture**" → (pending)
    summary "Run fan-out: 1/64 used, 63 remaining Subagent timed out after 2500ms. Output: Subagent timed out aft…"
