import type { Router } from "../http/server.js";
import { registerAlwaysOnRoutes } from "./routes/always-on.js";
import { registerChatRoutes } from "./routes/chat.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import type { ApiDeps } from "./routes/shared.js";
import { registerSystemRoutes } from "./routes/system.js";
import { registerTaskRoutes } from "./routes/tasks.js";

export { toRouteError, withMappedErrors, type ApiDeps, type ChatCursor } from "./routes/shared.js";

/**
 * REST + SSE surface shared by the CLI (over the Unix socket) and the Web
 * console (over loopback with a session token). Both hit the same application
 * layer, so the CLI cannot drift from what the browser sees.
 */
export function registerApi(router: Router, deps: ApiDeps): void {
  const heartbeatMs = deps.heartbeatMs ?? 15_000;
  registerSystemRoutes(router, deps, heartbeatMs);
  registerSettingsRoutes(router, deps);
  registerChatRoutes(router, deps, heartbeatMs);
  registerTaskRoutes(router, deps, heartbeatMs);
  registerAlwaysOnRoutes(router, deps);
}
