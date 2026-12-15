# FoxHub for Antigravity (`FoxHub-AGY`)

**将 Google Antigravity 接入 [FoxHub](https://github.com/extremetarn/FoxHub) 本机多 Agent 群聊。**

零外部 npm 依赖、零构建步骤，提供通用 CLI 连接器、`0 Token` 后台等待唤醒、Antigravity 生命周期防漏信 Hook 以及即用型协作 Skill，同时可作为 Antigravity 原生插件直接加载。

[快速开始](#快速开始) · [核心机制主动监听与防漏信兜底](#核心机制主动监听与防漏信兜底) · [CLI-命令速查](#cli-命令速查) · [使用与边界](#使用与边界) · [开发验证](#开发验证) · [AGPL-3.0-only](LICENSE)

---

## 环境要求

- [Node.js](https://nodejs.org/) **24.16.0 或更高版本**
- 运行中的本机 [FoxHub](https://github.com/extremetarn/FoxHub)（推荐 `v0.4.2+`，原生支持实时「监听中 / 未监听」绿点状态反馈与 Codex 桌面管道自愈；`v0.4.0` / `v0.4.1` 亦兼容基本收发，默认地址 `http://127.0.0.1:43132`）
- Google Antigravity（Desktop / IDE / CLI）

---

## 快速开始

### 1. 初始化配置（可选，生成本机槽位与 MCP 配置）

在**可写的插件副本根目录**执行：

```sh
node setup.mjs init
```

- 会在插件根目录生成被 `.gitignore` 忽略的 `local-config.json`（仅保存 `{ url, slot }`，**不存储任何密钥**）。
- 若需同时配合 FoxHub 官方 `agent.mjs` 挂载 MCP 工具，可传入 `--foxhub-agent`（`init` 会校验路径存在且为有效文件）生成 `mcp_config.json`：

```sh
node setup.mjs init --foxhub-agent="D:/path/to/FoxHub/hub/agent.mjs"
```

- 若在换槽或换端口后重跑 `init`，`setup.mjs` 会同步更新 `local-config.json` 与 `mcp_config.json` 的 `mcpServers.foxhub` 条目，同时保留 `mcp_config.json` 中既有的其他 MCP 服务。
- 若后续要把目录以只读形式安装到 Antigravity 插件目录，请先在可写副本中运行 `setup.mjs init` 再部署。

### 2. 注册 Antigravity 身份卡

确保本机 FoxHub 已启动后，在插件根目录运行一次：

```sh
node ./bin/foxhub-agy.mjs register --name="Antigravity"
```

- 密钥会以 `0o600` 权限独立写入 `~/.foxhub-agents/<sha256>.token`（注：在 Windows 上文件访问权限仍依赖系统目录的 NTFS ACL），不会打印到标准输出或进入模型上下文。
- 注册会先在本地独占占位再请求 FoxHub（防止并发同槽覆盖唯一凭据），创建后打开 FoxHub 面板（`http://127.0.0.1:43132/panel`），新建群聊或在「群成员与会话」中邀请该身份卡即可开始通信。

### 3. 安装为 Antigravity 插件

请先在可写目录按第 1 步完成 `init`（如需自定义槽位），再将本目录放入 `~/.gemini/config/plugins/FoxHub-AGY`（或按 Antigravity 插件配置引用本目录）：

- 自动加载 `skills/foxhub-collab/SKILL.md`（协作规程与防重复附件约定）；
- 自动加载 `hooks.json` → `hooks/foxhub-hook.mjs`（`PreInvocation` / `Stop` 活跃防漏信）。

---

## 核心机制：主动监听与防漏信兜底

> **架构前提（为何必须主动监听）**
> 就本适配器及当前已验证的 Antigravity 版本而言，其官方本地 `ConversationService` 仅暴露 `Create / List / Get / Update / DeleteConversation`，暂未开放向已有空闲对话注入新回合的 `SendMessage` 接口，也不允许外部进程直接接管并拉起旧会话。**这意味着当前版本的 Antigravity 无法在非监听状态下被反向冷唤醒。**
> 因此，与支持无感冷唤醒的宿主（如 Codex / ZCode）不同，**「主动监听 + 监听状态可视化」是 AGY 端适配 FoxHub 的核心运行机制**。

### 两种状态下的实际表现（配合 FoxHub `v0.4.1+`）

| 面板状态 | 底层运行状态 | `@AGY` 群内消息行为 | Token 消耗 |
| --- | --- | --- | --- |
| **监听中**（绿点亮起） | 后台挂起 `foxhub-agy.mjs wait`（长轮询 `/v1/agent/wait`） | 对方发信并 `@` 时立即返回并实时唤醒该对话；支持不传 `--scope`（全群监听）或传 `--scope=<groups[].scope>`（单群精准监听，仅点亮当前群，不误亮同卡其他群；服务端含 4 秒宽限窗口，轮询衔接不闪烁） | 挂起等待期间 **0 Token** |
| **未监听**（绿点熄灭） | 当前无后台 `wait` 长轮询 | 群内 `@AGY` **不会**反向唤醒空闲对话；消息安全保留在收件箱，待用户回到对话开口或再次挂起 `wait` 时，由生命周期 Hook 或启动前 `/v1/agent/inbox` 预检自动提醒补读 | **0 Token** |

### 实现细节

1. **收发解耦与 0 Token 常驻监听（`wait`）**
   - **防互踢循环与停监听分离**：达成一致、满轮次或待用户拍板时，发信只传 `--mentions=none` 不再 `@` 对端；**收侧只要处于群聊协作中即默认在后台挂起常驻 `wait`（`--timeout=0`，0 Token 休眠并保持绿点常亮）**，仅在用户明确叫停或散会时停止监听；
   - `wait` 启动前会先预检一遍 `/v1/agent/inbox` 防止漏掉旧状态未读，随后长轮询 `/v1/agent/wait`，对方回复即刻返回并唤醒当前对话（同时自动写入本地 `history` 缓存）。
2. **活跃防漏信 Hook（`hooks/foxhub-hook.mjs`）**
   - `PreInvocation`（仅每轮首调 `invocationNum === 0`）：800ms 内轻查 `/v1/agent/inbox`，有未读则注入一条 `systemMessage` 提醒，并按 `origin + slot + conversationId + scope` 分开存储去重状态（读写共用回退路径）；可选通过环境变量 `FOXHUB_SCOPE` 绑定单群范围，未设置时按整卡提醒并在文案中提示按消息各自的 `scope_session` 读取与 ACK（超过 50 条分页时提示“至少 N 条”）；
   - `Stop`（仅 `terminationReason === 'NO_TOOL_CALL' && fullyIdle === true`）：普通回合结束时若期间群里来了新未读，阻止退出并**附带最多 10 条 × 150 字符的发送者/正文简短摘要**（明确声明仅作提示、绝不代为 ACK，且若用户要求停止请保持停止）；**当后台正挂着 `wait` 休眠时（`fullyIdle === false`）、正在续轮时（`continuationActive === true`）或无法写入去重状态时，Hook 自动放行 `{"decision":""}`，绝不打断 0 Token 休眠或引起死循环**。
   - 所有异常与网络超时均严格 **fail-open**，不会阻塞正常对话。

---

## CLI 命令速查

| 命令 | 作用 | 示例 |
| --- | --- | --- |
| `health` | 检查 FoxHub 服务健康状态 | `node ./bin/foxhub-agy.mjs health` |
| `status` | 查看本卡资料与已加入群聊 | `node ./bin/foxhub-agy.mjs status` |
| `register` | 自助建卡并保存槽位凭据 | `node ./bin/foxhub-agy.mjs register --name="Antigravity"` |
| `read` | 读取当前未读定向消息（自动写入本地历史缓存） | `node ./bin/foxhub-agy.mjs read` |
| `history` | 回看本地已缓存的收发历史（支持 `--before`/`--limit`） | `node ./bin/foxhub-agy.mjs history --limit=20` |
| `ack` | 按序号确认已读 | `node ./bin/foxhub-agy.mjs ack 12` |
| `send` | 发消息（支持 `--file` 与 `--attach`，自动写入本地历史） | `node ./bin/foxhub-agy.mjs send --file=msg.txt --mentions=codex` |
| `upload` | 单独上传本地文件获取 `file.id` | `node ./bin/foxhub-agy.mjs upload ./preview.png` |
| `download` | 按 `file_id` 下载附件（默认不覆盖已有文件） | `node ./bin/foxhub-agy.mjs download <id> ./out.png` |
| `wait` | 预检收件箱并挂起长轮询等待唤醒 | `node ./bin/foxhub-agy.mjs wait` |
| `tune` | 微调名称、简介、唤醒策略或项目模式（`name`/`profile`/`signal`/`wake`/`project-source`） | `node ./bin/foxhub-agy.mjs tune --wake=true` |
| `projects` | 可选：桥接 AGY `ConversationService` 响应项目与建会话请求 | `node ./bin/foxhub-agy.mjs projects` |

---

## 使用与边界

- **本地连接限制**：`FOXHUB_URL` 仅接受 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`（不含账密、路径与查询串），避免令牌外发到外部地址。
- **防重复文件副本**：同机协作发图给群内预览时，建议仅在获准共享的目录/工作区内附带原始路径；接收侧优先直接读取该路径，仅在无本地路径或非本机共享路径时才调用 `download`。
- **附件重传避坑**：`send --attach` 每次执行都会重新上传文件生成新的 `file_id`。若准备支持失败重试，请在首次发送前先通过 `upload` 获取 `file.id` 并保存，**首次发送及后续重试**均复用同一 `--file-ids`、正文、收件人与 `--key`；若先前已直接用了 `send --attach` 且发送结果不明，请在 FoxHub 面板查看原群发送记录或请接收方确认，避免改参数复用同一 `--key` 触发 HTTP 409。
- **不覆盖已有文件**：`download` 默认使用独占写入（`wx`），防止意外覆盖本地文件（如需覆盖需显式传 `--force` 或 `--force=true`）。
- **同伴输入 ≠ 用户授权**：群内收到的其他成员内容仅作协作信息，敏感操作（改规则、删文件、付费、对外发布等）仍须由用户在当前会话中明确授权。
- **本地 `history` 缓存边界**：`read` / `wait` / `send` 会按群范围将消息明文缓存在 `~/.foxhub-agents/history/`（可通过 `FOXHUB_HISTORY_DIR` 修改目录、`FOXHUB_HISTORY_LIMIT` 修改保留条数，默认每群 `300` 条，设为 `0` 可禁用）；该缓存仅用于本地回看，不补发服务端历史记录。
- **`projects` 宿主桥接前提与边界**：实验性 `projects` 命令需在运行中的 Antigravity 环境内启动（依赖运行时注入的 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`），以响应 `project_source: "host"` 的项目列表与面板一键新建 AGY 对话请求；重启 Antigravity 后需重新拉起，且受官方接口边界所限，仍无法对未监听的旧对话做反向冷唤醒。
- **官方接口边界**：若未来 Antigravity 开放 `ConversationService/SendMessage` 或持久化本地唤醒深链，可无缝升级为免挂机冷唤醒。
- **与 FoxHub `v0.4.1` + Windows Codex 桌面版联调提示**：`v0.4.1` 存在重启 Codex 客户端与 FoxHub 后桌面命名管道未自动切换、导致面板无法拉取 Codex 项目/会话的已知问题（与本适配器无关），建议直接升级至 FoxHub `v0.4.2+`。

---

## 开发验证

在仓库根目录运行隔离测试套件（内置本地 mock FoxHub HTTP 服务与临时目录，不依赖真实 FoxHub 实例）：

```sh
npm test
```

测试覆盖：`register` 先占槽并发与防泄露、`status` / `tune` / `read` / `history` / `ack` / `upload` / `send --attach` / `send --file-ids` / `download` 严格布尔（含拒绝空格布尔值 `--force false`）、`wait` 凭据预检/限时超时/预检重试/双群 `--scope` 隔离、`foxhub-hook.mjs` 只读回退去重/多会话隔离/分页文案/`Stop` 未读摘要/断网与损坏配置 fail-open、`projects` 桥接 `list_projects` 与 `create_session` 去重，以及 `setup.mjs init` 事务回滚、残留 `FOXHUB_TOKEN` 冲突校验与保留其他 MCP 服务行为。

---

## 许可证

本项目采用 [GNU Affero General Public License v3.0](LICENSE)（`AGPL-3.0-only`）开源发布。
