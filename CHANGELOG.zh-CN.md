[English](CHANGELOG.md) | **简体中文**

# Changelog

本项目所有值得记录的变更都在此归档。格式遵循
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/)，项目遵守
[语义化版本](https://semver.org/spec/v2.0.0.html)。

## [0.2.0] — 2026-07-05

成熟版本：图现在以事件溯源方式架设在一条可验证的 Evidence
链之上，具备持久化、一个 CLI，以及独立验证。

### Added

- **事件溯源内核。** 每一个受治理的行为（create、transition、dependency、
  资源 claim/release）都被铸造为一条 `octopus-evidence` Evidence，并
  提交到一条单一的防篡改审计链上。整个工作图是对该链的一次
  确定性折叠（fold）——没有任何东西是在未先成为
  evidence 的情况下被存储的。
- **`exportAuditTrail()` / `WorkStateGraph.restore()`**——导出完整的
  `{ evidence, chain }`，并据此重建一个逐字节相同的图。
  `restore()` 在折叠之前先验证；被篡改的 trail 会抛出异常。
- **`verifyAuditTrail(trail, secret?)`**——审计方的独立校验：
  链的衔接、每条 Evidence 的完整性，以及 link↔evidence 的绑定。
- **JSONL 持久化**（`octopus-workstate/storage/jsonl`）：`saveJsonl` /
  `loadJsonl` / `serializeAuditTrail` / `parseAuditTrail`。磁盘上的文件
  就是那条只追加的审计链——每行一条 `{evidence, link}`，可 git diff。
- **CLI**（`octopus-workstate` 可执行程序）：`add`、`link`、`transition`、`ready`、
  `list`、`show`、`history`、`claim`、`release`、`verify`、`init`，带 `--json`
  输出和 `WORKSTATE_SECRET` 加密钥。加载被篡改的存储会被拒绝；
  `verify` 会干净地报告篡改（退出码 1）。
- **资源认领（Resource claims）**——`claim` / `release` / `claims` / `claimant` 将有限
  资源建模为受审计的租约（重复认领会失败；释放即释放）。

### Notes

- `verify` 与完整性加密钥对哈希链的局限性保持诚实：加密钥的 HMAC
  证明的是抗伪造性，而非*完整性（completeness）*——尾部截断只有
  在与保留的头部/锚点比对时才可检测（在测试和 DESIGN.md 中有覆盖）。
- 仍然是零第三方运行时依赖；唯一的运行时依赖是
  第一方的 `octopus-evidence`。

## [0.1.0] — 2026-07-04

### Added

- 初始的受治理工作状态图：`WorkStateGraph`，带一个合法的状态机
  （`proposed → ready → claimed → in_progress → done`，外加 `blocked` / `failed`
  / `cancelled`）、一个带环拒绝的依赖图、一个被阻塞项门控的
  `ready()` 队列、以 evidence 链接的状态转移、`history()` 与 `verify()`。
- 领域契约：`WorkItem`、`WorkState`、`StateTransition`、
  `DependencyEdge`、`DecisionLink`、`EvidenceRef`、`ResourceClaim`、`Actor`。
- 遵循 house 标准的脚手架、测试，以及 `triage` 示例。

[0.2.0]: https://github.com/octoryn/octopus-workstate/releases/tag/v0.2.0
[0.1.0]: https://github.com/octoryn/octopus-workstate/releases/tag/v0.1.0
