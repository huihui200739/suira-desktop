# 第三轮实机巡检 · 新图形缓存与贴图

2026-12-27 · Windows 单屏 · 150% 缩放 · 0.2.112 开发镜像。对照[上一轮](launcher-performance-review.md)与 12 月 26 日的人工记录。通过项保留原操作，只改动已证实的问题。

## 改动边界

- 主进程选择 Windows 绘制策略，负责唤出和交接截图窗口。钉图模块负责落点。面板渲染层处理材质和最近内容。
- SQLite 继续保存设置和内容。选区取本次截图会话，置顶状态取实际窗口。无新增持久缓存、预建窗口或常驻进程。
- 复用 `capture:finish` 的区域、`pin:data` 的读取路径和既有设置、更新通知。测试观察器仅注入隔离实例。
- 移除截图层退出前建钉图、重复的设置与更新快照请求。面板沿用 8 秒回收，保留完整字体。没有改动四个原生 DLL、Worker 或用户绑定。

## 新图形缓存下的慢帧

沿用上轮的 102 条合成内容、主窗口加载后等 700 ms、关闭选区读取和系统热键。从主进程收到显示请求到字体就绪且连续两个动画帧满足内容条件。每次新进程使用独立的空资料目录，只填充夹具。保留系统驱动缓存，不触碰个人资料。该口径不包含物理键盘分发、进程启动或 DWM 实际显示时间。

| 五次独立新资料目录，单位 ms | 改前 | 改后 |
| --- | --- | --- |
| 面板首次就绪，按运行顺序 | 602、633、739、604、615 | 282、283、294、276、296 |
| 就绪中位数 / 最大值 | 615 / 739 | 283 / 296 |
| 窗口 show 事件中位数 | 241 | 253 |
| 两次帧回调间隔中位数 / 最大值 | 367 / 496 | 15 / 31 |

窗口显示事件本身没有提速。Chromium 追踪中一次 GPU 主线程光栅任务约 239 ms，首唤卡顿集中在显示后的绘制。单窗口追加开关仍有 629 ms 样本。Windows 进程启动时改用 CPU 绘制页面图块，实测 `rasterization=disabled_software`，`gpu_compositing` 和 `2d_canvas` 仍为 `enabled`。同一版本强制 GPU 光栅化后，空目录首唤 / 同目录重启分别为 607 / 273 ms，默认策略为 276 / 287 ms。只有一对重启对照，不能推断所有机器热启动收益。

按[Chromium 的开关定义](https://chromium.googlesource.com/chromium/src/gpu/+/refs/heads/main/config/gpu_switches.cc)区分页面光栅化和窗口合成，显式启动参数 `--enable-gpu-rasterization` 可恢复 GPU 路径。调试时参考 [Electron 窗口显示时机](https://www.electronjs.org/docs/latest/api/browser-window)和[性能建议](https://www.electronjs.org/docs/latest/tutorial/performance)。

## 连续唤出

同进程各重建 10 次，每次复用 4 次，隐藏间隔 150 ms。新建含首次，取最近秩。

| 窗口 | 新建中位数 / 最大值 | 复用中位数 / P95 / 最大值 | 复用 show 事件中位数 / P95 |
| --- | --- | --- | --- |
| 随手面板 | 229 / 289 | 11 / 20 / 21 | 4 / 6 |
| 历史条 | 213 / 248 | 16 / 22 / 23 | 5 / 8 |

上轮复用 P95 为 13 / 19 ms，本轮仍有帧调度波动。另以 35 ms 隐藏间隔各复用 28 次，面板 P95 / 最大值为 36 / 72 ms，历史条 27 / 28 ms。最慢面板样本在 6 ms 触发 show，两帧回调分别在渲染检查开始后 27 / 64 ms，主进程计时器间隔达 59 ms。未确认该次调度停顿的单一原因。复用期间未重新取列表、设置或更新快照。打开选区读取后还有前台应用响应和剪贴板事务成本，本表未覆盖。

另一路空库 CDP 复用仍测到一次 48 ms，隐藏 8032 ms 后进程中的面板被回收，再开 137 ms。17 秒托盘冒烟 4 次采样工作集峰值 138 MB，私有内存 144 MB，零采样缺口。不能代替全天待机和多屏测试。

## 绘制代价与其他工作流

- **高刷屏**。303 条素材按现有规则每页 60 张，滚动及切换筛选各取 120 帧。GPU 光栅化时，滚动帧间隔中位数 / P95 / 最大值为 4.2 / 4.7 / 245.8 ms，CPU 路径为 8.2 / 8.5 / 20.9 ms。筛选时两者 P95 分别为 4.4 和 8.5 ms。多次重跑 CPU 路径的滚动中位数落在 4.2–8.3 ms。本机取舍偏向减少首次停顿，代价是持续滚动时部分帧多等一个刷新周期。仍需低功耗 CPU 和多屏 4K 实测。
- **截图与钉图**。原路径中两张钉图均报告可见，实际已失去置顶且落在相同位置，中心像素也不匹配。现在先收起截图层，再按选区所在显示器的工作区放置钉图。按逻辑像素取宽，边缘夹紧，同位置重复钉图错开。恢复中的窗口沿用保存的位置和置顶设置。两次各 120 帧拖选 P95 为 4.3、4.4 ms。自动化通过窗口内输入执行 P、Q，调用实际显隐处理函数，核对两张图的桌面像素、置顶、尺寸及恢复数量。使用合成色块，未注册物理 Alt+F8。另测了连续拖动和收起再恢复。
- **浅色玻璃**。在深色背景上，默认实时玻璃的动作标题对比度仅 3.24。只提高面板浅色实时玻璃的底色占比，改后为 5.31。深浅主题 × 浅、深、复杂背景六组均通过。新增采样取 T 键名称旁的实际背景和文字计算色，另保留键帽边缘及选中项检查。
- **整理后继续**。任务页用四列网格验证方向键沿第二列往返及 Esc 保词。素材库覆盖快速换词后回车，历史条覆盖横排、分栏及深处命中。关闭自动粘贴后显式点击素材详情的粘贴，测试编辑器收到一次 Ctrl+V，核对原进程与隔离文本。浮引岛和面板轮换示例改为用户当前绑定，不覆盖个人配置。

## 复验

实窗脚本逐个运行，避免测试目标间互抢焦点。比较图形路径用相同版本和不同临时资料目录。复用次数和进程重启次数分别统计。输出目录可通过 `SUIRA_COMPOSITION_DIR` 指定。

```powershell
$env:SUIRA_LAUNCH_ROUNDS = '1'
node tools/launcher-profile-check.js --restart --gpu-raster
node tools/launcher-profile-check.js --restart
$env:SUIRA_LAUNCH_ROUNDS = '10'
node tools/launcher-profile-check.js
$env:SUIRA_LAUNCH_ROUNDS = '7'
$env:SUIRA_REOPEN_MS = '35'
node tools/launcher-profile-check.js
Remove-Item Env:\SUIRA_LAUNCH_ROUNDS, Env:\SUIRA_REOPEN_MS
node tools/electron-core-check.js --pin-flow --measure-motion
node tools/electron-core-check.js --native-dialog
node tools/electron-pin-drag-check.js
node tools/latency-live-check.js --library --focus
node tools/workbench-check.js --search
node tools/workbench-check.js --measure-motion --gpu-raster
node tools/workbench-check.js --measure-motion
node tools/panel-composition-check.js --surface=panel
npm run verify:latency
npm run test:budget
```
