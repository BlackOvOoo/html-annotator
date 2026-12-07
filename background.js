/**
 * 后台：转发保存/开关请求，并按生效范围管理内容脚本是否注入。
 *
 * 批注能力默认只在「设置允许」的页面上启用。浏览器原生声明式的
 * content_scripts 做不到动态开关，所以这里改成按 URL 手动注入；
 * 每次设置变化都会重新算一遍，并把已经打开的标签页同步过来。
 */
const SETTINGS_KEY = "html-anno-settings";
const CONTENT_SCRIPTS = ["i18n.js", "anchor.js", "element.js", "save-file.js", "content.js"];
const CONTENT_CSS = ["content.css"];

/** 这些页面浏览器禁止注入，跳过去，也不需要清理。 */
const BLOCKED_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "devtools://",
  "chrome-search://",
  "view-source:",
];

function normalizeScope(value) {
  return value === "local" || value === "web" ? value : "all";
}

function scopeAllows(scope, url) {
  if (scope === "all") return true;
  let protocol = "";
  try {
    protocol = new URL(url).protocol;
  } catch (err) {
    return false;
  }
  if (scope === "local") return protocol === "file:";
  if (scope === "web") return protocol === "http:" || protocol === "https:";
  return false;
}

function isInjectable(url) {
  if (!url) return false;
  if (BLOCKED_PREFIXES.some((prefix) => url.startsWith(prefix))) return false;
  return url.startsWith("file:") || url.startsWith("http:") || url.startsWith("https:");
}

async function readScope() {
  try {
    const stored = await chrome.storage.sync.get(SETTINGS_KEY);
    const value = stored && stored[SETTINGS_KEY];
    return normalizeScope(value && value.scope);
  } catch (err) {
    return "all";
  }
}

/**
 * 在指定标签页注入批注脚本。
 *
 * 用「查 → 卸 → 注」三步保证可重入：内容脚本的 loaded 守卫会让
 * 第二次注入直接退出，所以重复注入必须先把旧的拆干净。
 */
async function injectInto(tabId, fresh) {
  // 首次注入（页面刚打开）不需要拆，页面本来就是干净的。
  // 设置切换时必须拆，但那个「拆」要和后面的注入在同一时序里完成——
  // 否则异步消息可能晚于注入到达，把刚建好的界面又拆掉。
  if (!fresh) await unloadFrom(tabId);
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: CONTENT_CSS });
  } catch (err) {
    // 已经注入过会报错，忽略
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_SCRIPTS });
  } catch (err) {
    console.warn("[html-anno] 注入失败", err);
  }
}

/** 让内容脚本原地自我拆卸，而不是刷新页面。 */
async function unloadFrom(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "html-anno:unload" });
  } catch (err) {
    // 没有内容脚本，正是想要的状态
  }
}

/** 按当前设置重新决定某个标签页要不要启用。 */
async function syncTab(tab) {
  if (!tab || !tab.id || !isInjectable(tab.url)) return;
  const scope = await readScope();
  if (scopeAllows(scope, tab.url)) {
    // 标签页打开时 tab.url 可能还是 about:blank，下一轮才真正拿到地址，
    // 所以「已经允许」的页面也可能需要补一次注入。
    await prepareReinject(tab.id);
    await injectInto(tab.id, false);
  } else {
    await unloadFrom(tab.id);
  }
}

/**
 * 把「额外注入」装进内容脚本，让它在设置变化时不要自己拆自己。
 */
async function prepareReinject(tabId) {
  // 这一步在 injectInto 之前发出，确保内容脚本收到「请重新评估」的信令，
  // 从而不会因为旧设置把自己拆掉。
  await chrome.tabs
    .sendMessage(tabId, { type: "html-anno:reenable" })
    .catch(() => {});
}

async function syncAllTabs() {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  for (const tab of tabs) {
    await syncTab(tab);
  }
}

// 页面打开时按设置决定是否注入
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  syncTab(tab);
});

// 设置变了，把所有已打开页面同步一遍
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync" || !changes[SETTINGS_KEY]) return;
  syncAllTabs();
});

// 浏览器启动时把已经打开的页面处理一遍
chrome.runtime.onStartup.addListener(() => {
  syncAllTabs();
});

chrome.runtime.onInstalled.addListener(() => {
  syncAllTabs();
});

/* -------------------------------------------------------------- 消息通道 */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === "html-anno:save") {
    if (sender.tab && sender.tab.id) {
      chrome.tabs.sendMessage(sender.tab.id, { type: "html-anno:save" }).catch(() => {});
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "html-anno:toggle") {
    if (sender.tab && sender.tab.id) {
      chrome.tabs.sendMessage(sender.tab.id, { type: "html-anno:toggle" }).catch(() => {});
    }
    sendResponse({ ok: true });
    return true;
  }

  // 弹出面板里的「在当前页面启用」：先注入脚本，再让内容脚本自己判断
  if (msg.type === "html-anno:enable-here") {
    if (sender.tab && sender.tab.id) {
      injectInto(sender.tab.id).then(() => {
        chrome.tabs.sendMessage(sender.tab.id, { type: "html-anno:enable" }).catch(() => {});
      });
    }
    sendResponse({ ok: true });
    return true;
  }

  return undefined;
});

// 快捷键：打开/关闭侧栏
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== "toggle-panel" || !tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "html-anno:toggle" });
  } catch (err) {
    console.warn("[html-anno] 当前页面不支持批注", err);
  }
});
