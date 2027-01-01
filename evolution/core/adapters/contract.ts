export interface SessionAdapter {
  readonly name: string;
  listSessionFiles(): string[];
}

export interface AgentInvokeRequest {
  systemPrompt: string;
  prompt: string;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AgentInvokeResult {
  ok: boolean;
  text: string;
  error?: string;
}

export interface AgentInvoker {
  readonly name: string;
  invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult>;
}

export interface ArtifactDescriptor {
  kind: "skill" | "extension" | "agent";
  name: string;
  path: string;
}

export interface ArtifactAdapter {
  readonly name: string;
  listArtifacts(): ArtifactDescriptor[];
}

export interface HarnessAdapter {
  readonly name: string;
  readonly sessions: SessionAdapter;
  readonly artifacts?: ArtifactAdapter;
  readonly invoker?: AgentInvoker;
}
