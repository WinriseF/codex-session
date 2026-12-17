# 从博客迁移到独立 SDK

[路线图](../ROADMAP.md) · [验收矩阵](validation.md)

参考仓库为 [WinriseF/2025-blog-public](https://github.com/WinriseF/2025-blog-public)，固定对照提交 `6e4cc131498edea36d2181e00b0c95b8969329ea`。在包含该提交的检出目录中，用 `git show 6e4cc13:src/lib/codex-session/token-usage.ts` 即可核对当时的用量逻辑。

这里固定的是行为基线。博客尚未接入 SDK。下述迁移步骤供以后评估。新仓库不通过相对路径导入博客、不把真实历史作为测试数据，也不要求使用者取得博客检出目录。

## 15 项计算职责

把原先七组对照按计算职责展开。编号用于验收，同一套 Rust 核心由多个入口复用。第一列的文件在参考仓库 `src/lib/codex-session/` 下。Rust 路径相对 `crates/session-core/src/`，测试列对应 SDK 的 `tests/*.test.mjs`。各行还需要运行时适配器，应用只需使用公开的 npm 接口。

| 编号与参考 JS | Rust / WASM 计算 | SDK 的 TS 或平台职责 | 回归测试 |
| --- | --- | --- | --- |
| 01 输入 · jsonl-reader | reader 分块校验、定位、恢复。浏览器 zstd.wasm 解码 | 流、取消、Blob 原始长度校验、Gzip 和 Node 原生 Zstd | sdk、compression |
| 02 元数据 · session-metadata / summary-parser | analysis 提取身份、模型、项目目录、继承关系和记录构成 | 输入身份与错误提示 | inspection、sdk |
| 03 用量 · token-usage | analysis/usage 对账、累计回退、可见输出与未分配差额 | 将步骤映射到旧字段 | differential、sdk |
| 04 响应性能 · performance | timeline/activity 和 timeline 关联回合、首响应、分位数、端到端速率 | 日期解析和显示 | timeline、inspection |
| 05 步骤活动 · activity-analysis / parser | timeline/activity 裁剪并行区间，audit/tools 分配消息、推理条目和步骤工具 | 提交轻量标记并还原时间字符串 | timeline、audit |
| 06 工具与进程 · exec-parser / tool-record / process-tracker | audit/tools 和 timeline/activity 判断命令与续接，关联乱序结果、执行批次、进程状态 | Acorn 静态展开，提取结果头、句柄和预览 | audit、timeline |
| 07 Shell · shell-analysis / command-semantics | Tree-sitter WASM 生成语法树，audit/command 分词、判断类别与子命令 | 遍历树、选择方言、生成摘要 | audit、check-grammars.mjs |
| 08 文件证据 · file-evidence / patch-analysis | audit/files 与 patch 展开路径、归并读写和移动、统计增删 | 还原 diff 原文、来源和显示顺序 | audit、trace |
| 09 轨迹 · trajectory | audit/trajectory 按回合配对镜像、排序和建立父子关系 | 组装预览、附件和跳转目标 | audit |
| 10 搜索与下钻 · trajectory-reader / detail | trace 和 audit/search 按字段匹配、行号去重、三字节片段索引与常驻分页 | 选择可见字段、按字节切片和展示原文 | trace、audit |
| 11 多会话 · collection / summary-parser | database 与 timeline 常驻索引、模型日期筛选、项目主归属、分组和增量替换 | 输入版本、时区与项目键，验证追加保证 | database、timeline、tail、refresh |
| 12 文件存储 · storage | database 与 timeline 分桶、P50/P95、大文件、前五/前十占用及七种排序 | 提供物理大小、选择筛选条件 | database、timeline |
| 13 费用 · api-cost | audit/pricing 匹配别名与上下文分档、核算单步与累计费用 | 使用方传入价格，SDK 验证输入 | audit |
| 14 媒体与原件归档 · archive 的扩展 | media 和 media/archive 校验 Base64、提供可移植哈希、计算重复距离、跨文件复用、清单与还原校验。独立的 session-images 计算图片特征并校验 WebP 副本 | Node 默认以原生 SHA-256 增量计算摘要，按范围组装 Blob 并校对整文件摘要 | archive、images |
| 15 精简副本 · archive / session-compression | session-wasm 计算输入指纹，audit/archive 配对、判断规则、累计候选字节、生成预设、核对工具拓扑与空间分布 | 核对源版本、保留选择和数字原文、改写、对照正文、导出 JSONL 或 Markdown | audit |

`npm run verify` 同时运行上述 SDK 测试、语法树对照、大流和安装包检查。安装包的 Worker 使用独立的时间线与详情搜索实例。多会话列表无需建立全文索引，搜索结束后应释放单独的索引。

## 不可丢失的行为

**Token 对账。** 旧格式只在累计总数变化时考虑单步样本。响应级记录按有效的 response ID 去重。同一回合内，输入、缓存输入、缓存写入、输出、推理输出和总量六项都相同才可一对一配对。到达顺序允许颠倒，两个数值相同的独立调用不能被合并。推理量属于输出，不能再加到总数上。

**累计回退。** 旧累计下降时用有效单步重建，记录诊断。只有响应流覆盖旧样本、线程总量不小于已知步骤之和且满足已有累计约束时，才采用线程累计。日志可能从中间开始，无法归属的差额单列。不能把未知模型归给最后一个模型。

**执行证据。** 允许结果先于调用到达。区分外层执行批次、内层逻辑工具和续接任务。共享一个结果不足以证明每个子命令成功。并行区间取并集，跨模型步骤时先裁剪。优先采用明确记录的耗时。

**原始位置。** 保留物理顺序和字节范围。消息镜像只在可证实的同一回合内一对一关联。搜索命中不能证明读取过某个文件，失败的补丁不计为成功变更。日志内的代码仅作静态数据处理。

## 多会话计算边界

`summarizeMany` 按文件返回结果。`createSessionDatabase` 已支持常驻摘要、按模型与目录聚合 Token、存储统计和分页查询。需要日期筛选时，宿主可在 Worker 中使用 `createTimeline` 的 import、query 和 storageRanking，日期、项目键及静态嵌套调用分析均可使用默认实现或由宿主覆盖。

1. 单文件读取时，Rust 投影字段和对账，TypeScript 生成轻量事件，Rust 关联回合和执行批次。适配器把步骤及回合写入可恢复摘要。
2. 导入结束后，Worker 将摘要写入常驻索引，只向 UI 发送文件卡片和汇总。筛选时按文件、步骤、回合分别计算。仅移动日期范围时复用全时段图表，替换文件时使缓存失效。
3. 刷新目录时按相对路径、文件大小和修改时间复用未变化摘要。普通目录无法证明旧前缀未变，变更文件整份重读。有可靠追加保证的宿主可以用 timeline.follow 只读后缀。

可直接调用 timeline.import 依次导入文件。需要缓存或明细时可使用 analyze、timelineFile 和 put。适配器需保留以下差异的处理依据。

- 旧版 `meta.models` 只收集 `turn_context`，SDK 还收集会话和响应记录中的模型。使用 `meta.turnModelIndices?.map(i => meta.models[i])` 还原旧版顺序，最后一项作为默认模型。
- 旧版 `warningCount` 排除信息提示。读取 `diagnostics.warningCount`，在样例截断前累计，`TOKEN_TOTAL_DECREASED` 仅计为信息。不可直接拿 `diagnostics.count` 作为警告数。
- SDK 的 `tokenUsage.steps` 映射到博客的 `tokenUsage.samples` 时保留步骤来源、时间、模型、目录和工具关联。未知耗时不参与耗时占比的计算，单独报告覆盖率。

## 留在宿主的内容

`src/app/toolbox/codex-session/` 的页面、筛选交互、图表、虚拟列表、目录授权、缓存更新、文件下载和价格配置都保留。目录中的每个实际文件只统计一次，存储口径使用导入文件的实际字节数，压缩文件按压缩后的大小计。宿主指定项目键。Rust 优先使用文件项目，未知时按已知项目的步骤数归属，并列时取最先达到最高计数的项目。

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
