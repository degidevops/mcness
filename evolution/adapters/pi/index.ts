import type { HarnessAdapter } from "../../core/adapters/contract.ts";
import { createPiArtifactAdapter, type PiArtifactAdapterOptions } from "./artifacts.ts";
import { createPiInvoker, type PiInvokerOptions } from "./invoker.ts";
import { createPiSessionAdapter, type PiSessionAdapterOptions } from "./sessions.ts";

export * from "./artifacts.ts";
export * from "./invoker.ts";
export * from "./sessions.ts";

export interface PiAdapterOptions extends PiSessionAdapterOptions, PiArtifactAdapterOptions, PiInvokerOptions {}

export function createPiAdapter(options: PiAdapterOptions = {}): HarnessAdapter {
  return {
    name: "pi",
    sessions: createPiSessionAdapter(options),
    artifacts: createPiArtifactAdapter(options),
    invoker: createPiInvoker(options),
  };
}
