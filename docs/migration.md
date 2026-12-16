# 从博客迁移到独立 SDK

[路线图](../ROADMAP.md) · [验收矩阵](validation.md)

参考仓库为 [WinriseF/2025-blog-public](https://github.com/WinriseF/2025-blog-public)，固定对照提交 `6e4cc131498edea36d2181e00b0c95b8969329ea`。在包含该提交的检出目录中，用 `git show 6e4cc13:src/lib/codex-session/token-usage.ts` 即可核对当时的用量逻辑。

这里固定的是行为基线。博客尚未接入 SDK。下述迁移步骤供以后评估。新仓库不通过相对路径导入博客、不把真实历史作为测试数据，也不要求使用者取得博客检出目录。

## 迁移清单

下表源码路径相对 `src/lib/codex-session/`，测试路径相对 `tests/codex-session/`。

| 顺序 | 现有实现 | SDK 交付 | 参考测试 |
| --- | --- | --- | --- |
| 1 | `jsonl-reader.ts`、`record-utils.ts` | 分块读取、记录边界、错误恢复 | `jsonl-reader.test.ts` |
| 2 | `session-metadata.ts`、`summary-parser.ts` | 字段提取、会话身份、分支与模型 | `summary-parser.test.ts` |
| 3 | `token-usage.ts` | 步骤配对、计数来源、完整性 | `token-usage.test.ts` |
| 4 | `activity-analysis.ts`、`tool-record.ts`、`process-tracker.ts`、`performance.ts` | 工具关联、并行区间、首响应与回合耗时 | `activity-analysis.test.ts`、`performance.test.ts`、`parser.test.ts` |
| 5 | `collection.ts`、`storage.ts`、`performance.ts` | 从摘要计算分组统计、分位数、速率和文件占用 | `collection.test.ts`、`performance.test.ts` |
| 6 | `trajectory.ts`、`trajectory-reader.ts`、`file-evidence.ts`、`patch-analysis.ts` | 轨迹、按需下钻、读写证据 | `trajectory.test.ts`、`file-evidence.test.ts`、`patch-analysis.test.ts` |
| 7 | `archive/`、`session-compression.ts` | 存储诊断、媒体位置、归档校验 | `archive.test.ts`、`archive-audit.test.ts`、`session-compression.test.ts` |

## 不可丢失的行为

**Token 对账。** 旧格式只在累计总数变化时考虑单步样本。响应级记录按有效的 response ID 去重。同一回合内，输入、缓存输入、缓存写入、输出、推理输出和总量六项都相同才可一对一配对。到达顺序允许颠倒，两个数值相同的独立调用不能被合并。推理量属于输出，不能再加到总数上。

**累计回退。** 旧累计下降时用有效单步重建，记录诊断。只有响应流覆盖旧样本、线程总量不小于已知步骤之和且满足已有累计约束时，才采用线程累计。日志可能从中间开始，无法归属的差额单列。不能把未知模型归给最后一个模型。

**执行证据。** 允许结果先于调用到达。区分外层执行批次、内层逻辑工具和续接任务。共享一个结果不足以证明每个子命令成功。并行区间取并集，跨模型步骤时先裁剪。优先采用明确记录的耗时。

**原始位置。** 保留物理顺序和字节范围。消息镜像只在可证实的同一回合内一对一关联。搜索命中不能证明读取过某个文件，失败的补丁不计为成功变更。日志内的代码仅作静态数据处理。

## 多会话计算边界

`summarizeMany` 按文件返回结果。`createSessionDatabase` 已支持常驻摘要、按模型与目录聚合 Token、存储统计和分页查询。需要日期筛选时，宿主可在 Worker 中使用 `createTimeline` 的 import、query 和 storageRanking，日期、项目归一化及静态嵌套调用分析均可使用默认实现或由宿主覆盖。

1. 单文件读取时，Rust 投影字段和对账，TypeScript 生成轻量事件，Rust 关联回合和执行批次。适配器把步骤及回合写入可恢复摘要。
2. 导入结束后，Worker 将摘要写入常驻索引，只向 UI 发送文件卡片和汇总。筛选时按文件、步骤、回合分别计算。仅移动日期范围时复用全时段图表，替换文件时使缓存失效。
3. 刷新目录时按相对路径、文件大小和修改时间复用未变化摘要。普通目录无法证明旧前缀未变，变更文件整份重读。有可靠追加保证的宿主可以用 timeline.follow 只读后缀。

可直接调用 timeline.import 依次导入文件。需要缓存或明细时可使用 analyze、timelineFile 和 put。适配器需保留以下差异的处理依据。

- 旧版 `meta.models` 只收集 `turn_context`，SDK 还收集会话和响应记录中的模型。使用 `meta.turnModelIndices?.map(i => meta.models[i])` 还原旧版顺序，最后一项作为默认模型。
- 旧版 `warningCount` 排除信息提示。读取 `diagnostics.warningCount`，在样例截断前累计，`TOKEN_TOTAL_DECREASED` 仅计为信息。不可直接拿 `diagnostics.count` 作为警告数。
- SDK 的 `tokenUsage.steps` 映射到博客的 `tokenUsage.samples` 时保留步骤来源、时间、模型、目录和工具关联。未知耗时不参与耗时占比的计算，单独报告覆盖率。

## 留在宿主的内容

`src/app/toolbox/codex-session/` 的页面、筛选交互、图表、虚拟列表、目录授权、缓存更新、文件下载和价格配置都保留。目录中的每个实际文件只统计一次，存储口径使用导入文件的实际字节数，压缩文件按压缩后的大小计。跨项目文件的唯一主项目归属由宿主决定。

SDK 默认用随包提供的 Acorn 按参考实现的规则静态展开嵌套工具调用，可用 decodeExec 提供宿主策略。根入口的 inspectTrace 仅确认有明确成功证据的 read_file 和补丁事件。需要镜像合并、命令分类、续接、完整轨迹和文件证据时，使用[单会话审计](api.md#单会话审计)。对应的 `/audit` 子入口还提供费用计算、精简副本检查和 Markdown 导出。宿主提供价格表、交互和显示策略。

时间线和详情共享 Rust 的记录边界、Token 对账和时间区间计算。详情通过 audit_v1 调用 Rust 构造工具和消息关联、归并路径、计价并核对导出前后的工具关系。JS 解析选中的 JSON 正文和脚本、还原输出对象、比较原文并执行导出。npm 包中已包含这些模块。仅替换一个 session.wasm 文件无法提供完整详情。

## 切换和回退

1. 用新编写的合成样本分别跑旧版和 SDK，比较稳定字段、位置和诊断。不要把本地路径、随机 ID 或中文提示文案当作等价条件。
2. 在测试中并行对照两套结果。如决定切换，正常路径可使用 SDK。投影截断、损坏行或分析失败时按文件回退。常驻索引不可用时将完整摘要交给旧版聚合器。Zstd 文件仍需要解压模块。
3. 更换摘要结构或统计口径时更新缓存版本。对同一输入保留一个明确的解析版本，避免混用新旧计数。
4. 单文件详情和搜索使用 indexedRecords，必要时回退到原有 JSONL 解析器。单文件 CSAR1 归档以解压后的 JSONL 为输入，导出前重新校验。多文件联合归档由 SDK 提供。源文件始终保持只读。

## 边界样例

- 只有 `thread_source.parent_session_id` 的元数据也要保留父会话 ID，标记可能继承。
- `{"type":"a"}\r` 文件末尾没有 LF，非空记录的 `byteEnd` 为 13。换成 CRLF 时为 12，`lineEnd` 为 14。单独的空 CR 行不产生记录。
- Token 计数按非负安全整数校验，`1.0` 和 `1e2` 分别接受为 1 和 100。单条用量不合法时跳过并标记不完整。多个有效步骤求和越界则终止任务。
