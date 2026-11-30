export type DispatchCapabilityId = "chat" | "review" | "repo_delivery" | "sse_log";
export type ExternalCapabilityId = "pull_request" | "live_logs" | "deploy_prod";
export type CapabilityId = DispatchCapabilityId | ExternalCapabilityId;
export type CapabilityStatus = "ready" | "needs_setup" | "conditional" | "unavailable";
export type CapabilitySettingsSection = "assistant" | "folders" | "connections";

export interface CapabilityEntry {
  id: CapabilityId;
  label: string;
  status: CapabilityStatus;
  detail: string;
  settingsSection?: CapabilitySettingsSection;
}

export interface CapabilitySnapshot {
  executorId: string;
  readyExecutorIds: string[];
  actions: CapabilityEntry[];
  gitWorkspaces: Array<{
    id: string;
    name: string;
    pullRequestPolicy: "allow" | "auto_grant" | "needs_human" | "deny";
  }>;
  knowledgeCount: number;
  enabledSkillCount: number;
  connections: Array<{
    id: string;
    name: string;
    kind: string;
    state: "native_auth" | "credentials_present" | "credentials_missing" | "context_only" | "unsupported";
  }>;
}
