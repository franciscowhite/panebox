# PaneBox — 极简分屏网页容器（Engineering Edition）

> 把 **VS Code / Tmux 的无限分屏 + 容器工作台** 搬进浏览器：彻底去除冗余的地址栏、书签栏与几十个拥挤标签页，同时**完整保留系统底部任务栏**，将 BI 看板、飞书文档与高频工作页面一键收编、五区拖拽分裂、零刷新保活与智能内存治理。

---

## 核心亮点

- **无地址栏纯净窗口 + 保留底部任务栏**：默认通过 Chrome 原生 `popup` 最大化应用窗口运行——彻底隐藏地址栏、书签栏与扩展栏，完整保留 Windows / macOS 任务栏，随时切 Excel、飞书、微信；并内置一键 **「🌐 主浏览器」** 与主窗口双向秒切。
- **36px 一体化极简顶栏 + 单窗格零边距**：取消占宽的左侧边栏与重复窗格顶栏，单窗格时页面无缝 100% 贴边；支持 `Alt + H` 自动隐藏顶栏。
- **VS Code 级五区拖拽分屏**：将顶部任意页面标签拖至窗格左 / 右 / 上 / 下边缘，实时高亮分屏落点预览，松手即刻分裂；支持任意深度递归二叉树分屏与 60fps 丝滑拖拽调宽。
- **零刷新 GPU 投影保活 + LRU 自动内存治理**：
  - 所有存活 iframe 固定驻留投影层，使用 **rAF 读写分离批处理** 对齐几何位置——分裂、调宽、切容器 **100% 零刷新**，BI 筛选器状态与滚动位置永不丢失；
  - 内置 **LRU 内存上限保护**（默认最多同时保活 6 页，可调至 4/6/8/12/不限），超出时自动休眠最久未用的后台看板，支持对核心监控大盘 **📌 钉住不休眠** 与 **一键休眠所有后台页**；
  - 定时刷新结合 **Page Visibility API**：窗口切到后台自动暂停，切回前台自动补刷到期页。
- **`Alt + K` 极速命令面板**：毫秒级模糊检索全部容器页面、**直接搜索并回车一键吸入浏览器外部打开的标签页**，以及高频快捷指令。
- **标签丝滑操控**：支持拖拽排序、双击原地改名、鼠标中键快速休眠/唤醒、右键全功能菜单、跨窗口一键批量吸入。
- **零外部依赖 · 100% 本地隐私**：纯原生模块化 ES Modules，配置仅存本地 `chrome.storage.local`，支持 JSON 导出导入与自动 Schema 清洗。

---

## 工程目录结构

```text
panebox/
├── manifest.json                 # Chrome / Edge Manifest V3 清单
├── rules.json                    # 子窗格嵌入解锁规则（declarativeNetRequest）
├── package.json                  # check / test / pack 工程脚本
├── icons/                        # 插件多尺寸图标
├── src/
│   ├── shared/                   # 共享领域层（Background / Workspace / Popup 唯一事实源）
│   │   ├── constants.js          # 常量、协议与默认配置
│   │   ├── url-utils.js          # URL 安全规范化与防 XSS 转义
│   │   ├── layout-tree.js        # 不可变递归二叉树分屏引擎
│   │   └── state-schema.js       # 状态版本迁移、脏数据清洗与吸入纯函数
│   ├── background/
│   │   └── service-worker.js     # 独立纯净窗口、主浏览器双向切换、右键菜单与 DNR 控制
│   ├── workspace/
│   │   ├── workspace.html
│   │   ├── styles/workspace.css
│   │   ├── store.js              # 防抖持久化 + storage.onChanged 跨端强一致同步
│   │   ├── iframe-manager.js     # rAF 读写分离零刷新投影层 + LRU 内存回收 + 可见性感知刷新
│   │   ├── drop-zone.js          # VS Code 级五区拖拽分屏热区引擎
│   │   ├── command-palette.js    # Alt+K 极速命令面板
│   │   └── main.js               # 工作台 UI 协调器
│   └── popup/
│       ├── popup.html
│       └── popup.js
├── tests/                        # Node 原生单元测试套件（node --test）
└── scripts/                      # 语法资源校验与一键发布打包脚本
```

---

## 快速安装与开发验证

### 浏览器加载（Chrome / Edge 通用）
1. 打开 `chrome://extensions/`（Edge 打开 `edge://extensions/`）；
2. 开启 **开发者模式**；
3. 点击 **加载已解压的扩展程序**，选择 `panebox` 目录；
4. 点击浏览器右上角 **PaneBox** 图标 → 点击 **「打开纯净独立容器（无地址/书签栏）」**。

### 工程校验、单元测试与发布打包
```bash
npm run check   # 校验 manifest、rules、静态资源引用与全部 JS 语法
npm test        # 运行核心分屏树、Schema 迁移、URL 安全与五区热区单测
npm run pack    # 生成 dist/panebox-v1.0.0.zip 可直接上传商店或 GitHub Releases
```

---

## 快捷键一览

| 快捷键 | 功能 |
| :--- | :--- |
| `Alt + Shift + P` | 从任意网页瞬间切回 PaneBox 纯净独立窗口 |
| `Alt + Shift + S` | 将当前浏览的网页一键吸入 PaneBox 容器 |
| `Alt + K` | 打开极速命令面板（搜页面 / 搜并吸入外部标签 / 指令） |
| `Alt + H` | 开启 / 关闭顶栏自动隐藏（鼠标碰屏幕顶边滑出） |
| `Alt + N` | 快速粘贴并打开新网址 |

---

## License

MIT License
