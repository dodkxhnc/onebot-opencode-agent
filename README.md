# onebot-opencode-agent

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Maintenance](https://img.shields.io/badge/Maintenance-Low_%2F_Best--Effort-yellow.svg)](#维护说明-maintenance)
[![Protocol](https://img.shields.io/badge/Protocol-OneBot_v11-brightgreen.svg)](#协议兼容)

面向 **OneBot v11** 与 **OpenCode** 的事件驱动 QQ 智能体编排层：结合 **本地 Laya 小模型四路门控（含机味识别）**、**三层跨会话记忆与本地历史检索**、**零 Prompt Cache 破坏的 Vision 看图子代理**、**有界滚动会话调度与连发合并**、**两段式好友申请审核（24h 沉淀复核）**、**干净决策打点日志** 与 **幂等拟人发信账本**。

> **说明（与协议端完全独立）**
> 本仓库只公开独立自研的 Agent 编排与风控增量部分，**不包含、不捆绑、不分发** SnowLuma、QQ 客户端或任何第三方协议端代码/镜像。它通过标准 OneBot v11 HTTP/WebSocket 与外部协议端交互（兼容 NapCat / Lagrange / LLOneBot / 既有 SnowLuma 运行时等）。

---

## 核心设计亮点

### 1. 本地小模型（Laya）四路门控，过滤群聊噪音与 AI 机味互刷
[services/laya_server.py](services/laya_server.py) 在本地 CPU 上通过 Unix Socket（或 [scripts/laya-tcp-bridge.js](scripts/laya-tcp-bridge.js)）提供四个无状态分类接口：
- `POST /address`：昵称简称消歧（区分“真在叫 Bot”还是“重名/提到同名角色/回复别人”）；
- `POST /judge`：低成本判断是否值得自然插话，以及话题敏感度分级（`ordinary` / `history` / `contentious` / `urgent`）；
- `POST /friend`：好友申请历史关系初筛（`related` / `uncertain` / `none`），对抗验证留言里的社工话术和提示词注入；
- `POST /bot-style`：配合 [src/bot-style.js](src/bot-style.js) 的多消息滑窗启发式检测，识别群内明显 AI 客服腔 / 模板扮演型 Bot，支持 `observe` / `proactive_only` / `throttle` / `block_all` 四档策略与白/黑名单覆盖，防止多个 Bot 在群里互相无限刷屏。

所有请求均为不可信数据，且规则层 + 小模型层只负责分流与提醒，绝不直接替大模型下回复结论。

### 2. 两段式好友申请审核（绝不自动同意）
[src/friend-requests.js](src/friend-requests.js) + [scripts/wake.js](scripts/wake.js) 同时监听标准 OneBot `request_type: "friend"` 事件，并兼容轮询疑难好友申请接口（`get_doubt_friends_add_request` / `set_doubt_friends_add_request`，不支持时静默跳过）：
1. **自动采集历史证据**：汇总共同群、近期群聊/私聊上下文、队列历史、发信账本与 `memory.md`；
2. **第一阶段（Laya 初筛）**：
   - 历史记录完全为空，或 Laya 判定 `none`（以及无直接互动的 `uncertain`）→ 进入 **24 小时沉淀期（`incubating`）**，到期复核后仍无关联则由守护进程自动拒绝；
   - 历史中存在真实互动且 Laya 判定 `related` → 写入 `friend_request` 唤醒队列（**永不自动通过**）；
3. **第二阶段（Agent 主动决策）**：主会话阅读历史记录（可按需调 `onebot-call.js` 翻更多群历史），再显式执行 `node scripts/wake.js friend-decide --id <reqId> (--approve true|false | --defer true)`。

### 3. 零 Prompt Cache 破坏的看图方案 + 语用表情包情绪系统
长会话里直接把图片塞进主上下文会导致图片体积膨胀并频繁击穿 Prompt Cache：
- [src/wake-images.js](src/wake-images.js) 按需将唤醒消息（及被引用消息）中的图片校验并落盘到本地临时目录（支持按工具单独走 `WAKE_IMAGE_PROXY`，不污染协议端环境）；
- 主会话只收到纯文本路径 `[图:/path/to/image.jpg]`，按需调用一次性 [agents/vision.md](agents/vision.md) 子代理识图并返回 1～3 句中文描述（遇到泛用表情包时附带推荐情绪族、烈度与用法）——**主会话永远不进图片字节**；
- [src/stickers.js](src/stickers.js) + [scripts/stickers.js](scripts/stickers.js) 将表情包按 **8 大情绪族 + 烈度（轻/中/高）+ 潜台词用法（`usage`）** 组织为紧凑情绪面板（支持 `stickers.js enrich` 一键批量补标、按情绪/烈度检索）；
- [src/outbox.js](src/outbox.js) 支持 **0 字纯表情包以图代字**、`stickers` **2～3 连表情包情绪转折**（如 `开心/震惊 → 狂暴/上头 → 冷静收场`）与 `sticker_position: "before"|"after"` 图文混排。

### 4. 三层跨会话记忆 + 真人语料去 Bot 群风蒸馏 + 连发合并
[src/memory.js](src/memory.js) + [src/style-distill.js](src/style-distill.js) + [scripts/wake-runner.js](scripts/wake-runner.js) + [src/wake-runner.js](src/wake-runner.js) 解决长对话轮转后“瞬间失忆”、逐句割裂回复及多群“AI 味太重”的问题：
- **第 1 层（无损本地对话流 + 看图摘要回写）**：按群/私聊分别追加写入 `data/wake/history/{private,group}-<id>.jsonl`，并在每轮结束后自动提取 `vision` 子代理的图片描述写回历史；90 秒内同人连续多气泡自动折叠为紧凑轮次；
- **第 2 层（分好友/分群结构化长期记忆 + 按群去 Bot 群风卡 `vibe`）**：会话轮转时后台非阻塞整理 `data/wake/memory/{users,groups}/<id>.json`（防注入、去重、条目上限）；群聊还支持通过 [src/style-distill.js](src/style-distill.js) **剔除群内其他 Bot 账号与噪音后**提纯真人说话节奏、常用安全梗与避坑项（24h 冷却 + 人工锁定防覆盖），并提供 `scripts/style-distill.js analyze / group / persona` 对比主人/纯真人/机器人语料差距；
- **第 3 层（冷会话自动热恢复 + 毫秒级本地回忆 CLI）**：新会话、首次触达某聊天或间隔较久时，自动注入该会话的长期记忆与群风卡 + 近期紧凑对话；同时提供 `node scripts/memory.js recall / remember / forget / backfill / distill / vibe` 按需操作；
- **同会话连发合并（`coalescePendingWakes`）**：自动合并队列头部连续同一聊天的多条待处理唤醒，让 Agent 一次理解完整上下文再统一回应；
- **干净决策打点（`decisions.jsonl`）**：[src/decision-log.js](src/decision-log.js) 为每次唤醒记录 `prompt_sha`、Laya 原始输入输出、真实发信结果与错误状态，自动标记 `trainable: false` 排除上游报错/超时噪声，便于后续微调本地 Laya 模型。

### 5. 幂等发信账本 + 拟人多气泡 + 隔离中继
- [src/outbox.js](src/outbox.js) 在调用 OneBot 前先写 `uncertain` 预留记录到 `ledger.jsonl`，保证同一 `key` 绝不重复发送；支持群聊（`group_id`）与私聊（`user_id`）、`reply_to` 存在性校验、QQ 经典小黄脸 `[face:id]` 解析、`texts` 1～4 条自然停顿分气泡与贴纸发送；
- [src/wake-risk.js](src/wake-risk.js) 提供按用户滑窗计次的风险降权机制；
- [scripts/wake-relay.js](scripts/wake-relay.js) 与 [scripts/sandbox-model-proxy.js](scripts/sandbox-model-proxy.js) 可选地将 OneBot Token 和上游模型 Key 隔离在宿主机侧，仅向容器暴露最小白名单接口。

---

## 整体架构

```mermaid
flowchart LR
  OB["OneBot v11 Runtime<br/>(HTTP + WebSocket)"] <--> Wake["scripts/wake.js serve<br/>群聊 / 私聊 / 好友申请分流"]
  Wake <--> Laya["services/laya_server.py<br/>(/judge, /address, /friend, /bot-style)"]
  Wake --> Queue["data/wake/queue.jsonl<br/>+ history/ + images/ + friend-requests.json"]
  Queue --> Runner["scripts/wake-runner.js serve<br/>滚动会话 + 记忆热恢复 + 后台蒸馏 + decisions.jsonl"]
  Runner --> OC["OpenCode Server<br/>Primary Persona Agent"]
  OC -. "一次性识图 (0 Cache 损耗)" .-> Vision["agents/vision.md<br/>Vision Subagent"]
  OC --> Send["wake.js send / friend-decide<br/>(幂等 ledger.jsonl + 多气泡/贴纸)"]
  Send --> OB
```

---

## 目录结构

```text
├── agents/
│   ├── persona.example.md      # 群聊/私聊主 Agent 人设模板（复制到 OpenCode agents 目录）
│   └── vision.md               # 一次性看图/看表情包子代理
├── config/
│   └── policy.example.json     # 群聊冷却、私聊白名单、好友申请沉淀策略示例
├── deploy/systemd/             # 可选 systemd 服务模板
├── scripts/
│   ├── wake.js                 # 核心守护进程 + CLI（serve/wait/peek/send/status/friends/friend-decide/strike/bot-style/bot-mark）
│   ├── wake-runner.js          # OpenCode 有界滚动会话执行器（含热恢复、后台记忆蒸馏、decisions.jsonl）
│   ├── memory.js               # 本地历史检索、长期记忆与群风 CLI（recall / remember / forget / show / list / backfill / distill / vibe）
│   ├── style-distill.js        # 真人语料去 Bot 提纯、群风蒸馏与风格差距分析 CLI（analyze / group / persona）
│   ├── wake-relay.js           # 可选：宿主机 Unix Socket 发信中继
│   ├── laya-tcp-bridge.js      # 可选：Laya Unix Socket -> TCP 桥接
│   ├── sandbox-model-proxy.js  # 可选：模型 API 白名单代理（支持定向 HTTP CONNECT 代理）
│   ├── onebot-call.js          # 通用 OneBot v11 动作调用 CLI
│   ├── stickers.js             # 语用表情包情绪库 CLI（list / save / meta / enrich / remove）
│   └── lookup.js               # 可选：联网/社交趋势查询小工具（OpenAI 兼容接口）
├── services/
│   ├── laya_server.py          # 本地 Laya CPU 推理服务（/judge, /address, /friend, /bot-style, /health）
│   └── requirements.txt
├── src/                        # 核心纯 JS 模块（仅依赖 ws 与 json5）
└── test/                       # 端到端与单元测试（纯本地 Mock，不发真实消息）
```

---

## 快速开始

### 环境要求
- **Node.js >= 22**（使用原生 `fetch` 与 `node:test`）
- 任意 **OneBot v11** 协议端（提供 HTTP + WebSocket）
- **OpenCode**（用于运行主 Agent 与 `vision` 子代理；也可以只用 `wake.js wait` 对接你自己的 Agent 框架）
- 可选：**Python 3.10+ & Laya**（不启动 Laya 时，`wake.js` 会自动退化为纯确定性规则模式，好友申请会因无 Laya 判定而保守进入沉淀期）

### 1. 安装依赖并运行测试

```bash
npm install
npm test
```

全部单测使用本地 Mock HTTP/WS/Laya 服务，无需任何真实账号或外部网络。

### 2. 配置环境变量与策略

```bash
cp .env.example .env
mkdir -p data/wake data/stickers
cp config/policy.example.json data/wake/policy.json
```

按需编辑 `.env`（至少填写 `ONEBOT_HTTP_URL`、`ONEBOT_WS_URL`、`ONEBOT_TOKEN` 或 `ONEBOT_CONFIG_DIR`，以及可选的 `WAKE_OWNER_IDS`）和 `data/wake/policy.json`。

### 3. 安装 OpenCode Agent 模板

```bash
mkdir -p ~/.config/opencode/agents
cp agents/persona.example.md ~/.config/opencode/agents/qq-soft.md
cp agents/vision.md ~/.config/opencode/agents/vision.md
```

编辑 `~/.config/opencode/agents/qq-soft.md`，填入你自己的 Bot 昵称和聊天风格。

### 4. 启动服务

```bash
# （可选）启动本地 Laya 小模型服务
# LAYA_MODEL_PATH=/path/to/laya-model LAYA_SOCKET=./data/laya/run/laya.sock python3 services/laya_server.py

# 启动 OneBot 唤醒守护进程
node --env-file-if-exists=.env scripts/wake.js serve

# 另开终端：启动 OpenCode 滚动会话执行器（需先运行 opencode serve）
node --env-file-if-exists=.env scripts/wake-runner.js serve
```

### 常用 CLI

```bash
node scripts/wake.js status        # 查看连接状态、各群/私聊游标与好友申请统计
node scripts/wake.js peek          # 查看待消费唤醒队列
node scripts/wake.js friends       # 查看好友申请列表与沉淀状态
node scripts/wake.js friend-decide --id <reqId> --approve true --note "理由"
node scripts/wake-runner.js status # 查看当前滚动会话、打点计数与 prompt_sha
node scripts/wake-runner.js rotate # 手动轮换会话
node scripts/memory.js recall --user <QQ> --q "关键词" # 检索本地完整聊天记录
node scripts/memory.js remember --user <QQ> "偏好或约定" # 写入好友长期记忆
node scripts/memory.js backfill    # 从既有 queue.jsonl / ledger.jsonl 回填本地历史
node scripts/wake.js bot-style     # 查看机味检测档案（可用 bot-mark 手动覆盖）
node scripts/stickers.js list      # 查看本地表情包库
```

---

## 协议兼容

- 依赖的标准 OneBot v11 接口：`get_login_info`、`get_friend_list`、`get_group_list`、`get_group_member_info`、`get_group_msg_history`、`get_msg`、`send_group_msg`、`send_private_msg`、`set_friend_add_request`。
- 可选扩展接口：`get_doubt_friends_add_request`、`set_doubt_friends_add_request`（若协议端未实现，守护进程会自动忽略，不影响标准好友申请流程）。

---

## 维护说明 (Maintenance)

本项目是个人日常使用的智能体架构整理脱敏后的开源版本，采用 **少量维护（Low / Best-Effort Maintenance）** 模式：
- 会随个人使用需求不定期同步改进或修复；
- **不承诺**及时回复部署答疑、协议端适配或封控问题，也不提供任何 QQ 协议端镜像；
- 欢迎按 Apache-2.0 协议直接 **Fork / 魔改 / 借鉴架构思路**，有明确 bug 修复也欢迎提 PR。

## 贡献者与致谢 (Contributors)

- **[@dodkxhnc](https://github.com/dodkxhnc)**：项目发起、需求设计、线上调优与开源维护
- **Antigravity (Google DeepMind)**：AI 协作贡献（架构演进、核心模块与测试实现、开源整理与文档）

## License

Copyright 2026 dodkxhnc. Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for details.
