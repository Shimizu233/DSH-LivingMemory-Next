# DSH-LivingMemory

LivingMemory 是一个本地长期记忆插件。它从对话中提炼记忆，在后续对话中自动召回相关内容，并提供记忆工具、生命周期管理和 2D/3D 知识图谱看板。

记忆默认保存在本机 SQLite 数据库中，不依赖外部记忆服务。向量化和重排序可以使用你配置的模型服务；这些服务不可用或关闭时，召回会退化为本地关键词、图谱与时间信号。

## 功能

- **自动抽取**：按对话轮数、会话结束和启动补跑机制提炼事实、偏好、关系、计划与经历。
- **自动召回**：在新一轮用户输入前注入相关记忆，支持召回条数、token 预算、最低相关度和会话范围控制。
- **混合检索**：融合 FTS5 + jieba、向量余弦、知识图谱 Personalized PageRank、重要性与时间衰减，并可追加 rerank 精排。
- **记忆工具**：为 Agent 提供 `memory` 和 `memory_write` 两个工具。
- **生命周期**：支持记忆强化、休眠、过期、近重复合并和定时整理。
- **原生设置**：在 DSH 的 **设置 → 记忆** 中管理模型、召回、采集、凭据和看板。
- **Web 看板**：浏览和编辑记忆、测试召回、管理提示词、查看统计以及探索 2D/3D 图谱。

## 环境要求

- DeepSeek Harness `^0.2.3-alpha.3`
- Node.js `>=22.5`
- 支持 `node:sqlite` 与 FTS5 的运行环境

从源码构建时需要 npm；运行插件不需要 Python、FAISS 或独立数据库服务。

## 安装

### 方式一：安装预构建 Release（推荐）

1. 打开本仓库的 **Releases** 页面，下载与你的操作系统和 CPU 架构匹配的 ZIP，以及同名 `.sha256` 校验文件。发布文件命名为：

   ```text
   <package-name>-<version>-<platform>-<arch>.zip
   ```

2. 按 `.sha256` 文件校验 ZIP 的 SHA256，然后解压到一个长期保留的目录，例如 `~/dsh-plugins/livingmemory/`。不要解压到临时目录，因为 DSH 会从该目录加载插件。
3. 确认解压后的目录包含 `package.json`、`dist/` 和生产环境 `node_modules/`。预构建包已经包含运行依赖，**不需要执行 `npm install`、`npm ci` 或 `npm run build`**。
4. 在 DSH 中打开 **插件 / Plugins**，选择 **添加插件 / Add plugin**，添加刚才解压的目录。
5. 启用 **LivingMemory**，然后打开 **设置 → 记忆** 完成模型与凭据配置。

不同平台的 ZIP 包含各自的原生依赖，不要混用。没有匹配包时，请改用下方的源码构建方式，不要下载其它架构的包强行安装。Cordis 是由 DSH 提供的 peer 依赖，发布包有意不重复携带，也不需要单独安装。

### 方式二：让 AI 帮你安装

把下面提示词中的 `<RELEASES_URL>` 替换为本仓库 Releases 页面地址，再发给能够操作你电脑和 DSH 的 AI Agent：

```text
请直接为我全自动安装 LivingMemory DSH 插件，不要只给我一份操作教程。插件发布页是 <RELEASES_URL>。

1. 检查我的 DSH 版本是否满足发布包 package.json 中的 engines.dsh，Node.js 是否 >=22.5，并识别当前操作系统和 CPU 架构。只从上述 Releases 页面下载最新、匹配的 LivingMemory ZIP 和同名 .sha256；不要使用第三方镜像，不要在平台不匹配时改用源码构建。
2. 校验 ZIP 的 SHA256。确认压缩包没有绝对路径、父目录穿越或链接逃逸后，解压到 ~/dsh-plugins/livingmemory/。如果这是升级，保留现有配置、数据库和密钥，不要删除旧数据。
3. 核对 package.json 的名称和版本，并确认 dist/index.js、dist/client.js、看板资源及生产环境 node_modules 完整。这个包已经预构建，不要执行 npm install、npm ci、npm run build 或任何安装脚本。
4. 使用 DSH 官方的本地 bundle 安装能力安装该目录；如果当前环境提供 plugin_manager，使用 install_bundle(target=<解压目录的绝对路径>)，再用 list_plugins 找到刚安装的行并按实际行 id 调 set_plugin(enabled=true)（当前通常是 include:livingmemory，但以返回结果为准）。不要手工改写 profile 的 package.json 或 cordis.patch.yml。若返回 already-installed，则保留现有安装并执行启用/重载，不要重复安装。
5. 检查安装结果为 application=applied，确认 settings.section 中 livingmemory 为 active，并访问当前 DSH 地址下的 /livingmemory/api/stats，确认返回 HTTP 200。不要调用真实模型，不要修改现有模型、密钥、数据库或无关 profile 配置。如果必须重启 DSH，先告诉我，不要强制结束当前会话。
6. 最后报告安装版本、解压目录、SHA256 校验结果、插件启用状态，以及是否还有需要我手动完成的步骤。
```

### 方式三：从源码构建

1. 下载或克隆本仓库，并进入仓库目录。
2. 安装依赖并构建：

   ```powershell
   npm ci
   npm run build
   ```

3. 在 DSH 中打开 **插件 / Plugins**，选择 **添加插件 / Add plugin**，添加本仓库目录。
4. 启用 **LivingMemory**，然后打开 **设置 → 记忆** 完成模型与凭据配置。

升级本地源码安装时，先拉取更新，再执行 `npm ci` 和 `npm run build`，随后重新加载插件或重启 DSH。

## 快速开始

### 1. 配置抽取模型

在 **设置 → 记忆 → 抽取** 中，页面分为三层：

1. **模型来源**
   - **复用会话模型**：使用当前会话的 provider 和 model。
   - **固定模型**：始终使用下方选定的模型。
2. **固定模型**：从 DSH 当前模型目录中选择 provider/model。模型目录由 DSH 提供，因此端点和凭据沿用 DSH 的 provider 配置。
3. **额外参数**：按需调整推理强度、温度和最大输出 tokens。

如果 DSH 模型路由不可用或调用失败，插件会尝试兼容直连配置，便于保留旧配置。兼容直连使用 `llmBaseUrl`、`llmApiKeyRef` 和 `llmExtraBody` 等高级配置；常规使用不需要手工设置这些字段。

### 2. 配置向量与精排

在 **向量与精排** 页签中配置：

| 通道 | 用途 |
|---|---|
| Embedding | 为写入和查询生成向量；维度需要与当前数据库及模型配置一致 |
| Rerank | 对融合后的候选记忆重新排序 |

模型、端点和密钥引用请按你实际使用的服务填写，这里不给出默认模型推荐。

向量模式：

- `full`：写入和查询都使用向量。
- `query`：查询使用向量，写入只建立词面索引。
- `off`：关闭向量通道。

关闭 rerank 或将向量设为 `off` 不会影响本地 FTS 与图谱召回。向量或精排请求失败时，召回按 fail-open 方式返回其余通道的结果。

### 3. 开始使用

- 保持 **采集对话到记忆库** 和 **自动召回并注入** 开启。
- 在对话中让 Agent 记住某件事，或直接调用 `memory_write`。
- 使用 `memory` 工具的 `search` 动作检查召回结果。
- 在会话右侧打开 **记忆** 标签进入看板。

## 设置页签

| 页签 | 主要内容 |
|---|---|
| 抽取 | 会话/固定模型、DSH 模型目录、推理强度、温度、最大输出 tokens |
| 向量与精排 | 向量模式、端点、模型、密钥引用、批大小、候选数量、精排权重和超时 |
| 召回与采集 | topK、token 预算、最低相关度、召回范围、抽取频率、用户称呼和运行开关 |
| 看板 | 看板开关、挂载路径和会话标签名称 |

`recallScope` 控制召回时的会话过滤：

- `session-first`：优先本会话，不足时补充全局记忆。
- `global`：只查全局记忆。
- `session-only`：只查本会话记忆。

记忆的默认写入范围是 `global`，因此可以跨会话复用；显式写入 `session` 范围的记忆只属于对应会话。

## 凭据与隐私

### 密钥引用

设置页保存的是**密钥引用名**，不是密钥明文。默认引用包括：

- 抽取兼容直连：`DEEPSEEK_API_KEY`
- 向量：`LM_EMBED_KEY`
- 精排：`LM_RERANK_KEY`

使用 DSH 模型目录进行抽取时，模型凭据由 DSH provider 统一管理，不需要在 LivingMemory 中重复配置。

### 向量与精排密钥控件

向量和精排的密钥控件可以写入或清除 DSH 凭据库中的值。密钥只上行，不回显；清除操作需要二次确认。

徽章中的“凭据库无此项（可能使用回退） · 可写”只表示**当前引用在 DSH 凭据库中没有记录，但可以写入**。它不代表 Host 一定找不到密钥。Host 按以下顺序解析：

1. DSH 凭据库；
2. 同名环境变量；
3. 插件数据目录中的 `secrets.json`。

因此，密钥仅存在于环境变量或 `secrets.json` 时，功能仍然可用，而徽章仍会提示凭据库没有该记录。

### 本地数据

默认数据目录：

```text
~/.dsh/dsh-livingmemory/
├── memory.sqlite3
├── secrets.json
├── activation.log
├── extract.log
└── tools.log
```

数据库、密钥文件和运行日志都不属于插件仓库，不应提交到 Git。不要把真实密钥、个人称呼、私有端点或本机绝对路径写入公开配置示例。

看板没有独立的登录鉴权。默认回环地址适合单用户本机使用；如果将 DSH 绑定到非回环地址，请在反向代理或网关中增加访问控制。

## Agent 工具

### `memory`

| action | 用途 |
|---|---|
| `search` | 按查询文本召回长期记忆 |
| `timeline` | 查看最近记忆，可按状态过滤 |
| `stats` | 查看记忆统计 |
| `get` | 按 id 读取一条记忆 |
| `forget` | 将一条记忆标记为已遗忘 |

### `memory_write`

写入一条事实、偏好、关系、计划或经历。正文应自包含主语、时间和关键上下文；不要写入密码、访问令牌或其他密钥明文。

## 看板

看板默认地址为：

```text
http://127.0.0.1:3080/livingmemory/
```

也可以直接打开会话右侧的 **记忆** 标签。挂载路径由 `dashboardBasePath` 控制。

看板提供：

- 记忆列表、详情、编辑、遗忘、导入和导出；
- 混合召回测试；
- 2D/3D 图谱、语义检索和记忆聚焦；
- 提示词查看与覆盖；
- 记忆统计和整理状态。

完整说明见 [看板使用指南](docs/DASHBOARD.md)。

## 数据库维护

本节命令面向源码仓库的 `tools/` 目录，预构建 Release 不包含这些维护脚本。需要执行时，请在源码 checkout 中运行，并按脚本参数指向实际数据库。

只读健康检查可以在插件运行时执行：

```powershell
node tools/check-db-health.cjs
```

WAL 截断和一致备份前，请停用 LivingMemory，并确认没有其他进程仍在写库：

```powershell
node tools/db-maintenance.cjs --keep 5
```

维护脚本使用 SQLite 在线备份机制，校验源库与备份的 `quick_check` 和主要表计数。自动备份默认写入 `~/.dsh/backups/livingmemory-auto-*`，保留策略只清理由该脚本创建且带有清单文件的备份。

## 排障

### 有对话但没有新记忆

1. 确认 **采集对话到记忆库** 已开启。
2. 检查抽取模型是否在 DSH 模型目录中可用。
3. 查看 `~/.dsh/dsh-livingmemory/extract.log` 中的路由、回退和错误记录。
4. 如使用兼容直连，检查对应密钥引用能否通过上述三级链路解析。

### 召回结果不符合预期

1. 在看板中使用召回测试比较不同查询。
2. 检查 `recallScope`、最低相关度和 token 预算。
3. 暂时关闭向量或精排，确认本地 FTS 与图谱通道是否正常。
4. 使用 `node tools/inspect-db.cjs` 检查待抽取消息、向量覆盖和召回日志。

### 看板无法打开

1. 确认看板开关已开启。
2. 核对实际 DSH 地址和 `dashboardBasePath`。
3. 查看 `activation.log` 中是否有插件激活记录。
4. 不要将排障用的临时地址、访问令牌或个人配置提交到仓库。

## 开发与构建

```powershell
npm ci
npm run build

node --test test/engine.test.cjs test/api.test.cjs test/tools-registration.cjs test/tools-lossless.cjs test/db-maintenance.test.cjs test/config.test.cjs test/client-static.test.cjs test/extract-route.test.cjs
node test/integration.cjs
node test/smoke.cjs
node tools/selftest-extract.cjs
```

主要目录：

```text
index.ts              Host 入口与 Config schema
client/index.tsx      原生设置与会话看板标签
src/                  存储、抽取、召回、图谱、生命周期和 HTTP API
web/                  看板静态资源
locale/               插件标题与描述
tools/                构建、检查和维护脚本
test/                 离线测试
```

`npm run build` 生成 `dist/`。`dist/`、`node_modules/`、本地数据库、日志和密钥文件均不纳入版本控制。

维护者可以使用以下命令生成当前平台的预构建 ZIP、SHA256 和元数据：

```powershell
npm run package:release
```

产物位于 `release/`。打包脚本会安装生产依赖到临时目录，并从最终 ZIP 重新解压验证 Host、Client 和原生依赖可以加载；发布目录不纳入版本控制。其它操作系统的发布包需要在对应系统或 CI 中构建。

## 版权声明

LivingMemory 以 **AGPL-3.0-or-later** 发布。原项目版权归 lxfight 及贡献者所有；衍生内容与第三方组件的许可和归属见 [NOTICE](NOTICE)、[LICENSE](LICENSE) 以及各资源附带的许可证文件。

原项目地址：<https://github.com/lxfight-s-Astrbot-Plugins/astrbot_plugin_livingmemory>
