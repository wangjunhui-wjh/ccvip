# CCVIP

ChatGPT Plus 多账号号池 → Codex 兼容 API，供 Codex CLI 直接调用。

## 架构

```
Codex CLI (或任意 OpenAI SDK)
  ↓ /v1/*  (127.0.0.1:8080)
ccvip-proxy (Node.js, proxy-server.js)
  ├─ /v1/images/generations → 转为 Responses API image_generation tool (生图)
  ├─ /v1/images/edits       → 转为 Responses API image_generation tool (修图)
  └─ 其他请求 → 原样透传
  ↓ /v1/*
codex-proxy (icebear0828/codex-proxy)  ← 号池调度 + 协议兼容 + TLS 指纹伪装
  ↓ HTTP proxy
WARP 容器 (warp-0 ~ warp-3)           ← 干净出口 IP (1080/tcp)
  ↓
ChatGPT (chatgpt.com)
```

- **codex-proxy**: 账号登录、token 刷新、请求代理、配额监控、封号检测、TLS 指纹伪装
- **WARP × 4**: Cloudflare WARP 容器，每个分配独立 IP，挂载 `warpdata/{0,1,2,3}` 数据目录
- 所有容器在 `internal` 网络，codex-proxy 等待 4 个 WARP 健康检查通过后启动

## 目录结构

```
ccvip/
├── docker-compose.yml        # 服务编排 (WARP × 4 + codex-proxy)
├── .env                      # PROXY_PORT
├── codex-data/               # codex-proxy 持久化数据（自动生成）
│   └── local.yaml            # 用户自定义配置（覆盖 default.yaml）
├── codex-config/             # codex-proxy 默认配置（镜像内置，挂载保留）
├── warpdata/                 # WARP 持久化数据
│   └── 0/ 1/ 2/ 3/           # 每个实例的 conf.json, reg.json 等
└── .claude/                  # Claude Code 配置 + plan 记录
```

## 远程访问（Tailscale）

家宽 NAT 无公网 IP，通过 Tailscale 组虚拟局域网。

**宿主机 Tailscale IP**: `100.77.213.61`

远程机器使用：
```bash
# 1. 安装并登录 Tailscale（同一账号）
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up

# 2. 配置 API 地址
export OPENAI_BASE_URL=http://100.77.213.61:8080/v1
export OPENAI_API_KEY=<Dashboard 中的 API Key>
```

Dashboard: `http://100.77.213.61:8080`（管理账号、代理池）

## 常用命令

```bash
# 启动
rtk docker compose up -d

# 查看日志
rtk docker compose logs -f codex-proxy

# 重启 codex-proxy（改配后）
rtk docker compose restart codex-proxy

# 重启 proxy（改 proxy-server.js 后）
systemctl --user restart ccvip-proxy

# 查看 proxy 日志
journalctl --user -u ccvip-proxy --no-pager -n 20

# 拉新镜像并重建
rtk docker compose pull codex-proxy
rtk docker compose up -d codex-proxy

# 检查 WARP 状态
rtk docker compose ps
rtk docker exec warp-0 curl -s --proxy http://localhost:1080 https://www.google.com -o /dev/null -w '%{http_code}'

# 测试 API
curl -s http://localhost:8080/health
curl -s http://localhost:8080/v1/models
```

## 初始配置流程

1. `docker compose up -d` 启动
2. 浏览器打开 `http://localhost:8080` → Dashboard
3. OAuth 登录 ChatGPT 账号（Plus 账号）
4. 在 Dashboard → Proxy Pool 添加 WARP 代理：
   - `http://warp-0:1080`
   - `http://warp-1:1080`
   - `http://warp-2:1080`
   - `http://warp-3:1080`
5. 为每个账号分配代理出口
6. Codex CLI 配置 `OPENAI_BASE_URL=http://localhost:8080/v1`

## 反封号策略（codex-proxy 内置）

| 层级 | 措施 |
|---|---|
| TLS | Rust 原生 addon（reqwest + rustls），指纹精确匹配 Codex Desktop |
| HTTP Headers | 模拟 originator / User-Agent / x-openai-internal-codex-residency / x-codex-turn-state / x-client-request-id |
| Cookie | 自动捕获和重放 Cloudflare `__cf_bm` |
| 版本同步 | 轮询 Codex Desktop 更新源，自动同步 app_version / build_number |
| 封号检测 | 403 → 标记 banned，401 → token 撤销自动过期 |
| IP 隔离 | 每账号绑定独立 WARP 出口 |
| 轮换策略 | least_used / round_robin / sticky |

## 配置要点

- `codex-data/local.yaml` 覆盖默认配置，升级镜像不丢失
- 轮换策略建议 `least_used`，配合 quota 自动刷新生效
- 首次启动自动生成 API key（格式 `codex-proxy-xxxx`），Dashboard 可见
- Dashboard 默认 `127.0.0.1:8080`，如需外网访问在 `local.yaml` 设 `server.host: 0.0.0.0`

## 文档更新规则

- 本项目文档集中在 CLAUDE.md，不另建 docs/ 目录
- 架构变更、新增目录/服务、配置项变化时同步更新本文件
- 全局行为偏好见 `/root/.claude/CLAUDE.md`，与本文件职责分离
