# 从 Codex 写入代码核对会话格式

上游基线为 [openai/codex `07dbaa63`](https://github.com/openai/codex/commit/07dbaa63b2fbff7a0e8540b8ac07541613435d9f)。以下链接固定到同一提交。SDK 只依赖本仓库的实现与合成回归。升级基线时分别核对协议定义、发出事件的调用点、持久化条件和最终序列化结果。

## 一条记录怎样落盘

| 上游证据 | SDK 的处理 |
| --- | --- |
| [写入器](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/rollout/src/recorder.rs#L2318-L2357)给每行写入 UTC 时间和可选的 `ordinal`，展开记录，再写换行。 | `Location.sequence` 仍按输入的物理记录编号，不用 `ordinal` 替代行号、序号或字节范围。 |
| [记录枚举](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/history/src/rollout_payload.rs#L48-L95)与[响应封装](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/history/src/rollout_payload.rs#L261-L295)将协议项展开到 `payload`，响应可另带元数据和 ID 分配信息。 | `analysis/metadata.rs` 识别顶层类型。动态工具更新、代理通信及其元数据、保留上下文、风险评分、实时项只计入记录构成，不由类型名推断消息或消耗。 |
| [保存策略](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/rollout/src/policy.rs#L141-L224)选择持久化事件。[分页模式](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/rollout/src/policy.rs#L261-L308)保留更多完成项，命令输出允许被截断。 | 同一操作可有响应项和展示事件。缺少旧版 `exec_command_end` 不能单独说明命令丢失。事件数量、逻辑工具数、进程数分别统计。 |
| [文件选择](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/rollout/src/compression.rs#L1334-L1354)在同路径有普通和 Zstd 两份记录时优先普通文件。 | SDK 可独立读取两种文件。目录查询以调用方给出的文件标识为准。同名文件不一定内容相同，SDK 不会自行抛弃一份输入。 |
| [图片封装](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/rollout/src/image_envelope.rs#L88-L107)可以写入占位内容及顶层 `images` 指针、摘要、前缀等信息。 | 只把文件内确实存在的字节作为原始证据。外部资源不自动访问，封装出现次数只在本地核验中统计。尚未验证外置原图的独立还原。 |

## 回合与用量

- [事件别名](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/protocol/src/protocol.rs#L1593-L1605)允许读入 `turn_started` 和 `turn_complete`。默认写法是 `task_started` 和 `task_complete`。分析时统一行为，构成统计保留实际拼写。
- [开始和结束](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/protocol/src/protocol.rs#L2518-L2582)与[中断](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/protocol/src/protocol.rs#L4832-L4860)使用整数 Unix 秒。[计时实现](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/turn_timing.rs#L229-L248)独立测量毫秒耗时。时间线将秒转换为毫秒，详情返回 UTC 字符串。终止事件可补缺失的开始时间。保留明确的 `duration_ms`、`time_to_first_token_ms`，包括零。行时间是写入时刻。
- [用量协议](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/protocol/src/protocol.rs#L2656-L2705)定义逐响应的 `usage`、当前回合累计的 `turn_token_usage` 与线程累计的 `thread_token_usage`。[累计逻辑](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/state/session.rs#L265-L305)在回合变化时重置回合计数。三个计数不能相加。模型可缺失，当前写入器在能取得采样模型时优先记录该模型。
- [响应记账](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/session/mod.rs#L6526-L6552)和[不完整响应](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/session/mod.rs#L6445-L6476)说明有用量记录不保证响应正常结束。SDK 在 `analysis/usage.rs` 中按回合和完整分类计数与 `token_count` 一对一配对。模型缺失不外推价格。配对、冲突标志与目录汇总属于 SDK 的用量统计规则。
- [压缩项](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/history/src/lib.rs#L622-L642)中的 `latest_token_usage_record` 供[恢复线程](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/session/mod.rs#L2366-L2379)读取。嵌套快照和替换历史不能再算一次请求。

## 工具与命令

1. [输出序列化](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/context.rs#L673-L698)将单一文本块折成字符串，多块保留数组。[协议](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/protocol/src/models.rs#L2377-L2405)中 `success` 是内部元数据，不能要求每份日志都包含此字段。
2. [普通命令头](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/context.rs#L619-L646)可以包含退出码、进程会话 ID、耗时和原始 Token 数。正文分隔行后出现的类似文本不作为进程头。
3. [Code Mode 状态](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/code_mode/mod.rs#L325-L339)分为运行、完成、失败、终止。[返回格式](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/code_mode/output.rs#L19-L74)把脚本耗时写在首块，可附带内部耗时和开销。只采用外层总耗时。[等待处理器](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/code_mode/wait_handler.rs#L151-L225)沿用脚本返回格式。显式的 Cell 等待可以延续已确认的打印来源，Cell 本身不能证明存在可写入的进程。脚本失败或终止不能证明某个子命令失败。
4. [打印回调](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/code-mode-runtime/src/runtime/callbacks.rs#L80-L101)调用[文本序列化](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/code-mode-runtime/src/runtime/value.rs#L20-L39)。字符串直接作为文本，普通对象可转为 JSON。两者写出的字节可能完全一样，因此仅凭结果行无法区分 `text(r.output)` 与 `text(r)`。
5. [嵌套返回对象](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/context.rs#L566-L594)的 `chunk_id` 可缺失。[拦截补丁的路径](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs#L252-L271)可以没有进程 ID 和退出码。SDK 对打印 JSON 保守要求完整打印来源及可识别的进程结构。缺证据时保持未知。单独打印的 ID 按独立规则检查。
6. [命令完成项](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/events.rs#L574-L604)使用 [CommandExecutionItem](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/protocol/src/items.rs#L329-L370) 和[状态枚举](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/protocol/src/items.rs#L284-L301)。`inspect` 与合并检查按物理记录统计状态、冲突、有效退出码和耗时覆盖，不保留命令正文。[嵌套调用](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/code_mode/delegate.rs#L414-L429)另有运行时 UUID。仅同回合、同命令文本或相邻位置不足以把这条记录归到某个源码子调用。

## 进程 ID 有效期

统一执行器[分配和回收进程 ID](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/unified_exec/process_manager.rs#L442-L475)时检查当前占用。一份会话的不同进程可以先后得到同一数字。[输出收取逻辑](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/unified_exec/process_manager.rs#L1247-L1291)允许底层进程已经退出但还有输出待取。[后台结束事件](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/unified_exec/async_watcher.rs#L308-L354)携带原命令调用标识和进程 ID。[轮询返回](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/unified_exec/process_manager.rs#L1184-L1226)会区分仍可收取输出的会话与已经收取的退出码。

SDK 用以下规则区分这些证据。

- 同一回合、同一进程 ID 的 `CommandExecution` 只有在来源为 `unified_exec_startup`、事件有命令 ID、状态与退出码一致时，才作为两次使用之间的结束标记。它停止隐式续接。显式轮询仍能收取剩余输出。若后续启动的命令又明确返回此 ID，改由新命令持有。标记不能把退出码或文件结果指派给批次中的任一子命令。
- 轮询明确返回退出码后，旧进程停止接受新轮询。对并行批次的单一轮询只结束指定句柄。同一 ID 有多个未区分的持有者时保持未知。Cell 与进程句柄分开处理。
- 已经发出的多个轮询可以乱序返回。迟到的运行状态不能重新打开进程。终止证据互相矛盾时保留来源，清除退出码，给出 `TOOL_RESULT_CONFLICT`。工具、进程和文件读取使用同一归属判断。

## 分页消息与工具结果

[发送异步消息](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/handlers/send_message_to_user_async.rs#L106-L121)和[请求用户选择](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/handlers/request_user_input_async.rs#L124-L150)会写入 `item_completed`。其中 `item.type` 是 `AgentMessage`，`delivery` 是 `async`。详情、搜索、会话分页和 Markdown 导出从 `content` 的 `Text` 块读取消息。选项已包含在消息正文中，`questions` 不再追加。异步消息独立保留，既不占用模型步骤，也不与同文回复合并。普通助手消息仍从 `response_item.message` 读取。

[MCP 调用](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/mcp_tool_call.rs#L494-L523)沿用调用 ID。工具返回错误结果或调用本身发生错误时，[完成项](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/mcp_tool_call.rs#L1295-L1323)会记录失败。

SDK 只给回合、调用 ID、`mcp__<server>` 命名空间和工具名一致的唯一直接调用补充状态。工具引用包含调用和结果的物理位置。重复完成项、标识不唯一以及无法对应到直接调用的嵌套任务均不据此补充状态。若有效完成项和已有终态冲突，状态保持未知，记录 `TOOL_RESULT_CONFLICT`。

## 文件变更

[补丁结束时的写入逻辑](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/core/src/tools/events.rs#L613-L640)生成 [`FileChangeItem`](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/protocol/src/items.rs#L504-L522)，其中 `id` 是工具调用标识。[保存策略](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/rollout/src/policy.rs#L158-L185)将 `patch_apply_end` 留给旧版历史。[分页历史](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/rollout/src/policy.rs#L260-L308)写入 `event_msg` 中的 `item_completed`，文件变更位于 `payload.item.changes`。

- `item.type` 为 `FileChange` 且 `status` 为 `completed` 时提取文件。失败和拒绝计入失败尝试，缺失状态、开始事件和脚本正文不能证明写入成功。文件变更记录只提供补丁证据，不额外增加工具调用数。
- [变更类型](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/protocol/src/protocol.rs#L4808-L4822)按路径区分新增、删除和修改。新增和删除可直接按 `content` 统计行数，修改使用 `unified_diff`，有 `move_path` 时保留移动前后的路径。文件详情的来源位置指向完成记录。

## Shell 文件读取

上游[命令解析器](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/shell-command/src/parse_command.rs#L2712-L2728)区分带文件操作数的 `nl` 和仅用于格式化的管道阶段。[官方管道测试](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/shell-command/src/parse_command.rs#L893-L906)覆盖 `nl -ba 文件 | sed -n '起始,末尾p'`。SDK 只提取可确认的路径，跳过行号格式、分隔符及选项参数。Shell 读取次数按有可识别路径的命令计，多个文件仍各自保留来源。读取状态描述关联进程的结果，不能凭一次成功退出断言每个操作数的内容均已读取。

官方对 [`cat`](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/shell-command/src/parse_command.rs#L2488-L2518) 和 [`head`](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/shell-command/src/parse_command.rs#L2594-L2641) 分开解析。`cat -n` 的下一个参数可以是文件，`head -n` 后面要先取行数。SDK 在提取文件参数时另行跳过 Shell 重定向目标，保留公共分词结果及其原始偏移。直接参数数组中的 `>` 只表示字面字符。`bash -lc` 等包装命令中的脚本仍按 Shell 语法处理。

## 回归与后续核验

- `tests/codex-rollout.test.mjs` 用合成记录检查上述格式、独立时钟、脚本和命令状态、物理命令构成与未知字段。`tests/accuracy.test.mjs` 检查打印依据和项目筛选。`tests/reconcile.test.mjs` 故意改变预期来源、时间和覆盖数。
- [本地数据验证](validation.md#本地数据验证)使用 `scripts/rollout-shapes.mjs` 和 `scripts/verify-rows.mjs` 从原始行独立计算，只输出固定分类与数值。对准同一输入前缀。不能用当前上游代码推断旧文件一定存在某个可选字段。
- `scripts/verify-execution.mjs` 独立检查能确认的命令结束和轮询归属。复杂动态脚本及多子命令仍需扩大验证范围。后续核对回合累计、压缩恢复边界和外置图片封装。保持 SDK 与上游源码目录相互独立。
