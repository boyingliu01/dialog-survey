# R2 Design Review — 记录

- 评审：Delphi design review，五轮迭代（design v1→v5）。
- 结论：未达成 3/3 APPROVED；最后轮 architecture/technical/feasibility 均 REQUEST_CHANGES。
- 已收敛并保留在设计的改进：版本化模板校验与 PUBLISHED 不变量、模板捕获/事务一致性校验、审计 expiry=event+90d、remediation 修复旧报告/旧文件、伪匿名化与独立随机令牌、显式失败/待清理文案、锁顺序、文件所有权与 symlink 防护、snapshot fail-closed。
- 残存阻塞（记录为 backlog，不与已批准需求冲突者后续硬化）：
  1. 跨进程 fencing/epoch 租约（DB RuntimeLease CAS 仍不能阻止暂停后旧 owner 提交；需要数据库级 fencing 谓词/原生协作）。当前沿用已批准需求的单实例部署假设（进程内锁），不新增 RuntimeLease。
  2. 原生 `linkat(AT_EMPTY_PATH)`/不可伪造 inode-bound 发布与 TOCTOU：无新依赖/Node 原生 API 下不能完全证明；实现采用直接最终文件 `O_CREAT|O_EXCL|O_NOFOLLOW` 独占写（不创建 tmp、绝不覆盖/删除预先存在 final），崩溃遗留自有 final 由统一 artifact 清扫拥有并清理。
  3. 非法非 null snapshot 自动安全验证/修复路径：与 R1「fail-closed、不自动回退、不删除」冲突；保留 fail-closed（提示/同意/撤回返回失败；留存跳过 error/failed++），运维显式修复 snapshot 后恢复。
  4. 留存删除关联 AuditLog 行时间边界：与 R1「留存删除现存过期 Interview 行同事务删除关联审计行」一致；delete-policy 无 Interview 行仅通用 AuditLog expiresAt 清理。后续如需“审计独立于访谈留存期”另行设计。
  5. pending tmp 归属证明：实现不创建 tmp，直接独占创建最终文件；无 pending tmp 所有权问题。清理仍防御性处理 tmp。
- 推进决定：DR-011（按 R1 v15 已批准契约进入 BUILD；残存项为已知风险/后续硬化）。
