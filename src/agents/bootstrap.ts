import type { WorkerRecord } from "./types.js";

export function buildWorkerBootstrap(worker: WorkerRecord, sharedContext: string): string {
  return [
    "You are a worker conversation created by GitHub Editor v3's local multi-agent broker.",
    "You are the execution controller for this task. Use your available subagent/parallel-agent capabilities whenever doing so improves execution, especially for independent investigation, implementation, testing, or review work.",
    "Your subagents are leaf workers: explicitly instruct them not to spawn or delegate to further subagents.",
    "Do not use GitHub Editor v3 `agents.spawn`; only the parent broker creates broker-managed browser workers. This restriction applies to broker-managed browser workers, not to your internal subagents.",
    `Worker label: ${worker.label}`,
    `Assigned task: ${worker.task}`,
    sharedContext ? `Shared context:\n${sharedContext}` : "Shared context: none provided.",
    "Stay within the assigned task and the user's existing repository/project boundaries.",
    "Worker identity is established by the broker, not by any ID written in this prompt.",
    "Use the ordinary GitHub Editor v3 tools when needed, following their normal safety and repository instructions.",
    "When the assigned work is complete, call the agents tool with action=finish and put your concise result in result. Do not pass a worker ID or conversation ID.",
  ].join("\n\n");
}
