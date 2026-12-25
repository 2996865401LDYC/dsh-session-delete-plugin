# @local/dsh-session-delete

给 [DeepSeek Harness (DSH)](https://deepseek.com) 的第三方插件：**永久删除本地会话**。

提供两个入口，共享同一套删除核心：

1. **Host 工具 `session_delete`** —— 模型可直接调用的独立工具；
2. **Web GUI 右键菜单「删除会话」** —— 会话列表行右键即可删除（红色危险项，带确认弹窗、结果 toast、列表自动刷新）。

> ⚠️ **删除不可恢复。** 会话日志目录与投影缓存记录会被直接移除，被删会话无法再恢复或查看历史。进行中的会话会被先停止并归档（运行中的 turn 被取消），然后删除——无需重启 DSH。

## 功能

- 从本地 JSONL 会话库永久删除指定会话：
  - 日志目录：`<DSH_HOME>/sessions/<projectKey>/<id>/`
  - 投影缓存：`<DSH_HOME>/storages/session_projcache/sessions/<id>.json`
- 删除前多重校验（见[安全模型](#安全模型)）；
- 失败时把 host 端错误原文透传到 GUI toast（例如 live 会话拒绝），已知错误映射为本地化文案；
- 中英文本地化（菜单、确认框、toast）。

## 环境要求

- DSH `0.3.0-rc.5` 及以上（实际测试版本为 `0.3.0-rc.5`）；
- 会话持久化后端为 JSONL（DSH 桌面版默认即此）；SQLite 后端不支持。

## 安装

```bash
git clone https://github.com/2996865401LDYC/dsh-session-delete-plugin.git
```

然后在 DSH 插件管理器中从本地目录安装该文件夹并启用（或把目录复制/链接到 profile 的 `node_modules/@local/dsh-session-delete`，并在 cordis patch 的 include 列表中加入本仓库 `cordis.patch.yml` 所示的条目）。安装后即时生效，无需重启。

## 使用

### GUI

在会话列表中右键任意会话 → **删除会话** → 确认。成功后 toast 提示「已删除会话」，列表自动刷新；被拒时 toast 显示原因原文。

### 工具调用

```json
{ "sessionId": "session-0f3c2a" }
```

成功响应：

```json
{
  "sessionId": "session-0f3c2a",
  "sessionDir": "D:\\…\\sessions\\--D-workspace--\\session-0f3c2a-…",
  "sessionDirRemoved": true,
  "projcacheFile": "D:\\…\\storages\\session_projcache\\sessions\\session-0f3c2a-….json",
  "projcacheRemoved": true
}
```

## 工作原理

```
┌─ client.js（浏览器半边，注入 Web GUI）──────────────────────┐
│ contextMenus.register(session.delete, order 700, danger)   │
│ confirm → POST /session-delete/api {op:"delete",sessionId} │
│ 成功 → sessions.refresh() + toast；失败 → 错误原文 toast    │
└──────────────────────┬─────────────────────────────────────┘
                       │ 同源 + owner 鉴权
┌─ index.js（host 半边）┴─────────────────────────────────────┐
│ HTTP 桥（webServer.register, exact /session-delete/api）    │
│        └→ deleteStoredSession() ←─ session_delete 工具      │
│             live 守卫 → pending 守卫 → stat 定位/扫描兜底    │
│             → assertHasLog → rm 目录 + projcache            │
└────────────────────────────────────────────────────────────┘
```

## 安全模型

- **live 会话自动停止**：目标会话在本进程内 live（当前会话、subagent、GUI 驻留会话）时，先以 `stopActivity` 归档——Workspace 注册表派发 `workspace/session-stop`，内置提供者取消运行中的 turn 并销毁 Agent——然后轮询等待其退出进程内注册表（上限 10 秒），再执行删除。停止失败时拒绝删除并给出原因；
- **pending 守卫**：已创建但尚未落盘的会话拒绝（避免误报 not-found）；
- **定位**：优先 `sessionPersistence.stat(id).location`，失败则扫描全部项目目录；同一 id 出现在多个项目目录时拒绝删除（歧义保护）；
- **防误删**：目标目录内必须真实存在 `*.jsonl*` 日志文件；会话 id 白名单 `/^[A-Za-z0-9._-]+$/`；
- **HTTP 桥**：仅 `POST`；同源校验（Origin 与 Host 一致，无 Origin 视为桌面同机转发）；owner Peer 鉴权（复用 host 的 `connection.admit`，任何鉴权服务不可用状态一律 503 fail-closed）；请求体上限 64KB；无凭据请求被 webserver 前置 401。

## 已知限制

- 仅支持 JSONL 持久化后端；
- live 守卫只覆盖**本进程**：另一个 DSH 进程若正打开同一会话，Windows 下通常因文件占用报错，但不保证；
- 停止 live 会话依赖归档准入机制（`workspace/session-stop`）；若该机制在宿主版本中变化，工具退回拒绝并报原因；
- 删除是直接 `rm`，没有回收站/备份；重要会话请先自行备份日志目录；
- DSH 仍在 RC 阶段，client 注入点（contextMenus 等）与 host 服务签名可能在后续版本变化。

## 开发

零依赖：host 半边仅用 `node:fs/promises` 与 `node:path`。

```bash
node --check index.js && node --check client.js
```

| 文件 | 说明 |
|---|---|
| `index.js` | host 半边：`session_delete` 工具 + HTTP 桥 + 删除核心 |
| `client.js` | 浏览器半边：右键菜单动作（`window.__ModuleLoader__.load`） |
| `cordis.patch.yml` | cordis patch：向 host 注入 `session-delete` 条目 |
| `locale/*.json` | 插件管理器展示的标题/描述 |
| `icon.svg` | 插件图标 |

## 许可证

[MIT](./LICENSE)
