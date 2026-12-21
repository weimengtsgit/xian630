# Agent Pipeline 部署文档

## 部署方式

**Podman 镜像 + 容器部署**（蓝绿模式），与 cc-status、factory-server、sf-portal-mvp、interface-agent 一致。

## 镜像信息

| 项 | 值 |
|---|---|
| 镜像名 | `localhost/agent-pipeline:<version>` |
| 基础镜像 | `node:20-alpine`（多阶段构建：build 阶段含 devDeps 做 vite build；runtime 阶段只含生产依赖） |
| 容器端口 | 3000（Dockerfile 设 `PORT=3000`） |
| 宿主机端口 | 18002 |
| 重启策略 | `unless-stopped` |

## 当前部署

| 项 | 值 |
|---|---|
| 版本 | `20260709-134226-f86a6197` |
| 容器名 | `agent-pipeline-20260709-134226-f86a6197` |
| 访问地址 | `XIAN630_SITE_ORIGIN:18002/` |
| 备份 | `/opt/xian630/backups/20260709-134449-agent-pipeline-replace-sf-portal-pipeline/` |

## 部署步骤

部署前设置 `XIAN630_SSH_TARGET`（如 `root@主机`）和 `XIAN630_SITE_ORIGIN`（浏览器访问的协议和主机，省略端口）。

在宿主机 `/opt/xian630/runtime/agent-pipeline.env` 保留服务间环境配置。`INTERFACE_AGENT_URL` 供后端调用，`INTERFACE_AGENT_INTERNAL_TOKEN` 沿用已有共享密钥。`INTERFACE_AGENT_PUBLIC_URL` 是浏览器跳转地址，同机下默认使用站点主机的 18020 端口。门户或广场跨主机时，构建可传 `VITE_FACTORY_PORTAL_URL` 和 `VITE_AGENT_SQUARE_URL`。

```bash
# 1. 设置版本号
VERSION="$(date +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"
INTERFACE_AGENT_PUBLIC_URL="${INTERFACE_AGENT_PUBLIC_URL:-${XIAN630_SITE_ORIGIN%/}:18020/}"

# 2. 上传源码到线上临时目录
rsync -avz \
  --exclude node_modules --exclude dist --exclude .env --exclude '*.bak*' \
  --exclude .git --exclude coverage \
  -e "ssh" \
  ./agent-pipeline/ "${XIAN630_SSH_TARGET}:/tmp/ap-build-$VERSION/"

# 3. 在线上构建镜像（多阶段：先 build 前端，再打 runtime）
ssh "${XIAN630_SSH_TARGET}" \
  "podman build -t localhost/agent-pipeline:$VERSION /tmp/ap-build-$VERSION/"

# 4. 备份当前容器
ssh "${XIAN630_SSH_TARGET}" << 'EOF'
BACKUP_DIR="/opt/xian630/backups/$(date +%Y%m%d-%H%M%S)-agent-pipeline"
mkdir -p "$BACKUP_DIR"
podman inspect $(podman ps --format '{{.Names}}' | grep agent-pipeline) > "$BACKUP_DIR/container-inspect.json" 2>/dev/null || true
EOF

# 5. 停止旧容器
ssh "${XIAN630_SSH_TARGET}" "podman stop agent-pipeline-<old-version> && podman rm agent-pipeline-<old-version>"

# 6. 启动新容器
ssh "${XIAN630_SSH_TARGET}" << EOF
podman run -d \
  --name "agent-pipeline-$VERSION" \
  --restart unless-stopped \
  -p 18002:3000 \
  --env-file /opt/xian630/runtime/agent-pipeline.env \
  -e INTERFACE_AGENT_PUBLIC_URL="$INTERFACE_AGENT_PUBLIC_URL" \
  "localhost/agent-pipeline:$VERSION"
EOF

# 7. 验证
curl -s "${XIAN630_SITE_ORIGIN%/}:18002/api/stages"
curl -s "${XIAN630_SITE_ORIGIN%/}:18002/api/projects"
curl -s "${XIAN630_SITE_ORIGIN%/}:18002/"

# 8. 清理
ssh "${XIAN630_SSH_TARGET}" "rm -rf /tmp/ap-build-$VERSION"
```

## 回滚

```bash
podman stop agent-pipeline-<current-version>
podman rm agent-pipeline-<current-version>
podman run -d \
  --name "agent-pipeline-<old-version>" \
  --restart unless-stopped \
  -p 18002:3000 \
  --env-file /opt/xian630/runtime/agent-pipeline.env \
  -e INTERFACE_AGENT_PUBLIC_URL="$INTERFACE_AGENT_PUBLIC_URL" \
  "localhost/agent-pipeline:<old-version>"
```

## 从 sf-portal-pipeline 迁移（已完成）

18002 原来运行 `sf-portal-pipeline` 容器（node:20-alpine + bind-mount `/root/sf-portal-node`）。2026-07-09 迁移为镜像蓝绿部署：
- 旧容器配置已备份到 `/opt/xian630/backups/20260709-134449-agent-pipeline-replace-sf-portal-pipeline/`
- 源码保留在 `/root/sf-portal-node/`（旧位置，不再直接运行）
- 新容器通过镜像内置前端 dist/ + 后端 server/，不再需要 bind-mount

## 所有 xian630 服务部署架构

| 服务 | 镜像 | 端口 | 容器 |
|---|---|---|---|
| sf-portal-mvp | `localhost/sf-portal-mvp:<ver>` | 8000→80 | `sf-portal-mvp-<ver>` |
| factory-server | `localhost/factory-server:<ver>` | 8787 | `factory-server-<ver>` |
| cc-status | `localhost/cc-status:<ver>` | 8765 | `cc-status-<ver>` |
| interface-agent | `localhost/interface-agent:<ver>` | 18020→18020 | `interface-agent-<ver>` |
| **agent-pipeline** | `localhost/agent-pipeline:<ver>` | **18002→3000** | **`agent-pipeline-<ver>`** |

## 安全与网络隔离（重要）

- **无用户鉴权（既有基线）**：agent-pipeline 所有路由均无用户认证——这是一个**未认证的内部运维工具**。版本机制功能通过 `POST /api/projects/:id/interface-launch` 新增了"凭证服务端传递"（持有 interface-agent 编辑令牌），提高了风险等级，但**未引入**该开放服务基线。
- **必须网络隔离**：agent-pipeline **必须仅在可信内网可达**，**绝不暴露公网**。interface-launch 持有可铸造 startCode 的内部令牌；用户鉴权层是路线图项。
- **同源策略**：已移除宽松 CORS（不设置 `Access-Control-Allow-Origin: *`）；SPA 与后端同源。interface-launch 额外校验同源 `Origin` 头（跨站 → 403）。
- `INTERFACE_AGENT_INTERNAL_TOKEN`：interface-launch 调用 interface-agent 时携带此共享密钥；两端必须配同值。
- `interfaceEditToken` 仅存服务端，**绝不**返回浏览器。
