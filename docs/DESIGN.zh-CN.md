[English](DESIGN.md) | **简体中文**

# 设计

`octopus-workstate` 将一个任务建模为**一条可验证的状态溯源链**，而不是一行可变的状态记录。本文解释其余一切都由之推导而来的那一个架构决策。

## 核心的反转：链*就是*存储

一个传统的追踪器保存一张条目表，并在其旁——作为一种附带的好意——保存一份变更日志。表是真相来源；日志是你但愿没人去编辑的一个影子。

`octopus-workstate` 把这个反转过来。**审计链是唯一的真相来源，而工作图是对它的一次确定性折叠（fold）。** 没有任何东西是在未先被铸造为 Evidence 的情况下被存储的：

```
act (create / transition / link / claim)
  → createEvidence(...)              // canonical, hashable (octopus-evidence)
  → nextLink(chain, evidence.id)     // one tamper-evident chain link
  → #apply(evidence)                 // fold into visible state (items, deps, claims)
```

每一个可见的属性——一个条目的状态、它的负责人、依赖边、资源租约——都是通过将链回放（replay）经过同一个 reducer（`#apply`）重建出来的。同一个 reducer 既在实时运行（当你变更时），也在恢复时运行（当你重新加载时），因此一个图和它经过一轮往返得到的副本是逐字节相同的。

### 为什么这很重要

- **持久化既简单又诚实。** `exportAuditTrail()` 产出 `{ evidence, chain }`；那*就是*全部状态。磁盘上的 JSONL 每行一条 `{evidence, link}`——只追加、可 git diff，并且不可能在不破坏链的情况下“编辑一个状态”。
- **验证是独立的。** `verifyAuditTrail(trail, secret?)` 会重新校验链的衔接、每条 Evidence 的完整性，以及两者之间的绑定（每个 link 都按顺序提交其 Evidence 的 id）。审计方可以运行它，而无需信任存储该文件的任何人。`restore()` 在折叠*之前*先验证，因此被篡改的文件会抛出异常，而不是悄悄加载。
- **不存在“信任数据库”的攻击面。** 因为状态是派生出来的，所以不存在绕过链的特权写入路径。要改写历史，你必须伪造链——而 secret（在加密钥模式下）或哈希衔接（始终）会使之可被检测。

## 状态机

条目经过一个固定的生命周期；只有合法的迁移才被允许（`LEGAL_TRANSITIONS`）：

```
proposed ──▶ ready ──▶ claimed ──▶ in_progress ──▶ done
   │           │          │             │
   └─▶cancelled└─▶blocked └─▶ready      ├─▶ failed ──▶ ready | cancelled
                                        └─▶ blocked ──▶ ready
```

`done` 和 `cancelled` 是终态。创建是特殊的迁移 `null → proposed`，由一个 `work-item-created` 行为承载，其 Evidence 内容同时也保存了条目的标题和 `origin`——因此条目仅凭链本身就可以完全重建。

## 就绪队列

`ready()` 返回符合条件的条目——那些处于 `proposed`/`ready`、且其每一条 `blocks` 依赖都为 `done` 的条目。这就是 beads 形态的“拉取队列”，agent 从中取活。依赖边本身也是被提交的行为（`dependency-added`），而 `blocks` 边之间的环会在建立链接时被拒绝（DFS 可达性检查）。

## 什么在链中、什么不在

**在链中（受治理、可验证）：** 条目创建、每一次状态迁移、依赖边、资源 claim/release。每一项都携带执行的 `Actor` 以及任何被引用的 `EvidenceRef`。

**刻意不建模的：** 执行（workstate 不运行任何东西）、调度、重试、评论、UI，以及自由格式的共享记忆。关于与编排引擎、agent 框架和 `octopus-blackboard` 的边界，见 [COMPETITIVE.md](COMPETITIVE.md)。

## 完整性模式

- **不加密钥（默认）：** 链使用规范化的 SHA-256 衔接。任何编辑都可被任何人检测到；它证明的是*完整性（integrity）*，而非*作者身份（authorship）*。
- **加密钥（`integritySecret`）：** Evidence 完整性和链链接都经过 HMAC。此时，没有 secret 就无法伪造、篡改或重排任何行为——而验证也需要它。这是用于对抗性场景的模式，在那里存储运营方并非完全可信。

### 一个诚实的局限

加密钥的 HMAC 证明的是抗伪造性，**而非完整性（completeness）**：一条加密钥链的一个有效*前缀*本身也是有效的，因此一个截断尾部的运营方，只有在与一个**保留的头部/锚点**（你上次追加时保留的那个 `(sequence, head)`）比对时才会被抓到。用一份导出自身内嵌的头部去验证它，无法抓到尾部截断——这是哈希链的一个特性，而非缺陷，并且在测试中有明确指出。检测截断是一个把锚点带外保留的问题，更高的层（例如一个中心化 vault）可以做到。

## 依赖

零第三方运行时依赖。唯一的运行时依赖是第一方的 [`octopus-evidence`](https://github.com/octoryn/octopus-evidence)（规范化哈希 + 防篡改链），也就是 Observe 和 Replay 所构建其上的同一个原语。与 `octopus-runtime`（`Principal` 作为一个 `Actor`）和 `octopus-observe`（一个 `Observation` id 作为 `DecisionLink.ref`）的互操作是**类型层面的**——不硬依赖于其中任何一个。
