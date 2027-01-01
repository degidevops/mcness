import { spawn } from "node:child_process";
import type { AgentInvokeRequest, AgentInvokeResult, AgentInvoker } from "../../core/adapters/contract.ts";

export interface PiInvokerOptions {
  bin?: string;
  extensions?: string[];
  defaultTimeoutMs?: number;
}

export function buildPiInvokeArgs(request: AgentInvokeRequest, extensions: string[] = []): string[] {
  const args = ["-p", "--no-extensions", "--no-session"];
  if (request.model) args.push("--model", request.model);
  for (const extension of extensions) args.push("--extension", extension);
  const system = request.systemPrompt.trim();
  args.push(system ? `${system}\n\n${request.prompt}` : request.prompt);
  return args;
}

export function createPiInvoker(options: PiInvokerOptions = {}): AgentInvoker {
  const bin = options.bin ?? "pi";
  const extensions = options.extensions ?? [];
  return {
    name: "pi-cli",
    invoke(request: AgentInvokeRequest): Promise<AgentInvokeResult> {
      const timeoutMs = request.timeoutMs ?? options.defaultTimeoutMs ?? 120_000;
      return new Promise((resolve) => {
        const child = spawn(bin, buildPiInvokeArgs(request, extensions), {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let settled = false;
        const finish = (result: AgentInvokeResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          request.signal?.removeEventListener("abort", onAbort);
          resolve(result);
        };
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          finish({ ok: false, text: stdout, error: `pi timed out after ${timeoutMs}ms` });
        }, timeoutMs);
        const onAbort = (): void => {
          child.kill("SIGKILL");
          finish({ ok: false, text: stdout, error: "aborted" });
        };
        request.signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on("error", (error) => finish({ ok: false, text: stdout, error: error.message }));
        child.on("close", (code) => {
          if (code === 0) finish({ ok: true, text: stdout.trim() });
          else finish({ ok: false, text: stdout, error: stderr.trim() || `pi exited with ${code}` });
        });
      });
    },
  };
}
