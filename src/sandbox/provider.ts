import type { ExecutorDescriptor, ExecutorRegistry } from "../adapters/execution.js";

export type SandboxKind = "local" | "cloud";

export interface SandboxHealth {
  providerId: string;
  kind: SandboxKind;
  name: string;
  online: boolean;
  available: boolean;
  labels: string[];
  executors: string[];
  activeRuns: number;
  maxConcurrency: number;
  lastCheckedAt: string;
  reason?: string;
}

export interface SandboxRouteRequest {
  executorId: string;
  preferredProviderId?: string;
  requiredLabels?: string[];
}

/**
 * Pluggable execution sandbox abstraction (local host vs cloud container/VM).
 * Decouples task scheduling and health-checking from the local machine so
 * future cloud worker providers can register and receive dispatched runs.
 */
export interface SandboxProvider {
  readonly id: string;
  readonly kind: SandboxKind;
  readonly name: string;
  readonly labels: string[];
  readonly maxConcurrency: number;

  probe(): Promise<SandboxHealth>;
  supportsExecutor(executorId: string): boolean;
  currentHealth(): SandboxHealth;
}

export class LocalSandboxProvider implements SandboxProvider {
  readonly id = "local-host";
  readonly kind: SandboxKind = "local";
  readonly name = "本机工作环境";
  readonly labels = ["local", process.platform];
  readonly maxConcurrency: number;
  private cachedExecutors: ExecutorDescriptor[] = [];
  private lastCheckedAt = new Date().toISOString();

  constructor(
    private readonly executors: ExecutorRegistry,
    options: { maxConcurrency?: number; activeCount?: () => number } = {},
  ) {
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
    this.activeCount = options.activeCount ?? (() => 0);
  }

  private readonly activeCount: () => number;

  async probe(): Promise<SandboxHealth> {
    this.cachedExecutors = await this.executors.probeAll();
    this.lastCheckedAt = new Date().toISOString();
    return this.currentHealth();
  }

  supportsExecutor(executorId: string): boolean {
    const known = this.cachedExecutors.length > 0 ? this.cachedExecutors : this.executors.snapshot();
    const match = known.find((e) => e.id === executorId);
    return Boolean(match?.available);
  }

  currentHealth(): SandboxHealth {
    const known = this.cachedExecutors.length > 0 ? this.cachedExecutors : this.executors.snapshot();
    const ready = known.filter((e) => e.available).map((e) => e.id);
    return {
      providerId: this.id,
      kind: this.kind,
      name: this.name,
      online: true,
      available: ready.length > 0,
      labels: [...this.labels],
      executors: ready,
      activeRuns: this.activeCount(),
      maxConcurrency: this.maxConcurrency,
      lastCheckedAt: this.lastCheckedAt,
      ...(ready.length === 0 ? { reason: "本机暂无已就绪的 CLI 代理" } : {}),
    };
  }
}

/**
 * Registry and availability-aware router over local and cloud sandbox providers.
 */
export class SandboxPool {
  private readonly providers = new Map<string, SandboxProvider>();

  register(provider: SandboxProvider): void {
    this.providers.set(provider.id, provider);
  }

  unregister(providerId: string): boolean {
    return this.providers.delete(providerId);
  }

  get(providerId: string): SandboxProvider | undefined {
    return this.providers.get(providerId);
  }

  async probeAll(): Promise<SandboxHealth[]> {
    const results: SandboxHealth[] = [];
    for (const provider of this.providers.values()) {
      results.push(await provider.probe());
    }
    return results;
  }

  snapshot(): SandboxHealth[] {
    return [...this.providers.values()].map((provider) => provider.currentHealth());
  }

  select(request: SandboxRouteRequest): SandboxProvider | null {
    const required = request.requiredLabels ?? [];
    const matches = (provider: SandboxProvider): boolean => {
      const h = provider.currentHealth();
      if (!h.online || !h.available) return false;
      if (h.activeRuns >= h.maxConcurrency) return false;
      if (!provider.supportsExecutor(request.executorId)) return false;
      if (required.length > 0 && !required.every((label) => h.labels.includes(label))) return false;
      return true;
    };

    if (request.preferredProviderId) {
      const preferred = this.providers.get(request.preferredProviderId);
      if (preferred && matches(preferred)) return preferred;
    }

    const candidates = [...this.providers.values()].filter(matches);
    if (candidates.length === 0) return null;

    // Prefer local host by default unless caller explicitly requested cloud labels.
    if (!required.includes("cloud")) {
      const local = candidates.find((p) => p.kind === "local");
      if (local) return local;
    }
    return candidates[0] ?? null;
  }
}
