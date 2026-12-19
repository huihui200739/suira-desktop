# 随序 SUIRA · 3D 电影级宣传片制作流水线

基于最新实机界面（v0.2.91）实时采集 + Three.js PBR/GLSL 3D 摄影棚 + 124 BPM 节拍锁定运动控制摄影机（Catmull-Rom 样条运镜、变速坡道、动态焦段呼吸、侧倾过弯）+ 48kHz 立体声程序化配乐与拟音。

## 渲染流程

```powershell
# 1. 在隔离临时配置下，从当前最新 Electron 应用实时采集全套明暗界面图
node promo-video/capture_latest_ui.cjs
node promo-video/capture_polish_ui.cjs

# 2. 合成 124 BPM 48kHz 立体声电影配乐与帧精准 UI 拟音
python promo-video/build_audio.py

# 3. 快速导出 14 张全幕关键帧做视觉质检
node promo-video/render.mjs --keyframes

# 4. 离线渲染 1920x1080 @ 60fps 母版成片（输出至 promo-video/output/）
node promo-video/render.mjs --fps=60
```

## 七幕结构（63.40s · 124 BPM）

1. **01 / 一键唤起（0.0s – 7.7s）**：蓝宝石磨砂水晶 `Alt` 3D 实体键帽微距环绕 → 蓄力停顿 → 物理按下触发地面扩散光波与极速推镜头转场。
2. **02 / 随手面板（7.7s – 17.4s）**：最新 v0.2.91 38 键随手面板 3D 浮空展开、Fluent 跨键光波、微距滑过浅金宝石 `Pro 已激活` 徽标、墨夜 ↔ 雾白实时棱镜切换与 20 工具箱景深展示。
3. **03 / 精准捕获（17.4s – 27.1s）**：DXGI 区域框选吸附 + 实时浮空标注工具栏 + 绿色十字线取色放大镜 + WinRT 离线识字激光扫描与画面原地覆盖翻译。
4. **04 / 整理归档（27.1s – 38.7s）**：倾斜追焦横移浏览新版剪贴板画廊（自定义标签与多选发图）→ 光流轨迹汇入新版 6 色立体文件夹「我的任务」。
5. **05 / 沉浸工作流（38.7s – 48.4s）**：Markdown 双栏预览 · AI 看板（实时会话状态）· 农历日历三联弧形展厅 S 型摇臂巡航与全景大拉镜。
6. **06 / 原生内核（48.4s – 54.2s）**：垂直俯冲进入地下穹顶，展示四个 C++20 原生 DLL（`suira_capture` / `suira_stitch` / `suira_input` / `suira_winocr`）晶体阵列。
7. **07 / 随序 SUIRA（54.2s – 63.4s）**：由 `assets/brand.svg` 精确路径实时 3D 挤出的双翼蓝宝石徽标合拢定格，配合变形宽银幕青色光晕与 MiSans 品牌落版。
