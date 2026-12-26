# 随序 SUIRA · UI/UX 设计规范手册

> 整理自 **Michael Filipiuk（[@MichaelFilipiuk](https://x.com/MichaelFilipiuk)）** 的 X 主页系列「Design tip:」实战帖与 *UI Design Principles* 体系，并结合 **随序 SUIRA** Windows 桌面工作台的实际界面架构、两层表面法则（Two-Tier Surface Rule）与设计令牌约束制定。

---

## 一、核心设计哲学

1. **隐形界面（Invisible UI）**：优秀的桌面工具界面应当“退到内容之后”。用户不应被迫研究界面的结构，而是在不知不觉中顺畅完成截图、剪贴板回溯、整理与写作。
2. **微处见精度（Precision Over Decoration）**：*"Slop isn't an aesthetic, it's lack of care."* 真正建立信任感的不是炫目的渐变，而是复选框点击区、文件名截断方式、对齐基线、表单报错时机等低存在感细节的严谨度。
3. **做减法而非堆边框（Remove Rather Than Add）**：当界面显得杂乱时，不要再叠一层边框或分割线；先检查分组间距与视觉层级，通过留白（Negative Space）而非线条建立秩序。
4. **熟悉度优先（Familiarity Beats Novelty）**：遵循成熟的桌面与系统交互心智模型，不为了标新立异破坏用户的肌肉记忆。

---

## 二、九条核心实战准则（源自 `@MichaelFilipiuk` 原帖）

### 1. 长文件名在中间截断，而非末尾截断
> *"Design tip: truncate long file names in the middle, not at the end."*

- **为什么**：尾部省略（`text-overflow: ellipsis`）会直接裁掉文件扩展名（`.pdf` / `.png` / `.docx` / `.zip`）以及版本号后缀（`_v3` / `_final`），导致用户在同名系列文件中无法分辨哪个才是目标文件。
- **规范**：
  - 所有文件条目展示统一调用共享工具 `window.SuiraFileName`（`describeFileItem` / `truncateMiddleFileName` / `splitForMiddleEllipsis`），基于 `Intl.Segmenter` 字素簇安全切分，避免拆断 emoji/ZWJ 组合字符。
  - 从结构化完整路径列表（`meta.files` / `text` / `filePath`）提取原始 basename，避免采集期尾截导致扩展名丢失或出现双省略号；单文件名中的 `、` 不被误拆分，多文件列表按结构化数组分别保留扩展名与数量尾缀。
  - 在浮引岛等窄卡（如 600×196 下的 ~62px 名称槽）采用双段 Flex 中间省略（`.file-name-head` 收缩省略 + `.file-name-tail` 锁定后缀与扩展名），确保中英文长文件名后缀在视觉上始终完整可见。
  - 完整原名始终保留在 `title` 与 `aria-label` 中，确保悬停与读屏可访问。
- **项目落地点**：剪贴板历史条文件卡（`src/clipboardbar.js`）、浮引岛文件暂存卡（`src/island.js`）、任务匣与内容库文件卡（`src/app.js`）。

---

### 2. 点击复选框 / 开关的标签文字必须能触发勾选
> *"Design tip: clicking a checkbox's label should tick the box."*

- **为什么**：复选框本身往往只有 16px–38px，让用户精准瞄准小方块是典型的桌面端微摩擦。点击整行说明文字都应直接切换状态。
- **规范**：
  - 所有 `<input type="checkbox">` 与拨片开关必须包裹在 `<label>` 内，或通过显式 `for="id"` 与对应标签关联，禁止使用裸 `<span>` 充当开关标题。
  - 关联标签统一声明 `cursor: pointer; user-select: none;`，避免连续快速切换时误选文字。
- **项目落地点**：截图套壳弹层“窗口顶栏”开关（`src/overlay.html` / `src/overlay.css`）、主设置页所有开关行 `label.setting-row`、日历“隐藏已完成” `.completed-filter`、Markdown 底部“同步滚动”开关（`src/styles.css`）。

---

### 3. 用户正在输入时，不要立刻抛出报错
> *"Design tip: don't show an error while someone is still typing."*

- **为什么**：用户在打字中途本来就处于未完成状态；每敲一个字就亮红框或弹报错会制造焦虑并打断思维。应遵循 **Reward Early, Punish Late（正向反馈尽早给，错误提示延迟出）**。
- **规范**：
  - **输入期间（`input`）**：不新增错误态；仅清除当前字段自身的 `aria-invalid` 与字段级错误提示（不互相清除其他字段的报错）；一旦满足校验条件，立刻给出正向反馈（`.is-ok` / 启用提交按钮）。
  - **失焦 / 提交（`blur` / `change` / `submit` / `Enter`）**：校验规则与主进程（`lib/service-endpoint.js`、`lib/calendar-sync.js`）保持一致；保存返回 `{ ok: false }` 时保留用户草稿与字段级错误提示不回滚覆写；确认弹窗按 `Enter`（忽略输入法组字期）直接触发提交校验并提示不匹配，日历订阅提交失败后自动将焦点回焦到地址输入框。
- **项目落地点**：确认弹窗 `openModal`（`src/app.js`）、翻译/语音服务 URL 与配置表单（`src/app.js`）、日历订阅地址输入（`src/workspace.js`）、通用 `[aria-invalid="true"]` 样式（`src/styles.css`）。

---

### 4. 深色模式所需的对比度比你以为的更低
> *"Design tip: dark mode needs less contrast than you think."*

- **为什么**：在深色背景上使用纯白文字（`#ffffff` / `#f5f5f5`）和过亮描边（22%–28% 白色透明度）会产生明显光晕（Halation）与网格感，长时间阅读极易疲劳。
- **规范**：
  - 深色正文使用柔白（如 `#e4e5e9`–`#edeef0`），次要文字与辅助文字分层递减（如 `#b0b3bc` / `#9499a4`），在普通卡片底色与日历周末/调休语义淡色底（如 `--t3-pine-wash`、`--t3-stone-wash`）上均严格满足 **WCAG AA >= 4.5:1**。
  - 深色边框与分割线对比度控制在浅色模式的约 65%–75%（发丝线 `~9%–10%`，强描边 `~16%–18%`），用表面明度阶梯而非刺眼亮线区分层级。
  - 深色下的浅色主按钮前景色使用深炭色（`#141416`）而非纯黑 `#000000`。
- **项目落地点**：`src/theme.css` 深色模式语义令牌与 Mist 暗色令牌（`--t3-*`）。

---

### 5. 带阴影的卡片用外环（Ring）替代实边（Border）
> *"Design tip: if a card has a shadow, use a ring instead of a border. The border stays a pale line on top. The ring merges with the shadow into one crisp edge."*

- **为什么**：当卡片同时拥有 `border: 1px solid` 和 `box-shadow` 时，实色边框会盖在背景与阴影之间形成一条发灰发白的“夹层线”；改用 `box-shadow` 内的 `0 0 0 1px` 半透明外环（Ring），轮廓会与投影自然混合，边缘极其利落。
- **规范**：
  - 凡具备海拔投影的纸面卡片（`.setting-card`、`.summary-card`、`.trail-row`、`.library-card`、`.modal-card`、`.preview-card`），采用 `border: 0` + `box-shadow` 组合外环（`0 0 0 1px var(--tier-paper-border)` + 多层柔和投影 + 顶部高光）。
  - 悬停态通过切换外环强度（`var(--tier-paper-border-strong)`）与投影深度表达抬升，不引入硬边框跳动。
  - 无障碍兜底：在 `@media (forced-colors: active)` 高对比度模式下自动恢复 `1px solid CanvasText` 实边。
- **项目落地点**：`src/theme.css`（新增 `--tier-paper-card-ring-shadow` / `--tier-paper-card-ring-shadow-hover`）、`src/workbench-surface.css`、`src/workspace-mist.css`。

---

### 6. 侧边栏标题与导航图标对齐，而非与悬停背景框对齐
> *"Design tip: in a sidebar, line the section headers up with the icons, not with the edge of the hover box. That way the text reads in one clean line down the left."*

- **为什么**：侧栏导航项为了美观往往带有左右内边距（Hover Box 向外扩 10px–12px）。如果顶部品牌或分组标题贴着悬停框外缘放，左侧视觉基线就会出现“锯齿错位”。
- **规范**：
  - 侧栏头部品牌图标、分组标题 `.sidebar-label` 与下方 `.nav-item` 图标容器共享同一条左侧像素基线（侧栏内边距 `10px` + 导航项内边距 `10px` + `1px` 边框 = `21px` 轴线）。
  - 任务匣左栏 `.column-head`、`.task-filters` 与 `.task-row-mark` 状态标记对齐同一左侧像素基线（`25px` 轴线）；速记侧栏头部徽标与搜索框图标对齐同一左侧基线（`20px` 轴线）。
- **项目落地点**：`src/workbench-surface.css`、`src/styles.css`、`src/notes.css`。

---

### 7. 工具栏属于列表，不属于标签页
> *"Design tip: the toolbar belongs to the list, not to the tabs."*

- **为什么**：当搜索框/筛选工具栏放在视图标签（Tabs）上方时，用户会困惑“这里搜索的是当前标签，还是全部视图？”。标签界定范围，工具栏操作该范围内的列表。
- **规范**：
  - 自上而下的信息层次严格为：**标题（Header） → 视图/状态标签（Tabs） → 搜索与列表工具栏（Toolbar） → 列表主体（List）**。
  - 工具栏与列表之间的垂直间距小于工具栏与上方标题/标签区的间距，利用接近律强化归属关系。
- **项目落地点**：任务匣左栏（`src/index.html` 与 `src/workbench-surface.css`：将 `.task-filters` 状态标签移至 `.task-search` 搜索框上方，使搜索框紧贴 `#task-list`）、内容库 `.toolbar` 与 `#library-grid` 间距收敛。

---

### 8. 卡片标题与描述是一体的
> *"Design tip: a card's title belongs with its description."*

- **为什么**：如果标题与正文之间的间距接近甚至等于正文到底部按钮的距离，卡片内部信息就会散成孤立的三行。
- **规范**：
  - 卡片内 **标题 → 描述/正文** 间距控制在 `4px–6px`（紧密耦合）。
  - **正文 → 操作栏/页脚** 间距控制在 `12px–16px`（明确分区）。
  - 设置项行内标题 `<b>` 与副说明 `<small>` 保持 `2px–3px` 紧贴，空状态标题与说明保持 `4px` 紧贴、主操作按钮拉开 `12px` 以上。
- **项目落地点**：`src/workbench-surface.css`（`.library-card`、`.shelf-card`）、`src/ui-primitives.css`（`.suira-empty`）。

---

### 9. 按“轮次 / 因果单元”留白
> *"Design tip: space an AI chat by turn. Everything that belongs to a message sits close to it, and the room goes between turns."*

- **为什么**：在 AI 对话、OCR 识别派生链、任务收集流中，一条主内容及其附属派生结果（译文、识别文字、快捷操作）属于同一“轮次（Turn）”；如果组内与组间间距一样大，用户难以一眼分辨哪段识别结果属于哪张截图。
- **规范**：
  - **单元内部（Intra-turn）**：主内容 → 派生卡（`.derived-wrap`）→ 行内操作区，间距紧凑（`6px–8px`）。
  - **单元之间（Inter-turn）**：不同任务收集条目/消息轮次之间保持明显呼吸感（`16px–20px` 上下留白）。
- **项目落地点**：任务匣详情收集流（`src/workbench-surface.css`、`src/workspace-mist.css`）。

---

## 三、基础视觉与交互系统规范（源自 *UI Design Principles*）

### 1. 空间与网格系统
- 全站基于 **4px / 8px 数学倍增节奏**：`--space-1: 4px`、`--space-2: 8px`、`--space-3: 12px`、`--space-4: 16px`、`--space-5: 24px`、`--space-6: 32px`。
- 禁止元素“凭感觉悬浮”：所有控件高度按统一阶梯对齐（常规按钮 `36px`，紧凑工具按钮 `28px–32px`）。

### 2. 排版与字号层级
- 字体族全站统一 **MiSans VF**（`--font-ui`），数字、计数、时间戳、快捷键全面启用 `font-variant-numeric: tabular-nums`。
- 全站仅使用四档字号：`12px`（辅助/标签）、`13px`（正文/控件）、`15px`（卡片/分区标题）、`20px`（页面主标题）；层级优先依靠字重、颜色对比与间距表达，而非随意增加字号档位。

### 3. 色彩与令牌纪律（60-30-10 & 零硬编码）
- **60% 中性画布底色**（`--tier-paper-canvas` / `--tier-float-bg`）、**30% 结构卡片表面**（`--tier-paper-elevated` / `--tier-paper-sheet`）、**10% 品牌与语义强调**（`--accent-9`、`--danger`、`--success`）。
- **令牌硬约束**：除 `src/theme.css` 与 `src/tool-art.css` 外，所有业务样式、HTML 与 JS 严禁出现硬编码颜色字面量（由 `tools/token-lint.js` 自动拦截）。

#### 默认主题 · 雾白

浅色工作台沿用白色画布（`#FCFCFC`）和纯白卡片，正文使用中性墨黑（`#27272A`）。主按钮使用略带松色的墨灰（`#394B43`）配白字，选中底色用极浅的灰绿（`#EAF0ED`）。双翼标识保持黑白。深色模式使用中性炭灰底。切换明暗模式和选择背景预设互相独立。

#### 可选主题 · 宣纸朱砂

沿用随序的双翼轮廓，取印章的朱砂、书写的松烟墨、宣纸的暖白和装帧的黄铜色。色值为屏幕阅读调校，以下为浅色和深色的成对用法。

| 角色 | 令牌 | 浅色 | 深色 | 使用位置 |
| --- | --- | --- | --- | --- |
| 宣纸 | `--paper-base` | `#FAF8F3` | `#201F1C` | 页面底色，深色时用暖墨底 |
| 纸面 | `--paper-sheet` | `#FFFEFA` | `#292824` | 文档卡片、日程列表 |
| 松烟墨 | `--paper-ink` | `#2D2925` | `#F6EFE3` | 正文、标题、常用图标 |
| 淡墨 | `--paper-muted` | `#70675C` | `#BCB2A4` | 时间、路径、辅助说明 |
| 朱砂 | `--seal` | `#AD422D` | `#F0A588` | 双翼印记、当前日期、主按钮 |
| 印面文字 | `--seal-on` | `#FFFDF8` | `#2D1811` | 仅与朱砂实底搭配 |
| 朱砂文字 | `--seal-ink` | `#963923` | `#FFB496` | 选中项、链接、焦点 |
| 黄铜 | `--paper-bronze` | `#B69260` | `#CCAA78` | 装订环、细节。节气文字用 `--ochre-ink` |

- 同一区域保留一个醒目的主操作，次操作使用纸面和墨字。选中态叠加轮廓、底色或勾选标记。删除、失败沿用危险语义色和文字提示。
- 大面积留白承担阅读，远山只出现在 Markdown 首页。打开文档后收起装饰。窗口按钮遵循 Windows 的右上角布局。
- 新控件从上表或共享强调色取值。保留用户指定的颜色、第三方软件图标、文件夹分类和标注原色。
- 雾白保留存储键 `mist`，宣纸朱砂使用 `xuan`。在 `lib/palette.js` 维护阶梯色，用 `node tools/theme-css.js` 更新生成段。语义色在 `src/theme.css` 维护。调整时复查浅色、深色和窄窗口，普通文字与底色的对比度至少为 4.5∶1。

### 4. 同心圆角与两层表面法则
- 遵循 **同心圆角公式**：`R_inner = R_outer - padding`（面板 `12px–16px` → 卡片 `12px` → 控件 `8px` → 徽标 `6px` → 胶囊 `999px`）。
- **第一层（瞬态透光浮层）**：随手面板、剪贴板条、浮引岛、悬浮 Toast、录屏条使用 `--tier-float-*`。
- **第二层（沉浸温润纸面）**：主工作台、日历、Markdown、速记本使用 `--tier-paper-*`，单光源（顶光）微高光 + 外环投影，避免廉价全屏玻璃叠加。

### 5. 组件全生命周期状态矩阵
每个交互组件必须显式设计并验证 8 类状态：
`Default` · `Hover` · `Active`（`scale(0.97)` 50ms 轻压反馈） · `Focus-visible`（`2px solid var(--focus-ring)`，仅键盘出现） · `Disabled`（降低不透明度并移除手型指针） · `Loading` · `Empty`（含图标、短标题、说明与明确行动按钮） · `Error`（延迟至失焦/提交展示，重输入即清）。

---

## 四、随序 SUIRA 落地对照与验收矩阵

| # | 设计准则 | 审计发现的现状问题 | 落地实现文件 | 自动化验证 |
|---|---|---|---|---|
| 1 | 文件名中间截断 | 文件卡使用尾部 `ellipsis`，长文件名扩展名与版本尾缀被截断 | `src/components/filename-format.js`、`src/clipboardbar.js`、`src/clipboardbar.html`、`src/island.js`、`src/island.html`、`src/app.js`、`src/index.html` | `tests/test-design-spec-rules.js` |
| 2 | 复选框标签联动 | 套壳“窗口顶栏”为非关联 `<span>`；设置开关行与部分 checkbox `<label>` 缺 `cursor: pointer` / `user-select: none` | `src/overlay.html`、`src/overlay.css`、`src/styles.css` | `tests/test-design-spec-rules.js` |
| 3 | 输入时不抛报错 | 确认弹窗与配置表单缺少“输入即清错误、失焦/提交再报错”的状态机与 `aria-invalid` 语义 | `src/app.js`、`src/workspace.js`、`src/styles.css` | `tests/test-design-spec-rules.js` |
| 4 | 深色模式低对比度 | 暗色 Mist 与通用暗色描边/正文对比度偏硬（`#f5f5f5`、`#565659`、`28%` 亮边、`#000000`） | `src/theme.css` | `tests/test-design-spec-rules.js` + `tests/test-ui-visual-system.js` |
| 5 | 阴影卡片用 Ring 替 Border | 带投影卡片叠了 `1px solid` 实边与 `box-shadow`，边缘发灰 | `src/theme.css`、`src/workbench-surface.css`、`src/workspace-mist.css` | `tests/test-design-spec-rules.js` |
| 6 | 侧边栏与列头左基线对齐 | 顶栏品牌（18px）与导航图标（22px）差 4px；任务匣列头（8px）与任务行（14px）错位；速记侧栏头错位 | `src/workbench-surface.css`、`src/styles.css`、`src/notes.css` | `tests/test-design-spec-rules.js` |
| 7 | 工具栏归属列表而非标签 | 任务匣左栏搜索框放在“全部/进行中/已完成”标签上方，归属含糊 | `src/index.html`、`src/workbench-surface.css` | `tests/test-design-spec-rules.js` |
| 8 | 卡片标题紧贴描述 | 内容库卡片标题到正文（10px）与正文到操作栏（12px）间距过于接近；空状态间距未拉开层次 | `src/workbench-surface.css`、`src/ui-primitives.css` | `tests/test-design-spec-rules.js` |
| 9 | 按轮次留白 | 任务匣详情内收集卡组内与组间留白比例不够鲜明 | `src/workbench-surface.css`、`src/workspace-mist.css` | `tests/test-design-spec-rules.js` |
