export type SwarmTaskStatus =
  | "pending"
  | "ready"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "aborted";

export interface SwarmTaskSpec {
  id: string;
  subject: string;
  description: string;
  role?: string;
  deps: string[];
  files: string[];
  planRequired?: boolean;
}

export interface SwarmTaskState {
  id: string;
  status: SwarmTaskStatus;
  attempts: number;
  error?: string;
}

export interface SwarmGraph {
  tasks: Record<string, SwarmTaskSpec>;
  states: Record<string, SwarmTaskState>;
}

export class SwarmGraphError extends Error {}

export function validateTaskSpecs(specs: SwarmTaskSpec[]): void {
  const ids = new Set<string>();
  for (const spec of specs) {
    if (!spec.id || ids.has(spec.id)) throw new SwarmGraphError(`duplicate or empty task id: ${spec.id}`);
    if (!spec.subject.trim()) throw new SwarmGraphError(`task ${spec.id} requires a subject`);
    ids.add(spec.id);
  }
  for (const spec of specs) {
    for (const dep of spec.deps) {
      if (!ids.has(dep)) throw new SwarmGraphError(`task ${spec.id} depends on unknown task ${dep}`);
      if (dep === spec.id) throw new SwarmGraphError(`task ${spec.id} cannot depend on itself`);
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(specs.map((spec) => [spec.id, spec]));
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new SwarmGraphError(`dependency cycle includes ${id}`);
    visiting.add(id);
    for (const dep of byId.get(id)?.deps ?? []) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const spec of specs) visit(spec.id);
}

export function createGraph(specs: SwarmTaskSpec[]): SwarmGraph {
  validateTaskSpecs(specs);
  const tasks: Record<string, SwarmTaskSpec> = {};
  const states: Record<string, SwarmTaskState> = {};
  for (const spec of specs) {
    tasks[spec.id] = { ...spec, deps: [...spec.deps], files: [...spec.files] };
    states[spec.id] = { id: spec.id, status: "pending", attempts: 0 };
  }
  return refreshReady({ tasks, states });
}

export function refreshReady(graph: SwarmGraph): SwarmGraph {
  const states: Record<string, SwarmTaskState> = { ...graph.states };
  for (const task of Object.values(graph.tasks)) {
    const state = states[task.id];
    if (!state || state.status !== "pending") continue;
    const depsDone = task.deps.every((dep) => states[dep]?.status === "completed");
    const depFailed = task.deps.some((dep) => {
      const status = states[dep]?.status;
      return status === "failed" || status === "blocked" || status === "aborted";
    });
    states[task.id] = { ...state, status: depFailed ? "blocked" : depsDone ? "ready" : "pending" };
  }
  return { tasks: graph.tasks, states };
}

export function readyTasks(graph: SwarmGraph): SwarmTaskSpec[] {
  return Object.values(graph.tasks)
    .filter((task) => graph.states[task.id]?.status === "ready")
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function startTask(graph: SwarmGraph, id: string): SwarmGraph {
  const state = graph.states[id];
  if (!state || state.status !== "ready") {
    throw new SwarmGraphError(`task ${id} is not ready`);
  }
  return {
    tasks: graph.tasks,
    states: { ...graph.states, [id]: { ...state, status: "running", attempts: state.attempts + 1 } },
  };
}

export function finishTask(
  graph: SwarmGraph,
  id: string,
  outcome: { status: "completed" | "failed" | "blocked" | "aborted"; error?: string }
): SwarmGraph {
  const state = graph.states[id];
  if (!state || state.status !== "running") {
    throw new SwarmGraphError(`task ${id} is not running`);
  }
  const next: SwarmGraph = {
    tasks: graph.tasks,
    states: {
      ...graph.states,
      [id]: { ...state, status: outcome.status, ...(outcome.error ? { error: outcome.error } : {}) },
    },
  };
  return refreshReady(next);
}

export function retryTask(graph: SwarmGraph, id: string): SwarmGraph {
  const state = graph.states[id];
  if (!state || (state.status !== "failed" && state.status !== "blocked" && state.status !== "aborted")) {
    throw new SwarmGraphError(`task ${id} cannot be retried from ${state?.status ?? "missing"}`);
  }
  const next: SwarmGraph = {
    tasks: graph.tasks,
    states: { ...graph.states, [id]: { id, status: "pending", attempts: state.attempts } },
  };
  return refreshReady(next);
}
