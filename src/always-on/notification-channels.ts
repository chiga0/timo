import { execFile } from "node:child_process";
import type { SettingsStore, WebhookFormat } from "../settings.js";
import type { Database } from "../store/database.js";
import { newId, toIso } from "../util.js";
import type { OutboxCategory, OutboxUrgency } from "./message-outbox.js";

export interface ExternalNotificationPayload {
  /** Stable idempotency key (e.g. `outbox:<id>` or `event:<id>`) to avoid duplicate external sends. */
  deliveryKey?: string;
  outboxId?: string | null;
  title: string;
  body: string;
  category: OutboxCategory | "human_attention";
  urgency: OutboxUrgency;
  taskId?: string | null;
  sentAt: string;
}

export interface NotificationDeliveryRecord {
  deliveryId: string;
  outboxId: string | null;
  channelId: string;
  title: string;
  category: string;
  urgency: string;
  taskId: string | null;
  status: "pending" | "sent" | "failed";
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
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

interface DeliveryRow {
  delivery_id: string;
  outbox_id: string | null;
  channel_id: string;
  title: string;
  category: string;
  urgency: string;
  task_id: string | null;
  status: "pending" | "sent" | "failed";
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function toDeliveryRecord(row: DeliveryRow): NotificationDeliveryRecord {
  return {
    deliveryId: row.delivery_id,
    outboxId: row.outbox_id,
    channelId: row.channel_id,
    title: row.title,
    category: row.category,
    urgency: row.urgency,
    taskId: row.task_id,
    status: row.status,
    attempts: Number(row.attempts),
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class NotificationDeliveryStore {
  constructor(private readonly db: Database) {}

  get(deliveryId: string): NotificationDeliveryRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM notification_deliveries WHERE delivery_id = ?")
      .get(deliveryId) as DeliveryRow | undefined;
    return row ? toDeliveryRecord(row) : undefined;
  }

  list(limit = 50): NotificationDeliveryRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM notification_deliveries ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as unknown as DeliveryRow[];
    return rows.map(toDeliveryRecord);
  }

  listRetryable(maxAttempts = 3, limit = 20): NotificationDeliveryRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM notification_deliveries WHERE status = 'failed' AND attempts < ? ORDER BY updated_at ASC LIMIT ?")
      .all(maxAttempts, limit) as unknown as DeliveryRow[];
    return rows.map(toDeliveryRecord);
  }

  recordAttempt(input: {
    deliveryId: string;
    outboxId?: string | null;
    channelId: string;
    title: string;
    category: string;
    urgency: string;
    taskId?: string | null;
    now?: string;
  }): NotificationDeliveryRecord {
    const now = input.now ?? toIso(new Date());
    const existing = this.get(input.deliveryId);
    if (existing) {
      this.db
        .prepare("UPDATE notification_deliveries SET attempts = attempts + 1, status = 'pending', updated_at = ? WHERE delivery_id = ?")
        .run(now, input.deliveryId);
      return this.get(input.deliveryId)!;
    }
    this.db
      .prepare(
        `INSERT INTO notification_deliveries (
           delivery_id, outbox_id, channel_id, title, category, urgency, task_id, status, attempts, last_error, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 1, NULL, ?, ?)`,
      )
      .run(
        input.deliveryId,
        input.outboxId ?? null,
        input.channelId,
        input.title,
        input.category,
        input.urgency,
        input.taskId ?? null,
        now,
        now,
      );
    return this.get(input.deliveryId)!;
  }

  markSent(deliveryId: string, now = toIso(new Date())): void {
    this.db
      .prepare("UPDATE notification_deliveries SET status = 'sent', last_error = NULL, updated_at = ? WHERE delivery_id = ?")
      .run(now, deliveryId);
  }

  markFailed(deliveryId: string, error: string, now = toIso(new Date())): void {
    this.db
      .prepare("UPDATE notification_deliveries SET status = 'failed', last_error = ?, updated_at = ? WHERE delivery_id = ?")
      .run(error.slice(0, 500), now, deliveryId);
  }
}

type FetchLike = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;
type ExecFileLike = (
  file: string,
  args: string[],
  options: { timeout: number },
  cb: (error: Error | null) => void,
) => void;

export function formatWebhookBody(
  format: WebhookFormat,
  payload: ExternalNotificationPayload,
  publicUrl?: string,
): Record<string, unknown> {
  const viewUrl = publicUrl ? `${publicUrl.replace(/\/+$/, "")}${payload.taskId ? `/#/tasks/${encodeURIComponent(payload.taskId)}` : ""}` : undefined;
  const textWithLink = viewUrl ? `${payload.title}\n\n${payload.body}\n\n查看详情：${viewUrl}` : `${payload.title}\n\n${payload.body}`;

  if (format === "feishu") {
    return {
      msg_type: "text",
      content: { text: textWithLink },
    };
  }
  if (format === "dingtalk") {
    return {
      msgtype: "markdown",
      markdown: {
        title: payload.title,
        text: viewUrl ? `### ${payload.title}\n\n${payload.body}\n\n[在 Timo 中查看](${viewUrl})` : `### ${payload.title}\n\n${payload.body}`,
      },
    };
  }
  if (format === "slack") {
    return {
      text: textWithLink,
    };
  }
  return {
    source: "timo",
    title: payload.title,
    body: payload.body,
    category: payload.category,
    urgency: payload.urgency,
    taskId: payload.taskId ?? null,
    ...(viewUrl ? { viewUrl } : {}),
    sentAt: payload.sentAt,
  };
}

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
    const notif = this.settingsStore.load().notifications;
    const format: WebhookFormat = notif?.webhookFormat ?? "generic";
    const body = formatWebhookBody(format, payload, notif?.timoPublicUrl);
    const response = await this.fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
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
 * Records per-channel receipts in `NotificationDeliveryStore` when configured,
 * making retries idempotent and isolated from local chat delivery.
 */
export class NotificationChannelHub {
  constructor(
    private readonly channels: NotificationChannel[],
    private readonly onError?: (error: unknown) => void,
    private readonly deliveryStore?: NotificationDeliveryStore,
  ) {}

  async dispatch(payload: ExternalNotificationPayload): Promise<void> {
    const active = this.channels.filter((ch) => ch.isEnabled());
    if (active.length === 0) return;

    await Promise.allSettled(
      active.map(async (ch) => {
        const deliveryId = payload.deliveryKey ? `${payload.deliveryKey}:${ch.id}` : `del-${newId()}`;
        if (this.deliveryStore && payload.deliveryKey) {
          const existing = this.deliveryStore.get(deliveryId);
          if (existing?.status === "sent") return;
          this.deliveryStore.recordAttempt({
            deliveryId,
            outboxId: payload.outboxId ?? null,
            channelId: ch.id,
            title: payload.title,
            category: payload.category,
            urgency: payload.urgency,
            taskId: payload.taskId ?? null,
          });
        } else if (this.deliveryStore) {
          this.deliveryStore.recordAttempt({
            deliveryId,
            outboxId: payload.outboxId ?? null,
            channelId: ch.id,
            title: payload.title,
            category: payload.category,
            urgency: payload.urgency,
            taskId: payload.taskId ?? null,
          });
        }

        try {
          await ch.send(payload);
          this.deliveryStore?.markSent(deliveryId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          this.deliveryStore?.markFailed(deliveryId, msg);
          this.onError?.(new Error(`${ch.id} notification failed: ${msg}`));
        }
      }),
    );
  }

  async retryFailed(maxAttempts = 3): Promise<{ retried: number; succeeded: number; failed: number }> {
    if (!this.deliveryStore) return { retried: 0, succeeded: 0, failed: 0 };
    const retryable = this.deliveryStore.listRetryable(maxAttempts);
    let retried = 0;
    let succeeded = 0;
    let failed = 0;
    for (const rec of retryable) {
      const ch = this.channels.find((c) => c.id === rec.channelId);
      if (!ch || !ch.isEnabled()) continue;
      retried++;
      this.deliveryStore.recordAttempt({
        deliveryId: rec.deliveryId,
        outboxId: rec.outboxId,
        channelId: rec.channelId,
        title: rec.title,
        category: rec.category,
        urgency: rec.urgency,
        taskId: rec.taskId,
      });
      try {
        await ch.send({
          deliveryKey: rec.deliveryId.replace(new RegExp(`:${rec.channelId}$`), ""),
          outboxId: rec.outboxId,
          title: rec.title,
          body: rec.title,
          category: rec.category as ExternalNotificationPayload["category"],
          urgency: rec.urgency as OutboxUrgency,
          taskId: rec.taskId,
          sentAt: toIso(new Date()),
        });
        this.deliveryStore.markSent(rec.deliveryId);
        succeeded++;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.deliveryStore.markFailed(rec.deliveryId, msg);
        failed++;
      }
    }
    return { retried, succeeded, failed };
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
