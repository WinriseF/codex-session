# Contributing / 贡献指南

Start with [goals](GOALS.md), the [roadmap](ROADMAP.md) and the [acceptance matrix](docs/validation.md). The checkout currently targets Rust 1.99, Node.js 24 and npm 11.19.1. Cargo.lock and package-lock.json pin dependencies. The SDK uses a small direct WebAssembly ABI.

Building from source needs Clang with a wasm32 target. The pinned rustup toolchain supplies llvm-ar and rust-lld. The build compiles all three shell grammars from the pinned npm sources. The package includes `session.wasm`, `zstd.wasm`, `images.wasm`, the Tree-sitter runtime and three compressed grammar modules.

## SDK 开发顺序

1. 用 `git rev-parse --show-toplevel` 和 `git status --short --branch` 确认进入独立的 `codex-session` 仓库，先辨认已有改动。从[开发目标](GOALS.md)、[路线图](ROADMAP.md)和[职责分工](docs/migration.md#sdk-与宿主的分工)确定本次范围。
2. 在 SDK 内完成源码、合成回归测试、文档与[验收](docs/validation.md#开发版验收顺序)。保持 npm 公开入口兼容，修改共享模型后重新生成声明和规则。构建与验证不依赖宿主仓库。
3. 先提交 SDK，由维护者安排推送和 npm 发布。确认目标版本已可安装后，再单独更新宿主依赖与静态资源。不要从工作区直接复制零散 JS 或 WASM 到宿主。

## Local verification

Run these commands at the repository root. The package check launches an installed desktop Chrome using Playwright. Set CHROME_CHANNEL to select another locally available Playwright channel.

```sh
cargo fetch --locked
npm ci
npm run verify
npm run bench
npm run bench:profile
npm run bench:append
npm run bench:archive
npm run bench:audit
npm run bench:compression
npm run bench:database
npm run bench:js
```

`npm run verify` runs `npm test`, the upstream grammar comparison, `npm run test:large`, `npm run test:package` and the dependency notice check in order. The first step builds the release WASM and TypeScript declarations. The large test generates chunks in memory. The package check installs a tarball in a temporary project with npm offline, serves the installed files on loopback and compares results to the native Rust example. It also runs the documented JS examples against the installed package and tests the included Worker demo. `npm run bench` separately times native Rust, Node, desktop Chrome and a module Worker. The profile command times copying, parsing, finalization and decoding separately on synthetic inputs. No command publishes anything. For an incremental rebuild use `npm run build`. To generate a deployment directory with Brotli 11 assets, run `npm run build:static` and follow the [hosting instructions](docs/guide.en.md#precompressed-assets).

When adding or retiring runtime files, update `scripts/sdk-assets.mjs`. The loopback tests serve the listed runtime assets. The package check compares every tarball path against the expected runtime, declarations, documentation and examples. Missing files and unlisted extras both fail the check.

The optional native frontends have their own test path. Run `cargo test --locked -p codex-session-native --all-features`, `node scripts/check-grammars.mjs --native` after building the SDK and `cargo clippy --workspace --all-features --all-targets --locked -- -D warnings` when changing it. The [native reader guide](docs/native.md) explains how to compare explicit large inputs locally without printing their contents.

The native `contracts` example derives shared TypeScript declarations, archive policies and analytics defaults from Rust models. The build writes `dist/contracts.d.ts` and `dist/audit/policy.js`. Edit the source definitions and regenerate both files. The optional `bindings` feature and `ts-rs` run on the build host only. Run `npm run build:contracts` before a standalone TypeScript check in a fresh tree. A full build runs it automatically. Compare all public names and their structural assignability with `npm run test:contracts -- path/to/previous/dist`. This comparison excludes private class members, which have different identities between installations. Use matching JS and WASM assets at runtime.

Run `npm run stats:source` for the current production source line counts or pass a revision after `--`. Counts exclude blank and comment-only lines, inline test modules, build scripts, examples, generated files and dependencies. The main view compares Rust under `crates/*/src` with TypeScript under `src` excluding declaration files. The conservative view removes Rust attributes used exclusively for type generation and includes handwritten declaration files. Generated contracts are listed separately after a build. Code share does not measure runtime performance.

For style and lints use `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings` and `npx --no-install prettier --check src scripts examples tests/*.mjs`. The minimal Rust profile may need the rustfmt and clippy components.

## Automation

The SDK checks workflow runs on main pushes, pull requests and manual dispatch. It builds SIMD and scalar WASM separately, uses Playwright Chromium, and has read-only repository permissions. The workflow does not deploy or publish. After changes to Cargo dependencies, bundled Acorn, adapted modules or Tree-sitter packages, review upstream license files, run `npm run notices` and inspect the notice diff.

## 样本与隐私

- 使用最小合成数据，说明复现环境、输入分块、预期输出和实际差异。若需要大文件，提交生成方法、固定种子和校验值。
- 不提交个人 rollout、原始截图、账号信息、密钥、绝对路径或含真实数据的性能报告。不要在错误消息中回显完整输入。
- 不根据日志内容打开文件、访问 URL 或执行命令。测试使用临时目录和显式传入的数据。
- 迁入现有代码、样本或第三方二进制之前，记录来源、版本和许可，保留适用的署名及声明。

## 修改检查

解析行为变化应配套一个能复现差异的测试。修改字段含义时同步更新[接口约定](docs/api.md)和[迁移对照表](docs/migration.md)。优化提交应附数据规模、对照版本、测量口径、正确性结果与可能的回退路径。

## npm 发布检查

发布前运行 `npm whoami` 和 `npm access list collaborators @winrisef/codex-session` 核实身份和写权限。核对 `package.json`、锁文件、中英文 README、API 文档、变更记录和 Git 标签的版本。按[验收顺序](docs/validation.md#开发版验收顺序)检查两种构建，最后保留默认 SIMD 产物。

用 `npm pack --ignore-scripts` 生成要发布的 tarball，核对清单和摘要。按[发布包对照](docs/validation.md#发布包对照)离线安装上一正式版和待发布版，比较四个入口和相同输入的导入、筛选及排名结果。按原始记录核验变更后的详情和文件证据。

正式版使用 `npm publish --dry-run --access public --tag latest "$TARBALL"` 演练，候选版将渠道换成 `next`。推送提交和对应的 `v<版本>` 标签后，用同一份 tarball 发布到选定渠道。正式版发布后核对 `latest`，候选版发布后确认 `next` 指向本次版本且 `latest` 仍为原稳定版。

- [x] 记录包名、仓库地址和作者，采用 MIT，署名 WinriseF。打包锁定的 Cargo 依赖声明。
- [x] 固定工具链和依赖，验证从干净检出可重建 WASM、ESM 和 TypeScript 声明。
- [x] 本地验证 Node 24.22.1、Chrome 158 页面与模块 Worker，以及[两种生产静态目录部署](docs/api.md#桌面部署)。
- [x] 检查本地 npm tarball 的内容白名单，排除私有样本、凭据、调试路径和未使用的大资源。
- [x] 在空白应用中安装本地 tarball，验证默认及自定义 WASM 位置、离线加载、取消、释放与初始化失败。
- [x] 完成首版用量统计和超大流验收，更新中英文 README、实际安装方法、示例和变更记录。

由维护者决定版本、渠道和发布时间。发布后核对 npm 完整性摘要、安装结果和对应的 Git 标签。
