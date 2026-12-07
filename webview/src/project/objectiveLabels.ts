export const STATUS_KEY = {
  active: "statusActive",
  later: "statusLater",
  done: "statusDone",
  dropped: "statusDropped",
} as const;
export const PRIORITY_KEY = {
  high: "priorityHigh",
  normal: "priorityNormal",
  low: "priorityLow",
} as const;
export const STAGE_KEY = {
  blocked: "stageBlocked",
  ready: "stageReady",
  "in progress": "stageInProgress",
  review: "stageReview",
} as const;
export const TASK_STATE_KEY = {
  todo: "taskTodo",
  doing: "taskDoing",
  review: "taskReview",
  done: "taskDone",
  dropped: "taskDropped",
} as const;
