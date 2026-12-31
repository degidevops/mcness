import { defineTask, type JsonObject } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { deployCandidate, getPiAgentRoot } from "../../builder/enforce/deploy.ts";
import {
  PublishStateDoc,
  mergePublishEntry,
  readPublishState,
  toJsonValue,
} from "../docs.ts";
import { proposalFromJson } from "../proposal-json.ts";

export interface DeployTaskDeps {
  root?: string;
  piAgentRoot?: string;
}

export interface DeployTaskInput extends JsonObject {
  proposal: JsonValue;
  root?: string;
  piAgentRoot?: string;
}

export interface DeployTaskState {
  phase: "deploy";
}

export interface DeployTaskResult {
  deployed: boolean;
  patch_id: string;
  deployed_artifacts: number;
  notification_file?: string;
  reasons: string[];
}

export function createDeployTask(deps: DeployTaskDeps = {}) {
  return defineTask<DeployTaskInput, DeployTaskState, DeployTaskResult>({
    name: "mcness.deploy",
    version: 1,
    initial: () => ({ phase: "deploy" }),
    phases: {
      deploy: async (task, runtime, context) => {
        const proposal = proposalFromJson(task.input.proposal);
        if (!proposal) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: { deployed: false, patch_id: "", deployed_artifacts: 0, reasons: ["Invalid proposal payload"] },
              },
            }),
            context,
          );
          return;
        }
        const root = task.input.root ?? deps.root ?? process.cwd();
        const entry = readPublishState(await runtime.snapshot(PublishStateDoc, context))[proposal.id];
        if (!entry?.dstack_merge_sha || entry.stage !== "published") {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  deployed: false,
                  patch_id: proposal.id,
                  deployed_artifacts: 0,
                  reasons: ["Patch has not been published and merged in both repositories"],
                },
              },
            }),
            context,
          );
          return;
        }
        if (entry.deployed === true) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  deployed: true,
                  patch_id: proposal.id,
                  deployed_artifacts: entry.deployed_artifacts ?? 0,
                  reasons: [],
                },
              },
            }),
            context,
          );
          return;
        }

        const piAgentRoot = task.input.piAgentRoot ?? deps.piAgentRoot ?? getPiAgentRoot();
        const deployed = deployCandidate(proposal, piAgentRoot, root, true, { mirrorDstack: true });
        if (!deployed.deployed) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: {
                  deployed: false,
                  patch_id: proposal.id,
                  deployed_artifacts: 0,
                  reasons: deployed.reasons.length > 0 ? deployed.reasons : ["Runtime deploy failed"],
                },
              },
            }),
            context,
          );
          return;
        }
        const nowIso = new Date(runtime.now()).toISOString();
        const artifactCount = deployed.deployed_artifacts.length;
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(PublishStateDoc);
          const entries = readPublishState(doc);
          const current = entries[proposal.id];
          if (!current) return undefined;
          const next = mergePublishEntry(
            current,
            { deployed: true, deployed_artifacts: artifactCount, stage: "deployed" },
            nowIso,
          );
          doc.entries = toJsonValue({ ...entries, [proposal.id]: next });
          return {
            status: "terminal",
            outcome: {
              status: "completed",
              result: {
                deployed: true,
                patch_id: proposal.id,
                deployed_artifacts: artifactCount,
                ...(deployed.notification_file ? { notification_file: deployed.notification_file } : {}),
                reasons: [],
              },
            },
          };
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", reason: "deploy aborted" } }),
        context,
      );
    },
  });
}
