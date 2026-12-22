# 前瞻兼容设计（Forward Compatibility）

> 目标：让本插件在 DSH 未来版本上**不被版本门禁拒绝、不崩坏宿主页面**；只有当 DSH 真正
> 重命名或删除了本插件引用的面时才需要改代码，且那时的表现为「功能降级 + 明确提示」，
> 而不是拒载或崩溃。
>
> 结论先行：严格意义的「全兼容所有未来版本」对任何引用宿主 API 的插件都不存在；本文把
> 需要改代码的场景压缩到最小，并把失败模式全部约束为可恢复的降级。
>
> 分析基准：运行版本 `0.3.0-rc.2`（2026-12-15 经 `cordis_inspect` Runtime.getVersion 与
> 安装内 `@deepseek-ai/dsh-desktop-runtime` 清单双重核实），插件版本 `0.2.0`。
> 2026-12-15 更新：**4.1（门禁下界）与 4.5（启动兼容通知）已实施**；4.2–4.4 仍待实施。

## 1. 版本门禁机制（已在安装内源码核实）

判定实现：`@deepseek-ai/dsh-app-boot/src/plugin-compatibility.ts`（构建产物
`lib/index.js` 同步）。规则：

- **`engines.dsh` 存在时它单独决定**，`peerDependencies` 全部忽略；
- 匹配调用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`，
  **prerelease 参与匹配**；
- 空、无效或 `workspace:` 形式的 `engines.dsh` 拒绝一切版本；
- 两者都不声明 → 任何版本都放行；
- 不满足时返回 `incompatible-version`（附 `runtimeVersion` 与未满足的 `requirements`），
  可用 `dsh plugin allow-version` / 插件管理器的**精确版本豁免**强行运行——但对自己维护的
  插件应改 range 而不是求豁免。

## 2. `engines.dsh` 写法实测

用安装内自带的 semver、与运行时完全一致的 `{ includePrerelease: true }` 参数实测：

| 写法 | 0.3.0-rc.2 | 0.3.0 | 0.3.9 | 0.3.9-beta.1 | 0.4.0 | 0.4.0-beta.1 | 1.0.0 | 2.3.4 |
|---|---|---|---|---|---|---|---|---|
| `^0.3.0-rc.1`（现状） | ✅ | ✅ | ✅ | ✅ | ❌ **拒载** | ❌ | ❌ | ❌ |
| `>=0.3.0-rc.1` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `*` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `>=0.3.0-rc.1 <0.4.0` | ✅ | ✅ | ✅ | ✅ | ❌ | ✅¹ | ❌ | ❌ |

¹ semver 特性：开启 `includePrerelease` 后 prerelease 比较小于其自身的 release 版本
（`0.4.0-beta.1 < 0.4.0`），因此上界 `<0.4.0` 反而会放进 `0.4.0` 的 prerelease。

**推荐：`">=0.3.0-rc.1"`**。语义 = 「这份代码至少为此版本而写，之上任凭后续演进」，即
「永不因版本拒载」且保留诚实的下界。`*` 等价但丢了下界信息；`^0.3.0-rc.1` 会在 0.4.0
发布时直接拒载。

注意：range 只决定**准入门禁**，不决定加载后的运行正确性。

## 3. 插件引用的宿主面与风险分层

按脆弱度从高到低（`src/index.js`、`src/client.js`、`package.json` 盘点结果）：

| 层 | 引用 | 前瞻兼容现状 | 失败模式（若宿主变更） |
|---|---|---|---|
| **client primitives 逐名解构** | `require('@deepseek-ai/dsh-client-ui-primitives')` 约 22 个导出：Button、Icon*(15 个)、Menu、Modal、StateDot、Toast、Tooltip、relativeTime | ⚠️ **头号风险** | 任一导出改名/移除 → factory 抛错 → 整个插件不激活（控制台 `slot entry crashed in '<slot>'`），全部功能一起消失 |
| **原生列表区 DOM 挂钩**（神奇分组视图） | `[data-sidebar-list-area]`、`[data-sidebar-scrollport]`、`[data-sidebar-workspace-header]` 三个属性选择器，以及 `react-dom` 的 `createPortal`；依赖 React portal 与原生列表同座位 | ⚠️ **较脆** | 属性改名或结构变化 → 找不到列表区 → 自动切回原生「按工作区」并提示（不抛错）；`react-dom` 不在共享模块表 → 同样切回并提示 |
| **`Menu` 原型包装**（视图选项入口） | 插件 active 期间替换共享 `primitives.Menu` 导出，只给带 `group-by`/`workspace-tree`/`flat` id 的菜单补「神奇分组」和「活动置顶」两行；卸载体还原 | ⚠️ **中等** | 导出不可写 → 无入口、其余功能照常；菜单结构大改 → 包装器不激活（不抛错） |
| **工作区 `path` 字段**（工作区按目录嵌套） | 读取 `workspaces.list` 快照里每个条目的 `path` 与 `workspaceId`，用与原生「按工作区树」相同的 `owningParentFolder` 规则（最近祖先优先、区分大小写、Windows 分隔符归一化）把子目录工作区挂到父工作区下 | ✅ 基本达标 | `path` 缺失或非字符串 → 该工作区退化为根节点平铺，其余照常；字段改名 → 全部工作区平铺（等于原行为），不抛错 |
| 装饰性 slot seat | `contextMenu.icon` | ✅ 基本达标 | slot 改名 → 注册落空 → 静默失效，不崩 |
| **终端面板座位** | 面板挂 `shell.bottom`（根作用域单槽，框架三栏之下的底座，运行时无原生占用者；面板高度由该座位从三栏扣除）；为不涵盖左侧栏，两条全局规则重塑框架网格（底行 `data-shell-bottom` 改为 `grid-column: 2 / -1`，侧栏插座 `data-slot="sidebar"` 的父元素改为 `grid-row: 1 / -1`），只依赖这两个稳定标记与 `data-sidebar-drawer`，不碰模块类名；唤出按钮与快捷键挂 `shell.overlay`（多槽）+ 标准道具 `useDocumentPortal` / `useTheme`；高度上限取 `min(window.innerHeight, visualViewport.height)`，不读任何对话 DOM；面板不是模态，不碰 `#root` | ⚠️ 中等 | `shell.bottom` 改名 → 面板不渲染，但唤出按钮、Ctrl/⌘+Shift+M 仍可用，前台与后台执行仍在宿主起终端并飘通知（后台分页留在收起的面板里）；若日后原生或其它插件也占用该单槽 → 后注册者替换先注册者（当前为空，无冲突）；框架不再渲染 `data-shell-bottom` / `data-slot="sidebar"` 或不再用 grid 网格 → 两条规则一起失效，回到原生布局（底行重新横跨到侧栏下方，不抛错）；没有 portal → 唤出按钮渲染在座位内 |
| **唤出按钮锚点** | `[data-sidebar-workspace-header]` 首个 `input[type="text"]` 所在盒子里的 `button[aria-expanded]` | ⚠️ 较脆 | 属性/结构变化 → 按钮自动隐藏（而不是错位）；仍可用 Ctrl/⌘+Shift+M、前台执行展开终端面板（后台执行的分页在收起的面板里继续运行）；触摸设备上头部在屏幕外时（抽屉收起）改用对话标题栏右侧栏控制按钮 `[data-sidebar-right-expand], [data-sidebar-right-toggle]` 作锚点（40px），Open 时通过 `ctx.get('layout').toggleSidebar()` 收起抽屉 |
| **Host PTY 面** | `ctx.inject(['subprocess'])` → `subprocess.spawnTerminal({argv, cwd, cols, rows, terminalType, graceMs})`，句柄 `write/resize/terminate/done/output`；`terminal.*` 路由仅 POST | ✅ 已达标 | 声明式注入：subprocess 缺失或卸载 → 插件保持加载、终端管理器释放、页面提示「当前环境没有可用的终端」 |
| **懒加载分块** | `window.__ModuleLoader__.load({id, chunk, factory})` + `require.async('./client.terminal.js')` | ⚠️ 中等 | 分块加载失败 → 终端面板显示「终端组件加载失败」与重试按钮，其余功能不受影响 |
| client inject 模块名 | `package.json → dsh.client.inject` 5 项（connection、locale、context-menu、slots、workspace） | ✅ 基本达标 | 实践文档确认 inject 只排序不加载；与全部官方 client 插件同款机制 |
| 路由宿主面 | Host `ctx.inject(['connection'])` + `connection.fetch.register`（owner-only） | ✅ 已达标 | 声明式注入：Connection 缺失则插件保持加载并告警，不抛 |
| 可选调用 | `ctx.get('uiWorkspace')?.openSession(...)` | ✅ 已达标 | 已是防御式可选链 |
| 自有数据层 | `$DSH_HOME/workspace-magic/groups.json` + 自有 `/api/workspace-magic`；工程持久化用 `.dsh/dsh-workspace-magic/` 分文件布局（旧单文件自动读取迁移）；store 容忍未知字段与更新版本 | ✅ 免疫 | 数据格式完全自有，跨版本天然兼容 |
| Cordis 机制 | `ctx.effect` / `ctx.inject` / 声明式注册与回收 | ✅ 免疫 | Cordis 核心演进最慢 |
| 降级路径 | 路由 404 重试 4 次后 toast「宿主没有注册分组接口」 | ✅ 已达标 | 接口消失时优雅退化 |

## 4. 落实状态

### 4.1 `engines.dsh` 改为下界式范围

✅ 已实施（2026-12-15）：`package.json` 现为 `"engines": { "dsh": ">=0.3.0-rc.1" }`。

```json
"engines": { "dsh": ">=0.3.0-rc.1" }
```

效果：任何未来版本都不被门禁拒绝。这是唯一一处「改一行就消除一整类故障」的改动。

### 4.2 primitives 防御化加载 + 自带 fallback

⏳ 待实施。

官方实践（dsh-doc `practices.md` 第 36 条）本就不建议把宿主 client 包当模块依赖；最少改动
方案是逐名解析 + 兜底组件：

```js
let primitives = {}
try { primitives = require('@deepseek-ai/dsh-client-ui-primitives') ?? {} } catch {}

// 每个 playbook 名称落到自己的 fallback；fallback 按 practices.md 要求自绘：
// 保留用户依赖的行为（Modal 的 Escape/焦点处理、role="switch"+aria-checked、
// Tooltip placement），样式只引用 --dsw-alias-* 令牌。
const P = {
  Button: primitives.Button ?? FallbackButton,
  Modal: primitives.Modal ?? FallbackModal,
  Menu: primitives.Menu ?? FallbackMenu,
  Toast: primitives.Toast ?? FallbackToast,
  // ……其余逐名列全
}
```

效果：宿主改名/移除任一控件 → 该处降级为自绘控件，其余功能不受牵连。彻底方案是 15 个
控件全部自持（把官方 primitives 的 `src/*.tsx` + `*.module.css` 拷贝改前缀），版本免疫
最强，工作量也最大；可先做兜底、再逐步自持。

### 4.3 神奇分组挂载防御

✅ 已实施（2026-12-15）。

神奇分组不再抢占 `sidebar.workspaces` 单槽，而是保留原生浏览器、只替换列表区：
插件在 `shell.overlay` 挂一个宿主组件，用 `react-dom` 的 `createPortal` 把树投放
到 `[data-sidebar-list-area]`，并用标记属性让原生列表正文暂时隐藏。防护点：

- `require('react-dom')` 失败或没有 `createPortal` → 宿主退回原生「按工作区」视图（不再只是返回 `null`）；
- 找不到 `[data-sidebar-list-area]`（列表区消失或属性改名）→ 自动切回原生「按工作区」视图并提示；侧栏折叠只是临时状态，保留神奇分组模式并提示展开侧栏；
- 通过 `MutationObserver` 跟踪结构变化，列表区丢失后重新检测并触发同一套退回；
- 原生浏览器的分组方式由它的共享 store 句柄（`sidebar.workspaces` 条目上的 `store`，`create()` 固定返回原生浏览器使用的同一实例）写入 `workspace`，保证退回后看到的是原生「按工作区」而不是之前选过的分组方式；
- 所有 `useContextMenu()`、标准 hooks 均以可选链取用 `getTriggerProps`，缺失时给空实现。

效果：宿主调整列表区结构或模块表 → 自动切回原生「按工作区」视图并提示，不抛错；选择会被记住，刷新后不会再次进入有问题的神奇分组视图。

### 4.4 README 增加「兼容策略」章节

⏳ 待实施（本文档暂代其职）。

### 4.5 启动兼容模式通知

✅ 已实施（2026-12-15）。门禁放开后，"宿主面被移动"不再表现为拒载，而表现为加载后某个
surface 静默失效——用户必须知道插件正运行在未适配的版本上。实现：

 - **Host 半端**（`src/index.js`）：新增 `dshRuntimeVersion()`，从 `DSH_INSTALL_DIR/package.json`
   读取运行版本（安装锚点清单是运行版本的权威来源），探测一次后缓存；任何失败返回
   `undefined`，仅使通知静默，不影响接口。每个 `/api/workspace-magic` 成功应答附带
   `value.dshVersion`。
 - **浏览器半端**（`src/client.js`）：常量 `ADAPTED_DSH_VERSION = '0.3.0-rc.2'` 记录适配
   基准；`createGroupsSource` 新增 `setReady`（与 `setOnError` 对称的首次成功回报）；
   `apply` 里首次成功读取时比较两个版本，不一致则经既有 `notify()` 飘一次 toast：
    - zh：「DeepSeek Harness 已更新到 {version}，本插件以兼容模式运行，功能可能不完整；
      请通知开发者尽快适配。」
    - en：「DeepSeek Harness has updated to {version}; this plugin runs in compatibility
      mode and may be incomplete. Please ask the developer to adapt it.」
 - 通知每次页面生命周期至多一次（`compatAnnounced` 旗标）；版本一致或字段缺失时不打扰。
 - **适配完成后的动作**：更新 `ADAPTED_DSH_VERSION` 到新的基准版本，通知即自动静音。

声明：门禁采用 `>=` 下界；slot/导出名缺失时的降级行为；升级核对按第 5 节执行。

## 5. 升级核对流程（每次 DSH 升级后执行）

1. **读运行版本**：`cordis_inspect → { platform: 'host', provider: 'Runtime', method: 'getVersion' }`。
2. **读升级索引**：安装内
   `…/app.asar/dsh/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/README.md`，
   从离开的版本到目标版本逐个 `v<T>` 小节，只看涉及本插件所用面的条目。
3. **逐面核对**（改动清单 = 本文档第 3 节风险表）：
   - 4 个 slot 名：`contextMenu.icon`、`shell.overlay`、`shell.bottom`、`conversation.hero.options`；
   - 1 个共享导出包装点：`@deepseek-ai/dsh-client-ui-primitives` 的 `Menu`；
   - 3 个列表区 DOM 标记属性：`data-sidebar-list-area`、`data-sidebar-scrollport`、
     `data-sidebar-workspace-header`；
   - 框架的 `data-shell-bottom` 座位标记、侧栏插座的 `data-slot="sidebar"`，以及 `data-sidebar-drawer`；
   - `dsh.client.inject` 的 5 个模块名；
   - primitives 的 22 个导出名；
   - Host 面：`ctx.inject`、`ctx.effect`、`connection.fetch.register`、`ctx.get('uiWorkspace')`；
   - 数据文件不需要核对（自有格式）。
4. **安装验证**：插件管理器安装/启用；拒载时看 `incompatible-version` 附带的
   `runtimeVersion` 与 `requirements` 字段。
5. **运行验证**：浏览器控制台搜 `slot entry crashed`；GroupStore 读写各一次确认路由健康。

## 6. 2026-12-15 排查记录：「切换到神奇分组没有变化」

现象：视图选项菜单里点「神奇分组」后界面毫无反应。

机制（安装内 `dsh-client-ui-slots` 源码核实）：slot 条目渲染抛错时，
`SlotErrorBoundary.componentDidCatch` 调 `reportEntryError(key, entry, error, { abdicate: true })`，
条目被加入 `SlotCore.abdicated` WeakSet——**本页生命周期内不再重试**，该 cell 退回原生视图。
表现为静默无变化，错误只在浏览器控制台（`slot entry crashed in 'shell.overlay'`）。
`cordis_inspect → client/Slots.listSubTree(root: 'shell.overlay')` 里
`workspace-magic.topic` 显示 `active: false` 即此状态；同插件其它条目 `active: true` 不受牵连。
刷新页面或 HMR 重载插件（新条目对象）即可清除弃用标记。

已落地的防护（同日）：

- `TopicGuard` 错误边界包住神奇视图：崩溃时撤下神奇视图、切回原生「按工作区」视图并 toast 错误信息 +
  控制台 `[wsm]` 前缀堆栈，条目不再被宿主弃用；
- 渲染崩溃、找不到列表区、`react-dom` 不可用三种情况统一走同一个退回函数（先写原生 store、再切插件模式、最后提示）；侧栏折叠（`notice.topicRail`）保留神奇分组模式只提示，不再误报为不可用；
- `hostInfoSource` 改为惰性 `ctx.get('remote')?.$host`，避免 apply 时服务未就绪冻结为 undefined；
- `TopicView` 数据访问全部加形状防御（`byId`/`workspaceItems`/`statusOf`），宿主快照结构变化时
  降级为本视图异常而非条目崩溃。

## 7. 边界：什么情况仍需改代码

- DSH **重命名或删除**任一被引用 slot / 导出 / 服务方法 → 按 4.2/4.3 降级显示，随后改代码跟进；
- DSH **改变列表区 DOM 标记/结构或移除 `react-dom` 共享模块** → 神奇分组自动切回原生「按工作区」视图并提示，需跟进适配；
- DSH **改变共享 `Menu` 导出结构** → 视图选项菜单不再出现「神奇分组」，其余功能照常，需跟进适配；
- 数据模型想利用 DSH 新能力（如官方分组原语出现）→ 自主演进，与兼容无关。

除以上情形外，插件的加载、路由、对话框、菜单在任意未来版本上都应保持可用。
