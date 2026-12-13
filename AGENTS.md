# 架构硬约束（详见 `ARCHITECTURE.md`）

- 固定路线：**Electron 轻量桌面主应用（窗口按需创建，后台只保留极简常驻进程）+ 4 个轻量 C++20 原生 DLL + 按需独立短命重型 Worker + SQLite / 本地加密存储 + 独立官网与支付门户 `pay-portal/`**。
- 四个原生 DLL 各有单一职责：`suira_capture.dll` 使用 DXGI 截屏；`suira_stitch.dll` 使用 SIMD 拼接长图；`suira_input.dll` 负责输入监听；`suira_winocr.dll` 使用 WinRT 离线识字。
- 不提议改用 C# + WinUI 3 重写，也不重新启动原生宿主 / WebView2 桌面迁移方案；除非仓库所有者明确改变架构决定。
- 一个功能只有一个主人；跨层消息使用由 Electron 主进程管理的一套 IPC 契约；重型 OCR、语音、视频编码等任务必须按需启动独立子进程并在完成后退出。
- 必须完整保留 `assets/fonts/MiSansVF.ttf` 与 `assets/fonts/MiSans-LICENSE.pdf`，不得裁剪或改写。
- 重大功能或跨层改动开工前先答清四问：属于哪一层、数据存哪谁是唯一数据源、走什么 IPC、旧代码如何冻结或删除。

# 完成任务后的固定流程

- 完成与改动相匹配的验证。
- 清理本次及此前已确认无用的缓存、临时文件、旧测试包和旧打包产物。优先运行 `npm run clean`；其他目标先确认用途和绝对路径。
- 保留用户数据、密钥、当前运行环境、依赖、有效测试源码和正在使用的文件，不做笼统清空。
- 提交完成的改动并正常推送到当前关联的 GitHub 分支；禁止强制推送。推送后核对远端提交与本地 HEAD，并检查工作区状态。
