# SDK 接入与迁移指南

[路线图](../ROADMAP.md) · [验收矩阵](validation.md)

多会话看板使用 `createTimeline()`，单文件详情使用 `/audit` 的 `analyzeDetail()`。应用负责选择文件和展示结果。SDK 通过公开接口完成计算，调用示例见[接口文档](api.md)。

Rust 应用可通过 [原生读取器](native.md) 直接传入字节流。摘要与时间线不要求 JavaScript 运行时。开启 scripts 后使用 Oxc 解析复杂脚本并支持分页详情，开启 shell 后使用本机 Tree-sitter 语法库。下表列出的是 npm 使用的绑定路径。

## 从稳定版升级

从 `0.2.0` 或 `0.3.0` 升级时，使用 `npm install --save-exact @winrisef/codex-session@0.3.1` 固定版本。四个入口与 `0.3.0` 一致。相比 `0.2.0`，新增的 `/analytics` 可在不初始化 WASM 的情况下处理已有结果。

1. 一次部署同一版的 JS、WASM、模块 Worker 和压缩语法资源。浏览器详情使用新的文本页，混用旧版 WASM 会导致初始化失败。
2. 重新导入原始文件，更新派生快照、详情和搜索索引。按返回的工具和进程 ID 关联证据，使用 `pricingConflict` 判断计价冲突。
3. 从 `0.2.0` 升级时，`parseDetail` 和 `analyzeDetail` 新增模型推断、性能指标、命令统计和可选费用。更新手写的模拟返回值。`searchTrace` 可接收流式输入，`estimateApiCost` 可接收计价所需的用量字段子集。
4. 从实际导出的 Blob 校验精简副本。需要回退时，恢复此前锁定的依赖及配套静态资源，并从原件重建该版本的索引。

## 15 项计算职责

下表列出每项功能的实现位置和对应测试。Rust 路径以 `crates/session-core/src/` 为基准，测试名称对应 `tests/*.test.mjs` 或注明的检查脚本。

| 功能 | Rust / WASM 计算 | SDK 的 TS 或平台职责 | 回归测试 |
| --- | --- | --- | --- |
| 01 输入 | reader 分块校验、定位、恢复。浏览器 zstd.wasm 解码 | 流、取消、Blob 原始长度校验、Gzip 和 Node 原生 Zstd | sdk、compression |
| 02 元数据 | analysis 提取身份、模型、项目目录、继承关系和记录构成 | 输入身份与错误提示 | inspection、sdk |
| 03 用量 | analysis/usage 处理记录配对、累计回退、可见输出与未分配差额。audit/tools/detail/steps 生成详情请求和用量 | 复用来源对象 | differential、sdk |
| 04 响应性能 | timeline/calendar 解析含时区的标准时间，timeline/activity 和 timeline 关联回合、首响应、分位数、端到端速率 | 非标准格式、本地时间与显示 | timeline、inspection |
| 05 步骤活动 | timeline/activity 裁剪并行区间，audit/tools 分配消息、推理条目和步骤工具 | 还原时间字符串和步骤引用 | timeline、audit |
| 06 工具与进程 | audit/exec 识别直接字面量调用，静态展开复杂表达式并维护每个输入独立的辅助函数。timeline/activity 提取结果头和运行状态，配合 audit/results、audit/tools 关联续接、乱序结果、执行批次和预览 | Acorn 提供语法树，恢复对象引用 | audit、timeline |
| 07 Shell | Tree-sitter WASM 生成语法树，audit/command 选择方言、分词、判断类别与子命令、识别管道和嵌套包装器、处理不完整脚本并生成摘要。audit/files 统计文件操作后执行命令筛选，分别计数可见命令和进程结果 | 加载语法、提取语法树范围和祖先 | audit、check-grammars.mjs |
| 08 文件证据 | audit/files 与 patch 定位读取参数、展开路径、归并读写和移动、统计增删，按需提取文件搜索所需的路径和行号 | 还原来源引用，按区域设置排序 | audit、trace、file-change、analytics |
| 09 轨迹 | audit/trajectory 按回合配对镜像、排序、建立父子关系并核对模型证据。audit/tools/detail 生成预览、附件数和跳转目标，可单独输出命令 | 按索引复用工具和步骤对象 | audit |
| 10 搜索与下钻 | trace、audit/rows 和 audit/search 提取可见字段、对话分页、匹配、行号去重、目录索引、常驻分页和多引用事件预览 | 按字节切片、按需加载和取消查询 | trace、audit、analytics、lifecycle、archive-integrity |
| 11 多会话 | database 与 timeline 常驻索引、紧凑快照生成与恢复、日期校验、默认项目键、模型日期筛选、项目主归属、分组和增量替换 | 输入版本、本地日历与自定义项目键，验证追加保证 | database、timeline、tail、refresh、rollout-collection、timeline-ranking |
| 12 文件存储 | database 与 timeline 分桶、P50/P95、大文件、前五/前十占用及七种排序，按核对后的 Token 排名 | 提供物理大小、选择筛选条件 | database、timeline、rollout-collection、timeline-ranking |
| 13 费用 | audit/pricing 分页核对累计与单步计数，匹配别名与上下文分档，按项目、日期与模型汇总步骤及费用 | 使用方传入价格与本地日期 | audit、analytics |
| 14 媒体与原件归档 | media 和 media/archive 校验 Base64、提供可移植哈希、计算重复距离、跨文件复用、清单与还原校验。独立的 session-images 计算图片特征并校验 WebP 副本 | Node 默认以原生 SHA-256 增量计算摘要，按范围组装 Blob 并校对整文件摘要 | archive、images、archive-integrity |
| 15 精简副本 | session-wasm 计算输入指纹，audit/rows 拼接跨页记录，audit/archive 提取预览和附件、配对、累计候选字节、处理脱敏和裁剪、保留原始数字、按范围编辑大图、核对附件下标和规则冲突、生成清单、核对工具关联、步骤、附件与空间分布 | 核对源版本、对照正文、按切片计划组装 JSONL 或 Markdown | audit、archive-policy、archive-integrity |

`npm run verify` 同时运行上述 SDK 测试、语法树对照、大流和安装包检查。安装包的 Worker 使用独立的时间线与详情搜索实例。多会话列表无需建立全文索引，搜索结束后应释放单独的索引。

## 不可丢失的行为

**Token 统计。** 旧格式只在累计总数变化时考虑单步样本。响应级记录按有效的 response ID 去重。同一回合内，输入、缓存输入、缓存写入、输出、推理输出和总量六项都相同才可一对一配对。到达顺序允许颠倒，两个数值相同的独立调用不能被合并。推理量属于输出，不能再加到总数上。

**累计回退。** 旧累计下降时用有效单步重建，记录诊断。只有响应流覆盖旧样本、线程总量不小于已知步骤之和且满足已有累计约束时，才采用线程累计。日志可能从中间开始，无法归属的差额单列。不能把未知模型归给最后一个模型。

**分页事件。** 从 `0.3.0` 升级到 `0.3.1` 后，重新分析日志并清空旧搜索索引。重点检查[异步助手消息、MCP 调用](codex-rollout.md#分页消息与工具结果)和[文件变更](codex-rollout.md#文件变更)。搜索同一份文件时复用当前的 `File` 对象。

**文件读取统计。** `nl` 带明确路径时纳入读取审计。Shell 读取只计有已识别文件路径的命令。旧版结果可能漏计 `nl` 和 `cat -n` 的文件，也可能多计重定向目标和管道中只消费标准输入的过滤命令。Shell 的输入、输出及错误重定向均不作为命令文件参数。重新生成文件审计及路径索引后再对比。

**执行证据。** 允许结果先于调用到达。区分外层执行批次、内层逻辑工具和续接任务。共享一个结果不足以证明每个子命令成功。进程 ID 在输出收取后可能复用，升级后重新分析原始记录，刷新工具、文件读取状态和续接次数。并行区间取并集，跨模型步骤时先裁剪。优先采用明确记录的耗时。

**升级工具关联规则。** 升级后使旧的 `TimelineFile` 和详情摘要缓存失效，重新导入原始日志。已保存的辅助函数仅在单份输入内有效。外层调用的原始位置用于审计，子调用的静态输入可通过 `inspectTrace` 查看。未知参数、未打印的进程号、缺少定义的函数均不得凭输出猜测。共享返回只证明批次有结果。

**官方记录格式。** 更新解析规则前核对 [Codex 写入路径](codex-rollout.md)。重新生成时间线以应用回合的秒级起止时间和脚本状态。分页历史的命令完成项在 `inventory.commandOutcomes` 中单列，统计口径与逻辑进程不同。

**升级快照与审计。** 重新导入旧快照的源文件后再生成用量分组。摘要、详情和时间线用 `pricingConflict` 标记累计不足或等量分类冲突。目录总量逐文件计算步骤和加正的未分配差额。保留原始累计值，方便追溯差额。工具 ID 和进程 ID 是 SDK 返回的引用键，不要用原始 `callId` 拼接。重叠的同名调用保留歧义诊断。脚本正常结束不等于内部命令成功，区分进程返回和命令输出正文。按日筛选纳入乱序记录，显式零耗时不回推。导出核验必须传入实际要保存的 Blob。

**原始位置。** 保留物理顺序和字节范围。消息镜像只在可证实的同一回合内一对一关联。搜索命中不能证明读取过某个文件，失败的补丁不计为成功变更。日志内的代码仅作静态数据处理。

## SDK 与宿主的分工

| 位置 | 应该放在这里的工作 |
| --- | --- |
| `crates/session-core` | JSONL 校验和位置、Token 统计、时间线、工具与文件证据、计价、精简和导出核对。原生和 WASM 共用计算规则 |
| `crates/session-native` | 适配 Rust 字节流、解压、进度与取消。按特性启用 Oxc 和原生 Tree-sitter |
| `crates/session-wasm`、`src/` | 绑定调用、分页、File / Blob 和流、Worker、取消、宿主时间与区域设置、Acorn 和 Tree-sitter 语法树、恢复 JS 对象引用 |
| SDK 的 `/analytics` | 同步处理已有数组、Map、卡片、筛选和编辑状态。独立加载无需 WASM。查询传入的时间线时复用其索引 |
| 宿主应用 | 用户选取或拖入目录、授权、输入版本、调度和释放、价格表、界面与下载。仅通过[公开入口](api.md)使用 SDK |

把影响用量计算、去重或证据判定的规则放进 Rust，配套合成回归用例。已有 JS 数据的简单汇总可以留在 `/analytics`。迁移前比较序列化的成本与实际收益，保留同步调用方式。共享模型、状态与规则从 Rust 生成，见[绑定说明](architecture.md#wasm-绑定)。

## 多会话计算边界

1. 单次处理多个独立来源可用 `summarizeMany`。按精确目录或模型查询常驻摘要可用 `createSessionDatabase`。需要日期、工具区间或回合统计时用 `createTimeline`。
2. `timeline.import` 按顺序读取流或输入工厂。`timeline.importFiles` 接收 File 和 Blob，成功项按完成顺序提交，结果按输入顺序返回。两者均可用 Rust 紧凑快照，省去完整执行列表。需要来源或执行明细时用 `analyze`，再用 `timelineFile` 和 `put` 提交。
3. 步骤和回合可以留在 Worker。主线程可接收 `sessionCard` 和筛选结果。文件大小按原始输入字节统计，压缩文件只计压缩后大小。默认按文件目录确定主项目，目录未知时取步骤数最多的已知项目，并列取最先达到最高计数者。Token 按步骤归属。旧卡片需要重新生成 `projectKeys`，保留混合文件中的未知步骤项目。
4. `/audit` 的 `usageBuckets` 在 Rust 中核对单份文件并按项目、本地日期、明确模型和价格分档。`/analytics` 的 `usageBreakdown` 汇总已有分组。不要从预览推断步骤模型，展示用的推断值不参与计价。
5. 日志始终是数据来源。SDK 不持久化文件句柄或原文。宿主若复用统计，只保存必要的派生值及版本。用户再次提供目录后校验版本，未知或变更的文件整份重读。只有能保证旧前缀完全不变时才用 `timeline.follow`。需要随机读取正文时，宿主显式选择 `parseDetail` 并管理解压快照的寿命。

### 旧字段映射

- `meta.models` 也收集会话和响应记录中的模型。用 `meta.turnModelIndices?.map(i => meta.models[i])` 还原旧版 `turn_context` 顺序，最后一项作为展示默认值。
- 警告数使用 `diagnostics.warningCount`，在样例截断前累计。`TOKEN_TOTAL_DECREASED` 属于信息提示，`diagnostics.count` 包含这类提示。
- 将 `tokenUsage.steps` 映射为旧版 `tokenUsage.samples` 时保留来源、时间、模型、目录和工具关联。未知耗时不参与耗时占比，单独报告覆盖率。

## 切换和回退

1. 先在 SDK 内独立验证合成样本、公开契约和安装包。涉及大文件或解析口径的改动再做[本地数据验证](validation.md#本地数据验证)。比较稳定字段、字节位置、覆盖率和诊断级别。
2. SDK 发布并确认目标版本可安装后，宿主再升级依赖，整体更新同一构建的 JS、WASM、语法资源与派生统计版本。回退时同时恢复这组资源，从源文件重建不兼容的摘要。
3. 读取失败时保留该来源上次成功提交的结果，标明版本。覆盖不足时检查诊断或按需读取原始范围。根入口 `inspectTrace` 查位置和明确的文件证据，完整关联用[单会话审计](api.md#单会话审计)。避免在宿主重复实现解析规则。
4. 原件归档用 CSAR1。需要删减内容时另行生成精简副本并复核。源文件保持只读。

## 边界样例

- 只有 `thread_source.parent_session_id` 的元数据也要保留父会话 ID，标记可能继承。
- `{"type":"a"}\r` 文件末尾没有 LF，非空记录的 `byteEnd` 为 13。换成 CRLF 时为 12，`lineEnd` 为 14。单独的空 CR 行不产生记录。
- Token 计数按非负安全整数校验，`1.0` 和 `1e2` 分别接受为 1 和 100。单条用量不合法时跳过并标记不完整。多个有效步骤求和越界则终止任务。
