// 共享常量与唯一配置定义（Background、Workspace、Popup 共用）

export const STORAGE_KEY = 'panebox_state_v1';
export const WINDOW_BOUNDS_KEY = 'panebox_window_bounds_v1';
export const SCHEMA_VERSION = 3;
export const WORKSPACE_ENTRY = 'src/workspace/workspace.html';
export const DNR_RULESET_ID = 'unblock_frames';

export const MAX_ARCHIVED_PAGES = 200;
export const MAX_SNAPSHOTS = 40;

export const REFRESH_PRESETS = Object.freeze([0, 30, 60, 300, 900]); // 关 / 30s / 1m / 5m / 15m
export const ALIVE_LIMIT_PRESETS = Object.freeze([2, 4, 6, 8, 0]); // 0 表示不限制
export const IDLE_SLEEP_PRESETS = Object.freeze([0, 5, 10, 20, 30]); // 分钟，0 表示关闭
export const TEMP_ARCHIVE_PRESETS = Object.freeze([0, 12, 24, 72]); // 小时，0 表示关闭

// 顶栏右侧可自定义展示的快捷工具按钮定义（未勾选的自动收纳到右侧「更多」菜单）
export const TOOLBAR_ACTION_DEFS = Object.freeze([
  { id: 'home', label: '起始首页', icon: 'house', desc: '切换至极速启动首页，随时总览全部看板' },
  { id: 'copy-url', label: '复制链接', icon: 'copy', desc: '一键复制当前正在浏览的实时页面链接' },
  { id: 'palette', label: '命令面板', icon: 'search', desc: '全局检索页面、归档与外部标签 (Alt+K)' },
  { id: 'split-h', label: '向右分屏', icon: 'columns-2', desc: '左右并排分裂当前窗格' },
  { id: 'split-v', label: '向下分屏', icon: 'rows-2', desc: '上下并排分裂当前窗格' },
  { id: 'absorb', label: '吸入标签', icon: 'inbox', desc: '从其他浏览器窗口批量吸入页面' },
  { id: 'clean-temp', label: '清理临时页', icon: 'eraser', desc: '一键归档当前空间临时衍生页' },
  { id: 'sleep-bg', label: '休眠后台', icon: 'power', desc: '立即释放所有不可见后台页内存' },
  { id: 'archive', label: '专题档案', icon: 'archive', desc: '管理 0 内存专题快照与历史归档' },
  { id: 'auto-hide', label: '隐藏顶栏', icon: 'panel-top-close', desc: '切换顶栏自动隐藏沉浸模式 (Alt+H)' },
  { id: 'theme', label: '切换主题', icon: 'moon', desc: '在瑞士浅色与暗炭深色间一键切换' },
  { id: 'fullscreen', label: '扩展屏全屏', icon: 'monitor', desc: '在副屏进入纯净无边框全屏模式' },
  { id: 'settings', label: '工作台设置', icon: 'sliders-horizontal', desc: '打开设置、顶栏自定义与性能治理中心' }
]);

export const DEFAULT_TOOLBAR_ACTIONS = Object.freeze([
  'home',
  'palette',
  'split-h',
  'absorb',
  'fullscreen'
]);

export const WALLPAPER_PRESETS = Object.freeze([
  { id: 'alpine-mist', label: '阿尔卑斯雾影', tone: 'light' },
  { id: 'warm-architect', label: '暖砂美术馆', tone: 'light' },
  { id: 'nordic-slate', label: '北欧极光夜', tone: 'dark' },
  { id: 'midnight-teal', label: '深海青绿峰', tone: 'dark' },
  { id: 'custom', label: '自定义壁纸', tone: 'dark' }
]);

export const DEFAULT_SETTINGS = Object.freeze({
  theme: 'light',
  autoHideBar: false,
  searchEngine: 'bing', // 'bing' | 'google' | 'baidu'
  toolbarActions: DEFAULT_TOOLBAR_ACTIONS,
  startPageEnabled: true, // 启动容器时 0ms 秒开起始首页，按需加载重型看板
  startPageWallpaper: 'alpine-mist',
  startPageCustomBg: '',
  startPagePrewarm: false, // 首页停留时是否后台静默预热上次活跃看板
  maxAlivePages: 4, // 默认最多同时保活 4 个重型看板，其余自动释放内存
  idleSleepMinutes: 10, // 默认切走超过 10 分钟的未钉住后台页自动休眠
  interceptChildLinks: true, // 自动拦截从容器 BI 内点出的新数据源/ETL，留在容器内不跳回主屏
  autoSplitSpaNav: true, // BI 内部 SPA 跳转到不同看板/数据集时自动拆为衍生子页，防止覆盖原看板
  childOpenMode: 'switch', // 'switch' 直接切到新衍生页 | 'split' 自动右侧分屏对照
  autoArchiveTempHours: 24, // 临时衍生页超过 24 小时未访问自动归档清理
  autoLaunchOnStartup: false, // 启动 Chrome 时自动在记忆位置恢复 PaneBox
  autoCatchDomains: [] // 主屏打开匹配域名时自动传送到容器，例如 ['feishu.cn']
});

// 统一使用开源 Lucide 矢量图标名（零 Emoji）
export const WORKSPACE_ICONS = Object.freeze([
  'layout-dashboard',
  'file-text',
  'bar-chart-3',
  'database',
  'folder-kanban',
  'layers',
  'workflow',
  'globe'
]);

// 旧版 Emoji 到 Lucide 矢量图标的无损迁移表
export const LEGACY_EMOJI_TO_ICON = Object.freeze({
  '📊': 'layout-dashboard',
  '📝': 'file-text',
  '📈': 'bar-chart-3',
  '🗂️': 'folder-kanban',
  '⚡': 'workflow',
  '🔍': 'database',
  '🧩': 'layers',
  '🚀': 'globe'
});

export const MSG = Object.freeze({
  OPEN_WORKSPACE: 'OPEN_WORKSPACE',
  DETACH_TO_APP_WINDOW: 'DETACH_TO_APP_WINDOW',
  FOCUS_MAIN_BROWSER: 'FOCUS_MAIN_BROWSER',
  ABSORB_TABS: 'ABSORB_TABS',
  TOGGLE_UNBLOCK_RULES: 'TOGGLE_UNBLOCK_RULES',
  GET_UNBLOCK_STATUS: 'GET_UNBLOCK_STATUS',
  GET_WINDOW_INFO: 'GET_WINDOW_INFO',
  SAVE_WINDOW_BOUNDS: 'SAVE_WINDOW_BOUNDS'
});
