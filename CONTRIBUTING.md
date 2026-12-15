# Contributing / 贡献指南

Start with [goals](GOALS.md), the [roadmap](ROADMAP.md) and the [acceptance matrix](docs/validation.md). The checkout currently targets Rust 1.99, Node.js 24 and npm 11.19.1. Cargo.lock and package-lock.json pin dependencies. The SDK uses a small direct WebAssembly ABI.

## Local verification

Run these commands at the repository root. The package check launches an installed desktop Chrome using Playwright. Set CHROME_CHANNEL to select another locally available Playwright channel.

```sh
npm ci
npm run verify
npm run bench
npm run bench:profile
npm run bench:append
```

`npm run verify` runs `npm test`, `npm run test:large` and `npm run test:package` in order. The first step builds the release WASM and TypeScript declarations. The large test generates chunks in memory. The package check installs a tarball in a temporary project with npm offline, serves the installed files on loopback and compares results to the native Rust example. `npm run bench` separately times native Rust, Node, desktop Chrome and a module Worker. The profile command times copying, parsing, finalization and decoding separately on synthetic inputs. No command publishes anything. For an incremental rebuild use `npm run build`.

For style and lints use `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings` and `npx --no-install prettier --check src scripts tests/*.mjs`. The minimal Rust profile may need the rustfmt and clippy components.

## 样本与隐私

- 使用最小合成数据，说明复现环境、输入分块、预期输出和实际差异。若需要大文件，提交生成方法、固定种子和校验值。
- 不提交个人 rollout、原始截图、账号信息、密钥、绝对路径或含真实数据的性能报告。不要在错误消息中回显完整输入。
- 不根据日志内容打开文件、访问 URL 或执行命令。测试使用临时目录和显式传入的数据。
- 迁入现有代码、样本或第三方二进制之前，记录来源、版本和许可，保留适用的署名及声明。

## 修改检查

解析行为变化应配套一个能复现差异的测试。修改字段含义时同步更新[接口约定](docs/api.md)和[迁移对照表](docs/migration.md)。优化提交应附数据规模、对照版本、测量口径、正确性结果与可能的回退路径。

## 首次公开发布前

- [ ] 确认 npm 作用域权限、包名、仓库地址、维护者和许可证，补充第三方声明。
- [x] 固定工具链和依赖，验证从干净检出可重建 WASM、ESM 和 TypeScript 声明。
- [ ] 明确支持的 Node.js、桌面浏览器、Worker 和打包器版本，公布通过的组合及限制。
- [x] 检查本地 npm tarball 的内容白名单，排除私有样本、凭据、调试路径和未使用的大资源。
- [x] 在空白应用中安装本地 tarball，验证默认及自定义 WASM 位置、离线加载、取消、释放与初始化失败。
- [ ] 完成首版用量对账和超大流验收，更新中英文 README、实际安装方法、示例和变更记录。
- [ ] 区分本地打包、远程推送和 npm 发布。只在维护者明确决定发布后执行外部发布。
