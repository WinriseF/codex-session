# 从博客迁移到独立 SDK

[路线图](../ROADMAP.md) · [验收矩阵](validation.md)

参考仓库为 [WinriseF/2025-blog-public](https://github.com/WinriseF/2025-blog-public)，固定对照提交 `6e4cc131498edea36d2181e00b0c95b8969329ea`。在包含该提交的检出目录中，用 `git show 6e4cc13:src/lib/codex-session/token-usage.ts` 即可核对当时的用量逻辑。

这里固定的是行为基线。新仓库不通过相对路径导入博客、不把真实历史作为测试数据，也不要求使用者取得博客检出目录。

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

## 多会话计算边界（M3 计划）

`summarizeMany` 按文件返回结果。`createSessionDatabase` 已支持常驻摘要、按模型与目录聚合 Token、存储统计和分页查询。日期分组、项目归一化和工具回合统计仍待接入。博客的 `SessionSummary` 还依赖 `activity`、`performance` 和每一步的工具数据。切换前需补齐以下两层计算。

1. 生成**单文件摘要**时，Rust 在同一遍读取中收集元数据、Token、回合和工具证据，结束时完成配对、区间合并和统计。摘要需保留重新分组所需的步骤与回合数据。普通目录加载不额外调用 `scan`，也不让旧版 JS 再解析一遍正文。
2. 进行**跨文件聚合**时，宿主提供文件标识、实际大小、分组键、日期边界和筛选条件。SDK 按文件、步骤、回合各自的粒度计算结果。更改筛选只使用已有摘要。时间范围和模型筛选不得把无法归属的 Token 强行分摊到步骤。

适配器需保留以下差异的处理依据。

- 旧版 `meta.models` 只收集 `turn_context`，SDK 还收集会话和响应记录中的模型。使用 `meta.turnModelIndices?.map(i => meta.models[i])` 还原旧版顺序，最后一项作为默认模型。
- 旧版 `warningCount` 排除信息提示。读取 `diagnostics.warningCount`，在样例截断前累计，`TOKEN_TOTAL_DECREASED` 仅计为信息。不可直接拿 `diagnostics.count` 作为警告数。
- SDK 的 `tokenUsage.steps` 映射到博客的 `tokenUsage.samples` 时保留步骤来源、时间、模型、目录和工具关联。未知耗时不参与耗时占比的计算，单独报告覆盖率。

## 留在宿主的内容

`src/app/toolbox/codex-session/` 的页面、筛选交互、图表、虚拟列表、目录授权、缓存更新、文件下载和价格配置都保留。目录中的每个实际文件只统计一次，存储口径使用导入文件的实际字节数，压缩文件按压缩后的大小计。跨项目文件的唯一主项目归属由宿主决定。

已有的 Tree-sitter 语法和 Acorn 分析先通过适配器复用。除非有实际测量或兼容性需求，不重新实现语法引擎。

## 切换和回退

1. 用新编写的合成样本分别跑旧版和 SDK，比较稳定字段、位置和诊断。不要把本地路径、随机 ID 或中文提示文案当作等价条件。
2. 在测试中并行对照两套结果。目录摘要通过验收前，博客继续使用旧版。切换后正常路径只运行 SDK，发生不兼容时整份摘要回退，禁止用零补齐缺失指标。
3. 更换摘要结构或统计口径时更新缓存版本。对同一输入保留一个明确的解析版本，避免混用新旧计数。
4. 单文件详情、搜索和归档分别切换。发现差异时可以切回上一版，源文件始终保持只读。

## 边界样例

- 只有 `thread_source.parent_session_id` 的元数据也要保留父会话 ID，标记可能继承。
- `{"type":"a"}\r` 文件末尾没有 LF，非空记录的 `byteEnd` 为 13。换成 CRLF 时为 12，`lineEnd` 为 14。单独的空 CR 行不产生记录。
- Token 计数按非负安全整数校验，`1.0` 和 `1e2` 分别接受为 1 和 100。单条用量不合法时跳过并标记不完整。多个有效步骤求和越界则终止任务。
