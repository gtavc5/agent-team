## 1 system done
  text "🤖 **A** joined the team"
## 2 user done
  text "launch-abort"
## 3 agent done ctx <observed>/100000
  text "*\\[interrupted\\]*"
  tool subagent "**subagent** ```json { \"tasks\": [ { \"agent\": \"pi-e2e-child\", \"task\": \"nested-probe\", \"model\": \"pi-e2…" → error "Run fan-out: 2/64 used, 62 remaining Workflow failed: This operation was aborted" <elapsed>ms
  card pi-e2e-child stopped <elapsed>ms "nested-probe"
    summary "Stopped with the parent turn (user Stop)."
  card pi-e2e-child stopped <elapsed>ms "nested-probe"
    summary "Stopped with the parent turn (user Stop)."
