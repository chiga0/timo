# Timo 常在线部署与运维指南

> 适用场景：将 Timo 部署在一台 24 小时开机的专属主机（如 Mac mini、公司常开工作站或私有 Linux 服务器）上，确保定时跟进、外部 Webhook、结果摘要与紧急提醒全天候可靠运行，同时守住「不未授权外传本地资料、不直接裸露公网端口」的安全边界。

---

## 1. 服务保活配置

### macOS (`launchd`)

创建 `~/Library/LaunchAgents/io.timo.serve.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>io.timo.serve</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/path/to/timo/dist/src/cli.js</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TIMO_HOME</key><string>/Users/yourname/.timo</string>
    <key>TIMO_HTTP_PORT</key><string>8790</string>
    <key>TIMO_SESSION_TOKEN</key><string>请替换为高强度随机令牌</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/yourname/.timo/launchd.out.log</string>
  <key>StandardErrorPath</key><string>/Users/yourname/.timo/launchd.err.log</string>
</dict>
</plist>
```

加载并启动：

```bash
launchctl load -w ~/Library/LaunchAgents/io.timo.serve.plist
```

### Linux (`systemd --user`)

创建 `~/.config/systemd/user/timo.service`：

```ini
[Unit]
Description=Timo Personal Agent Control Plane
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/node /path/to/timo/dist/src/cli.js serve
Restart=always
RestartSec=3
Environment=TIMO_HOME=%h/.timo
Environment=TIMO_HTTP_PORT=8790
Environment=TIMO_SESSION_TOKEN=请替换为高强度随机令牌

[Install]
WantedBy=default.target
```

启用并启动：

```bash
systemctl --user enable --now timo.service
```

---

## 2. 安全远程访问（禁止裸露 `127.0.0.1:8790` 到公网）

Timo 默认只监听回环地址 `127.0.0.1:8790` 并要求会话 Token。需要异地或手机查看控制台时，推荐以下两种方案之一：

1. **Tailscale Private Network（推荐）**：
   保持 `timo serve` 仅监听 `127.0.0.1:8790`，用 Tailscale Serve 仅对内网设备转发：
   ```bash
   tailscale serve --bg 8790
   ```
2. **Caddy / Nginx 反向代理 + TLS + 额外认证**：
   代理到 `127.0.0.1:8790` 时保留 SSE 长连接配置（关闭缓冲 `X-Accel-Buffering: no` / `flush_interval -1`），并在「设置 → 偏好与自动跟进 → Timo 控制台访问地址」填写你的 HTTPS 地址。外部通知仅附带只读跳转链接，**绝不携带审批或会话 Token**。

---

## 3. 在线备份与校验恢复

运行 `timo backup` 可在线创建 SQLite 一致快照，默认写入 `TIMO_HOME/backups/timo-<时间戳>`。也可用 `timo backup --out ~/Backups/timo/daily-snapshot` 指定其他目录。

允许使用安全子目录。备份会替换输出目录中的同名快照，因此拒绝将 `TIMO_HOME` 本身或指向它的符号链接等别名作为输出目录。若某个目标文件是符号链接，备份会在替换任何文件之前停止。清理数据目录前，请将备份另存到独立存储。

备份默认排除 `credentials.json`，仅在指定 `--include-credentials` 时复制。数据库和配置仍可能包含敏感信息。备份不会自动加密，请限制访问权限，存放在 Git 仓库之外，并在外传前自行加密。

### 恢复前先停止服务

```bash
# 1) 停止服务（macOS launchd）
launchctl unload -w ~/Library/LaunchAgents/io.timo.serve.plist
#    或 Linux systemd --user
systemctl --user stop timo.service

# 2) 确认服务进程已退出（无输出即为已停止）
pgrep -fl "cli.js serve"

# 3) 校验并恢复：按 manifest.json 核对文件大小和 SHA-256，发现不一致即停止恢复。
#    自动将原 timo.sqlite 另存为 timo.sqlite.pre-restore.<timestamp>
timo restore --from ~/Backups/timo/daily-snapshot

# 4) 确认恢复结果后再启动服务
launchctl load -w ~/Library/LaunchAgents/io.timo.serve.plist
#    或 systemctl --user start timo.service
```

服务运行时，恢复会因服务锁被拒绝。重启后请核对任务、会话和设置，确认无误再删除恢复前的数据库副本。

---

## 4. `local_only` 与 `remote_allowed` 执行边界

- `local_only`（默认）：涉及本机私有资料、未同步目录或特定本地环境。当检测到本机离线（例如设置 `TIMO_LOCAL_HOST_OFFLINE=1`）时，任务进入 `waiting_local_host`（「等待本机上线」），**不会报错失败，也不会自动上传到远端**；本机恢复在线后自动继续。
- `remote_allowed`：显式获准在常在线主机 / 远端仓库执行的任务，本机合盖后仍可在常在线控制面持续推进。
