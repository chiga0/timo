import { execFile } from "node:child_process";
import type { SettingsStore } from "../settings.js";
import type { OutboxCategory, OutboxUrgency } from "./message-outbox.js";

export interface ExternalNotificationPayload {
  title: string;
  body: string;
  category: OutboxCategory | "human_attention";
  urgency: OutboxUrgency;
  taskId?: string | null;
  sentAt: string;
}

export interface NotificationChannel {
  readonly id: string;
  readonly name: string;
  isEnabled(): boolean;
  send(payload: ExternalNotificationPayload): Promise<void>;
}

export interface ChannelTestResult {
  id: string;
  name: string;
  enabled: boolean;
  ok: boolean;
  error?: string;
}

type FetchLike = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;
type ExecFileLike = (
  file: string,
  args: string[],
  options: { timeout: number },
  cb: (error: Error | null) => void,
) => void;

/**
 * Sends proactive updates, digests, and urgent attention alerts to a user-configured
 * HTTP/HTTPS webhook endpoint. Reads settings dynamically so changes take effect immediately.
 */
export class WebhookNotificationChannel implements NotificationChannel {
  readonly id = "webhook";
  readonly name = "Webhook 推送";
  private readonly fetchFn: FetchLike;

  constructor(
    private readonly settingsStore: Pick<SettingsStore, "load">,
    options: { fetchFn?: FetchLike } = {},
  ) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  }

  private resolveUrl(): string | null {
    const raw = this.settingsStore.load().notifications?.webhookUrl?.trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
    } catch {
      return null;
    }
  }

  isEnabled(): boolean {
    return this.resolveUrl() !== null;
  }

  async send(payload: ExternalNotificationPayload): Promise<void> {
    const url = this.resolveUrl();
    if (!url) return;
    const response = await this.fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "timo",
        title: payload.title,
        body: payload.body,
        category: payload.category,
        urgency: payload.urgency,
        taskId: payload.taskId ?? null,
        sentAt: payload.sentAt,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      throw new Error(`webhook responded with HTTP ${response.status}`);
    }
  }
}

/**
 * Sends native macOS Notification Center alerts via `osascript` using argv parameter
 * passing (no shell interpolation). No-ops cleanly on unsupported platforms.
 */
export class DesktopNotificationChannel implements NotificationChannel {
  readonly id = "desktop";
  readonly name = "桌面系统通知";
  private readonly execFileFn: ExecFileLike;
  private readonly platform: string;

  constructor(
    private readonly settingsStore: Pick<SettingsStore, "load">,
    options: { execFileFn?: ExecFileLike; platform?: string } = {},
  ) {
    this.execFileFn =
      options.execFileFn ??
      ((file, args, opts, cb) => {
        execFile(file, args, opts, (err) => cb(err));
      });
    this.platform = options.platform ?? process.platform;
  }

  isEnabled(): boolean {
    return this.platform === "darwin" && this.settingsStore.load().notifications?.desktopEnabled === true;
  }

  async send(payload: ExternalNotificationPayload): Promise<void> {
    if (!this.isEnabled()) return;
    const title = payload.title.replace(/[\r\n]+/g, " ").trim().slice(0, 80) || "Timo";
    const body = payload.body.replace(/[\r\n]+/g, " ").trim().slice(0, 180) || title;
    const script = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";
    await new Promise<void>((resolve, reject) => {
      this.execFileFn("osascript", ["-e", script, "--", title, body], { timeout: 3_000 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

/**
 * Non-blocking fan-out hub across registered external notification channels.
 * Delivery failures are isolated and reported via `onError` so local chat never fails.
 */
export class NotificationChannelHub {
  constructor(
    private readonly channels: NotificationChannel[],
    private readonly onError?: (error: unknown) => void,
  ) {}

  async dispatch(payload: ExternalNotificationPayload): Promise<void> {
    const active = this.channels.filter((ch) => ch.isEnabled());
    if (active.length === 0) return;
    const results = await Promise.allSettled(active.map((ch) => ch.send(payload)));
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      if (r.status === "rejected") {
        this.onError?.(new Error(`${active[i]!.id} notification failed: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`));
      }
    }
  }

  async testAll(): Promise<ChannelTestResult[]> {
    const now = new Date().toISOString();
    const sample: ExternalNotificationPayload = {
      title: "Timo 通知测试",
      body: "这是一条测试通知，说明外部通知通道配置正常。",
      category: "proactive_update",
      urgency: "normal",
      sentAt: now,
    };
    const results: ChannelTestResult[] = [];
    for (const ch of this.channels) {
      if (!ch.isEnabled()) {
        results.push({ id: ch.id, name: ch.name, enabled: false, ok: false });
        continue;
      }
      try {
        await ch.send(sample);
        results.push({ id: ch.id, name: ch.name, enabled: true, ok: true });
      } catch (error) {
        results.push({
          id: ch.id,
          name: ch.name,
          enabled: true,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return results;
  }
}
