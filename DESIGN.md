---
name: Acme AI Studio
description: 导演对话与专业剪辑共用的深色分镜工作台
colors:
  accent: "#ffbc65"
  ok: "#66dbc2"
  hot: "#f8c179"
  blue: "#a4c9ff"
  bg: "#101419"
  rail: "#131a21"
  panel: "#181e25"
  field: "#212932"
  line: "#303842"
  muted: "#a6b2c1"
  ink: "#f2f5f9"
  button-ink: "#21190e"
  hover: "#313c47"
  accent-hover: "#ffd08c"
  monitor: "#0e1216"
  switch-active: "#36414f"
  message: "#2c3846"
  scope: "#181f27"
  send-disabled: "#3a4654"
  send-disabled-ink: "#c0c9d4"
  shot-active: "#372f26"
  adopted: "#1e3333"
  disabled: "#252d36"
  disabled-ink: "#99a4b1"
typography:
  welcome:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.4
  welcome-mobile:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "20px"
    fontWeight: 600
    lineHeight: 1.4
  welcome-short:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.4
  title:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.4
  panel-title:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "15px"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
  control:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.35
  label:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "12px"
    fontWeight: 400
  status:
    fontFamily: '"Segoe UI", system-ui, "Microsoft YaHei", sans-serif'
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.5
  version:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.35
  message:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.75
  request:
    fontFamily: '"Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.65
rounded:
  thumb: "4px"
  frame: "6px"
  control: "7px"
  row: "8px"
  conversation: "12px"
  dialog: "13px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  pad: "18px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.button-ink}"
    rounded: "{rounded.control}"
    padding: "6px 11px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
  button:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    typography: "{typography.control}"
    padding: "6px 11px"
  button-hover:
    backgroundColor: "{colors.hover}"
  button-disabled:
    backgroundColor: "{colors.disabled}"
    textColor: "{colors.disabled-ink}"
  button-adopted:
    backgroundColor: "{colors.adopted}"
    textColor: "{colors.ok}"
  button-flat:
    textColor: "{colors.muted}"
    rounded: "{rounded.control}"
    padding: "5px 7px"
  field:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "9px 10px"
  workspace-active:
    backgroundColor: "{colors.switch-active}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "6px 16px"
  composer:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    rounded: "{rounded.conversation}"
    padding: "10px 12px"
  scope:
    backgroundColor: "{colors.scope}"
    rounded: "{rounded.control}"
    padding: "6px 7px"
  send-disabled:
    backgroundColor: "{colors.send-disabled}"
    textColor: "{colors.send-disabled-ink}"
  message:
    backgroundColor: "{colors.message}"
    textColor: "{colors.ink}"
    typography: "{typography.message}"
    rounded: "{rounded.conversation}"
    padding: "9px 14px"
  navigation:
    backgroundColor: "{colors.rail}"
    textColor: "{colors.muted}"
    typography: "{typography.label}"
    padding: "16px 8px"
  shot:
    textColor: "{colors.ink}"
    rounded: "{rounded.row}"
    padding: "9px 8px"
  shot-active:
    backgroundColor: "{colors.shot-active}"
  take:
    rounded: "{rounded.frame}"
    width: "96px"
    padding: "2px"
  dialog:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    rounded: "{rounded.dialog}"
    width: "min(92vw, 650px)"
---

# Design System: Acme AI Studio

## Overview

**Creative North Star: "分镜剪辑台"**

画面占据最醒目的位置。石墨灰面板衬托《暮色信号》的海岬、夕阳和人物剪影。创作者可以在同一块监看区试一镜，拖动分界线看差异，再决定哪一版进入剪辑。

镜头号贯穿分镜表、预览与时间线。即使顺序改变，创作者仍能按原编号找回同一镜，分清正在看哪版、剪辑用哪版、审核到哪一步。

**Key Characteristics:**

- 画面完整显示，工具贴近操作对象。
- 琥珀色标出当前选择，青绿勾标出已采纳的剪辑版本。
- 桌面并排查看，手机普通模式先对话，专业模式先看画面和版本。

## Colors

### Primary

**琥珀**用于当前工具、候选描边、键盘焦点和实心按钮。深褐字配琥珀底，悬停时底色变浅。

### Secondary

**青绿**用于已采纳版本的勾和「已采纳」文字。**浅金**标记「待审核」和报价提醒，**浅蓝**标记「生成中」和可展开的逐镜详情。

**The 选版与审核 Rule.** 版本标签区分「入剪」与「预览」。只有已经采纳并用于剪辑的版本显示青绿勾。

### Neutral

石墨灰底上依次提亮工具栏、侧栏与输入框。冷白用于标题与正文，灰蓝用于时长、说明与未选中的导航项。模式切换和生成方式共用蓝灰选中底色。用户消息靠右，带深蓝灰底，导演回复直接排在对话面板上。

## Typography

主界面以 Segoe UI 和系统无衬线字体起排，中文回退到苹方和微软雅黑。镜头标题旁的审核状态单独指定微软雅黑作为中文回退字体。时间码和点数用等宽数字，避免播放时数字跳动。缩略图角标和时间刻度用小号字（11px）。

普通模式的开场提问在桌面用 22px，单栏用 20px，高度不超过 680px 时用 18px。对话正文行高 1.75，输入区行高 1.65，专业模式的动作描述行高 1.8。单栏中的对话输入和动作描述增至 16px。

## Layout

**普通模式**　[桌面](docs/director.png)左侧是导演对话，输入区贴底，右侧是监看区、版本条和六镜缩略图。对话栏宽度按视口的 34% 分配，限制在 380–570px。双栏宽度不超过 945px 时对话栏收至 360px。[手机](docs/chat-mobile.png)先显示对话，点镜头缩略图进入预览，点「返回对话」回到原会话。

**专业模式**　两种模式共用单栏断点，专业模式按下表调整工具布局。

| 可用空间 | 工作台布局 |
| --- | --- |
| [宽屏桌面](docs/workstation.png) | 左侧导航宽 72px。分镜表宽 220–304px，右侧参数栏宽 288–394px。预览占满中间余宽，时间线横跨分镜与预览区。 |
| 宽度 ≤ 1240px | 导航缩至 62px，收紧面板内边距。宽度 ≤ 1060px 时收起左侧分镜表，保留时间线切镜。 |
| [宽度 ≤ 810px 或竖屏宽度 ≤ 1100px](docs/mobile.png) | 从上至下依次为监看区、播放控制、版本与采纳、横向分镜条、生成参数。导航固定到底部并留出安全区。完整时间线收起，点「剪辑」调整顺序。 |

短屏（高度 ≤ 810px）减小桌面标题栏与轨道占用。竖屏平板（宽度 600–1100px）放宽版本缩略图，参数区居中并限制在 860px 以内。

## Elevation & Depth

相邻区域靠底色明度和细边线分层。监看区最深，字幕和版本号垫半透明深底。弹窗用暗色遮罩和固定标题栏，普通面板与弹窗都没有投影。

## Shapes

缩略图轻微圆角，外侧选框略圆，弹窗的圆角最大。用直线标识播放头与对比分界。播放头顶端有尖角，分界线中段有白色把手，缩小后仍能辨认。

## Components

- **创作模式**　页顶并列「普通模式」和「专业模式」，选中项用冷白字和蓝灰底。宽度不超过 570px 时缩写为「普通」和「专业」。切换时保留当前镜头与对话草稿。
- **导演对话**　输入框、处理范围和发送按钮共用一块底板。焦点移入时外框变为琥珀色。待确认的清单紧跟在回复下方，列出镜头和费用，可展开逐镜提示词。
- **制作 Skill**　普通模式从输入区左侧进入，专业模式从导航进入。桌面左列多选并区分共享与逐镜，右列放角色正侧背及配件设定样例、选镜范围和要求。宽度不超过 760px 时按相同顺序单列，底部保留选择数量、费用与查看方案按钮。禁用项附原因。清单可展开依赖、版本、提示词和验收依据，只有确认后才出现进度。
- **设定与候选**　暖白底的角色设定板标出正、侧、背与配件。项目资产和本批候选在资产库分区，视频试拍不会为新设定显示「已采纳」。[组合示例](docs/skills.png)记录桌面默认状态。
- **按钮与字段**　导出、生成和确认用琥珀实心按钮。批注、采纳入剪和版本对比用描边按钮。辅助入口用透明底。键盘聚焦时显示 2px 琥珀外框。生成不可用时，按钮直接显示原因。
- **分镜与版本**　分镜行显示镜号、画面、状态和时长。版本条用 2px 琥珀框标出预览项。以第 03 镜「崖边停步」为例，初始预览 V2，剪辑仍用 V1，镜头待审核。点「采纳入剪」后，V2 出现青绿勾，时间线同步更新。再预览 V1 时，标题旁仍显示「V2 已采纳」。
- **版本对比**　两张画面叠在同一个 16∶9 取景框内。右侧固定显示当前预览，左侧优先显示剪辑版。两者相同时，左侧换成下一候选。拖动白线或聚焦后按方向键调整分界，对比期间隐藏字幕。
- **提交前核对**　深色弹窗顶部提示处理范围。每镜列出模型、接收方、提示词、引用画面和点数。总额、余额与确认操作放在清单末尾。
- **预演与导出**　预演按剪辑版本播放，画面轨与字幕轨对齐。导出时列出待审核镜号。离线样稿提供 SRT 字幕和 JSON 分镜清单下载。

## Do's and Don'ts

### Do

- **Do** 保持镜头号稳定，调整剪辑顺序时让字幕跟随画面。
- **Do** 在确认试拍前写清外发对象、素材范围和预计花费。

### Don't

- **Don't** 用当前预览框代替剪辑用版标记，或用青绿勾代替审核文字。
- **Don't** 为了填满监看区裁掉原画边缘。
