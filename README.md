# dsh-session-delete

DeepSeek Harness (DSH) 插件：在侧栏会话右键菜单中直接**彻底删除会话**，并清理磁盘上的全部关联数据。

DSH built-in only offers "Archive" — this plugin adds real, permanent deletion from the session context menu.

## 功能 / Features

- 侧栏会话行右键菜单新增红色「删除会话」项（垃圾桶图标，位于「归档」之后）
- 点击弹出确认对话框（显示会话标题与「不可恢复」提示），确认后执行删除
- 删除内容：
  - 会话完整日志 `sessions/<工作区>/<sessionId>/session.v4.jsonl.zstd`
  - 投影缓存 `storages/session_projcache/sessions/<sessionId>.json`
  - `storages/workspace.json` 中的 `sessionIds` / `archivedSessionIds` / `pinnedSessionIds` 引用（含 `session-` 前缀与裸 UUID 两种形式）
- 删除后向客户端广播 `api-session/removed`，侧栏即时刷新，无需重启
- 删除当前打开的会话：日志目录被移除，页面刷新后自动回到空白会话

## 不删除的内容 / Not deleted

- `attachments/v1/objects/`（内容哈希寻址、跨会话共享，盲删会影响其他会话）
- `cache/attachments/request-images/` 请求图片缓存
- sqlite 搜索索引（重建时自动忽略已删 id）
- schedule.json 中的定时任务引用（检测到时会提示手动清理）

## 安装 / Install

```
dsh plugin --profile <你的profile> add github:GitHub-8179/dsh-session-delete
```

或本地安装：

```
dsh plugin --profile <你的profile> add file:F:/path/to/dsh-session-delete
```

安装后重启 DSH 生效。

## 安全边界 / Safety

- `sessionId` 严格校验 UUID 格式，路径必须位于 `sessions/` 之下，防止路径越界
- 所有删除通过带文件锁重试的递归删除执行（`forceRemove`），避免句柄占用导致静默失败
- 删除不可恢复，操作前务必确认

## 测试 / Test

```
node --test test/
```

## License

MIT
