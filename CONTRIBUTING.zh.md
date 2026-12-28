# 贡献

[English](CONTRIBUTING.md) | 中文

Linko 处于早期的规格驱动阶段。设计评审本身就是贡献，不需要等到代码阶段。

## 提交变更前

- 阅读 AGENTS.md、相关规格及其引用的决策记录。
- 新行为先写或更新规格，再实现。
- 保持中英 Markdown 成对更新。
- 说明隐私、故障、资源和兼容性后果。
- 不复制 Rellopn/dsh-p2p-lan 的实现，详见 ADR 0001。

## TypeScript 与验证

开发基线参照 [DeepSeek Harness v0.4.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1)，采用类型感知的 Oxlint、使用独立 Node 进程的 Vitest、面向 Node ESM 包的单根 `tsdown` 打包配置，以及共享的严格 TypeScript 配置。各包的配置分别按实际运行环境检查 Node ESM 和浏览器 DOM 类型。

使用 `pnpm@11.28.5`、TypeScript `7.1.2` 和 `tsdown`。Linko 要求 Node.js 24.x 中的 24.22.3 及以上版本，或 Node.js 26.13.1 及以上版本。pnpm 在安装时检查此范围。CI 在这两个最低版本上分别运行完整检查。

- 运行 `pnpm install --frozen-lockfile` 安装依赖。提交 Pull Request 前运行 `pnpm fmt:check`、`pnpm lint`、`pnpm typecheck`、`pnpm test` 和 `pnpm publint`。
- 将 Vitest 用例放在 `packages/<package>/tests/` 下，命名为 `*.spec.ts`。测试公开行为，进程重启、构建产物入口和跨包集成继续由相应的冒烟测试覆盖。
- 文档变更运行 `pnpm docs:check`。涉及运行时边界的改动运行 [CI](.github/workflows/ci.yml) 中对应的冒烟测试。

## npm 发布

根 workspace 保持私有。将 Node、Group、Bridge 和 Web 的包版本统一为 `X.Y.Z-alpha.N`。从干净检出运行 `pnpm install --frozen-lockfile` 和 `pnpm npm:pack` 完成构建和打包。pnpm 会解析 Node 归档中的 workspace 依赖。运行 `pnpm npm:smoke`，用 npm 将归档安装到临时项目并验证已安装的命令。

在 `main` 上运行 [npm alpha release](https://github.com/GuoMonth/dsh-linko/actions/workflows/npm-release.yml)。关闭 **Publish** 时，流程构建并测试可下载的 tarball。开启后，流程从 Group 开始，把同一批已验证归档发布到 `alpha` 标签，再从 npm 做一次全新安装。发布中断后可从同一源码版本恢复。已发布的包必须与归档的完整性校验值一致。

alpha 发布四个无 scope 的包，分别是 `dsh-linko`、`dsh-linko-group`、`dsh-linko-bridge` 和 `dsh-linko-web`。维护者可从 Group 开始，用 `npm publish <archive> --tag alpha` 和双重验证交互式发布已验证的归档。若从 CI 首发，在 GitHub 的 **npm** 环境中创建 **NPM_BOOTSTRAP_TOKEN**，填入有权发布新无 scope 包的短期 npm 细粒度令牌。为这次非交互首发开启 bypass 2FA，并将环境部署分支限制为 `main`。 [无 scope 包发布](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages/) · [GitHub 环境设置](https://github.com/GuoMonth/dsh-linko/settings/environments)

四个包建好后，为每个包配置 Trusted Publisher，GitHub 所有者填 `GuoMonth`，仓库填 `dsh-linko`，工作流填 `npm-release.yml`，环境填 `npm`，并允许 `npm publish`。工作流默认使用 `auth=trusted`（纯 OIDC Trusted Publishing 与 `--provenance`，不设置 `NODE_AUTH_TOKEN` 或 `.npmrc` 令牌）。仅在首次创建无 scope 包或需要手动 `dist-tag` 回退时选择 `auth=bootstrap-token` 并使用 `NPM_BOOTSTRAP_TOKEN`。 [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)

打包后运行 `node scripts/dsh-smoke.mjs 0.4.0-rc.1`，用隔离的 DSH Web profile 验证 bundle。发布顺序为 Group、Bridge、Web（`alpha` 标签），再发布 Node bundle。在 `auth=trusted` 模式下选中 **Market** 时，工作流会直接通过 OIDC `npm publish --tag latest --provenance` 将 `dsh-linko` 发布到 `latest` 标签，无需额外写入令牌。在 `auth=bootstrap-token` 模式下，**Market** 会在 npm 安装验收后执行 `npm dist-tag add dsh-linko@<version> latest`。市场条目指向 `packages/node`。 [市场目录投稿指南](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md)

## Rust 工具链

通过 rustup 安装 Rust，用 `rustup update stable` 更新。`rust-toolchain.toml` 选择 stable 并包含 Rustfmt 与 Clippy。提交 Cargo 锁文件，构建和测试使用 `--locked`。 [Rustup 工具链](https://rust-lang.github.io/rustup/concepts/toolchains.html)

- 运行 `pnpm node:discovery:build` 构建原生发现辅助进程。修改后运行 `cargo fmt --check --manifest-path native/discovery/Cargo.toml`、`cargo clippy --locked --manifest-path native/discovery/Cargo.toml --all-targets -- -D warnings` 和 `cargo test --locked --manifest-path native/discovery/Cargo.toml`。
- 运行 `pnpm group:mls-prototype` 验证离线 OpenMLS，运行 `pnpm node:mls-smoke` 验证三节点可重启实验。后者需要用于内置 SQLite 的 C 编译器，以及用于测试证书的 OpenSSL。各 Rust crate 分别管理锁文件。
- 在 Linux 上运行 Docker 发现测试前，先安装对应的 musl 目标。x64 使用 `rustup target add x86_64-unknown-linux-musl`，arm64 使用 `rustup target add aarch64-unknown-linux-musl`，然后运行 `pnpm node:discovery-smoke`。

## 编程规范

- 在边界把不可信输入作为 `unknown` 验证，再传递收窄后的类型。用 `satisfies` 校验字面量，避免 `any`、未经验证的类型断言和非空断言。
- 导出函数声明返回类型，局部变量交给类型推断。用可辨识联合表示互斥状态，从已有定义派生相关类型。
- 数量名称带上单位，布尔值用 `is`、`has` 或 `should` 等词表达含义。沿用已定义的协议字段和数据库命名。
- 等待、返回或显式处理每个 Promise。让调用方能观察到失败，包装错误时保留原始原因，仅对允许缺省的值提供默认值。
- 将相关代码放在调用处附近。在能消除实际重复或表达独立职责时提取函数。注释记录类型无法表达的不变量、副作用或设计原因。

改编自 [clean-typescript](https://github.com/hikariming/anti-slop/blob/main/skills/clean-typescript/SKILL.md)。

## 有用的贡献

- 评审产品范围和未决问题。
- 提出协议 fixture 和对抗性网络场景。
- 测试局域网优先存储与回放设计。
- 协议稳定后，构建独立的 DSH 或非 DSH 客户端实验。

## Pull Request

使用聚焦的标题，说明可观察行为、相关决策记录和验证证据。纯文档变更需要说明它为后续哪个实现决策提供了依据。
