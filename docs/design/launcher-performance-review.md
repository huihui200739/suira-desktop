# 随序首帧与窗口交接巡检

2026-12-26 · Windows · 0.2.112

## 优先级与边界

用户打断当前工作时，第一下按键需要落在正确的窗口，点「粘贴」需要回到原输入框。无法确认目标时保留复制，允许手动继续。先处理遮挡、失焦和长任务，再减轻首屏绘制。

| 开工四问 | 决定 |
| --- | --- |
| 谁负责 | 主进程管理窗口、更新资格、目标校验和内容读取。渲染层管理首帧、焦点、筛选及可见卡片。应用索引负责解析快捷方式 |
| 数据存在哪里 | 沿用 SQLite 内容库与设置。窗口只短暂持有本次唤起的目标快照，主窗口失焦即作废 |
| 走什么 IPC | 沿用 `quick:show-main`、`return:commit`、`content:list`、`settings:get`、`capture:finish`。最近内容请求沿用列表返回类型，筛选复用 panel-context。历史条仍先检查可访问范围 |
| 删掉什么 | 去掉首屏伪变更、重复列表与登录项探测、二次同步解析全量快捷方式和静态键帽的 3D 合成。沿用按需建窗与闲置销毁，字体及许可原样保留 |

## 延迟与内存

同一机器使用临时资料库，102 条合成内容。起点为主进程收到显示 IPC，终点为字体就绪且连续两帧可见、38 键准备完毕或历史条已选中首卡。每次重建后复用四次，再销毁窗口。窗口新建包含每组首次，主进程未重启。测试关闭选区读取和系统热键，无法覆盖物理按键分发、其他程序拦截或 DWM 真正出屏时间。

| 指标，单位 ms | 改前 5 次新建、20 次复用 | 改后并发检查 8 次新建、32 次复用 | 改后单跑 8 次新建、32 次复用 |
| --- | ---: | ---: | ---: |
| 面板新建，中位数 / 最大值 | 342 / 704 | 265 / 643 | 264 / 635 |
| 历史条新建，中位数 / 最大值 | 281 / 340 | 229 / 257 | 223 / 234 |
| 面板复用，中位数 / P95 | 10 / 12 | 11 / 15 | 11 / 13 |
| 历史条复用，中位数 / P95 | 12 / 15 | 15 / 20 | 14 / 19 |

取最近秩。前后批次负载不同，并发时另有 Chrome 检查。复用时间略增，样本不足以推断跨机器收益。单跑时新资料库的第一次面板在 269 ms 显示，后两帧相距约 357 ms。追踪中见到首次图形着色器工作，冷启动长尾仍存在。另一条 CDP 验收路径也曾出现 310 ms 的复用样本。

首屏两类窗口各从 2 次列表请求降至 1 次，数据未变时复用为 0 次。面板设置从 5 次降至 2 次，最近内容只传符合条件的 0 或 1 条。历史条首批从 72 张降至 20 张，滚动时保留选中项，覆盖 2,000 条样本和横纵两个方向。预载完整 MiSans，在解析控件期间开始解码，避免先按后备字体排一次整屏。静止图标取消透视重采样，悬停保留抬升与倾斜。

开发镜像 suira-dev.exe 可能返回 isPackaged=true。启动约 12 秒后更新器加载，日志出现缺少 app-update.yml。修复前四次托盘冒烟中，第二个采样段的最大事件循环延迟为 810、132、1578、1466 ms。用 defaultApp 区分源码启动后，三次复测该段分别为 118、115、116 ms，工作集峰值均为 138 MB，私有内存峰值为 143–147 MB。监测分辨率 100 ms，预算按仓库规则排除启动首段，三次首段分别为 409、384、605 ms。此结论仅覆盖开发镜像和短时测试，正式安装版保留检查入口，未实测安装包在线更新。

## 复现

```powershell
$env:SUIRA_LAUNCH_ROUNDS = '8'
node tools/launcher-profile-check.js
npm run verify:latency
npm run test:budget
node tools/electron-core-check.js --native-dialog
node tools/latency-live-check.js --library --focus
node tools/electron-pin-drag-check.js
node tools/workbench-check.js --search
node tools/panel-composition-check.js --surface=panel
```

实窗测试依次执行。原生另存检查核对所属进程、父窗口和 Z 序后，仅关闭夹具自己的对话框。另存像素测试使用隔离的输出路径。回贴检查需要本地测试编辑器获得前台，校验原进程收到 Ctrl+V 和隔离剪贴板的文本，避免覆盖用户剪贴板。钉图核对 WS_EX_TOPMOST，仍需用目标应用验证两个置顶窗口的相对顺序。人工覆盖范围见[实机清单](../REAL-MACHINE-CHECKLIST.md)。

设计和测量参考 [Electron 性能建议](https://www.electronjs.org/docs/latest/tutorial/performance)、[窗口首帧](https://www.electronjs.org/docs/latest/api/browser-window)、[Chromium 性能追踪](https://www.electronjs.org/docs/latest/api/content-tracing)与[关键资源预载](https://web.dev/articles/preload-critical-assets)。
