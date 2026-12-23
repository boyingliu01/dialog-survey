# 1.x 封存与回滚 Runbook

适用版本：Dialog Survey 2.0（M0 冻结与地基）。1.x 最后功能版本为 `v1.21.0`，维护分支为 `release/1.x`。

## 1.x 封存状态

- 冻结版本：`v1.21.0` tag（1.x 最后功能版本）。
- 维护分支：`release/1.x`，仅接受安全、部署与数据损坏修复。
- 2.0 开发分支：当前 sprint 隔离 worktree 分支（`sprint-state.json` 的 `isolation.branch`）；GA 后合并回 `master` 并打 `v2.0.0`。
- 2.0 数据库迁移只做加法式变更（新增可空字段/新表），不删除或改写 1.x 列语义。

## 升级前备份

复用现有 `scripts/backup.sh`（PostgreSQL custom-format dump，已压缩）：

```bash
BACKUP_DIR=/var/backups/dialog-survey RETENTION_DAYS=14 ./scripts/backup.sh
```

- `BACKUP_DIR`：备份输出目录，默认 `/var/backups/dialog-survey`，必须对执行用户可写。
- `RETENTION_DAYS`：保留天数，默认 `14`；只清理本机前缀的旧备份文件。
- 运行用户需要能连接目标数据库（`DATABASE_URL` 或 `PGHOST`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`），并具备 `pg_dump`。

备份验证：

```bash
pg_restore --list <backup.dump>
```

`pg_restore --list` 成功返回 0 且列出对象才视为可用的备份；必要时可恢复到临时数据库验证。

## 回滚前置条件

- `v1.21.0` tag 与 `release/1.x` 分支存在且指向同一提交。
- 2.0 的数据库迁移仅加法式（不删除/改写 1.x 列语义）。
- 应用版本可回退到 1.x（可检出并部署 `v1.21.0` 或 `release/1.x`）。
- 已有通过 `pg_restore --list` 验证的升级前备份。

## 回滚步骤

1. 停止应用，避免继续写入。
2. 检出并部署 `v1.21.0`（或 `release/1.x`），配置与升级前一致的环境变量。
3. 恢复数据库：

   ```bash
   ./scripts/restore.sh <backup.dump>
   ```

   默认交互确认（输入 `RESTORE`）；自动化执行必须同时设置
   `FORCE_RESTORE=1` 与 `RESTORE_FORCE_CONFIRM=1`（双重保护）。
4. 启动应用。
5. 轮询健康检查，确认 `/health` 与 `/health/ready` 返回预期结果：

   ```bash
   curl -fsS http://localhost:3001/health
   curl -fsS http://localhost:3001/health/ready
   ```

任一恢复命令失败，或启动后 `/health/ready` 在 60 秒内未返回 200，即视为回滚失败：停止流量、保留现场并升级处理，不要手工改库绕过恢复流程。

## 1.x 兼容读取路径

- 1.x 模板 `content` JSON 仅含旧字段（`invitationPrompt`、`questions`、`closingMessage` 等，不含 2.0 新字段）时，仍由 `loadTemplateContent` 读取并返回可用的 `TemplateContent`。
- 现有数据库列语义不变；2.0 新增字段/表必须可空或带默认值，不要求 1.x 数据回填。
- 回归测试：`tests/m0-compat.test.ts` 构造仅含旧字段的模板内容并通过 `loadTemplateContent` 读取。
