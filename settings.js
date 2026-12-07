/**
 * 扩展设置：批注能力在哪些页面上生效。
 *
 * 放在单独文件里，因为弹出面板、选项页和内容脚本都要读同一份规则。
 * 内容脚本通过 chrome.storage 读取，不依赖这个文件（它先于后续脚本注入）。
 */
(function (root) {
  const SETTINGS_KEY = "html-anno-settings";

  /** 三种生效范围 */
  const SCOPES = [
    {
      key: "all",
      label: "所有网页",
      desc: "本地 HTML、http、https 页面都能批注",
    },
    {
      key: "local",
      label: "仅本地文件",
      desc: "只对 file:// 打开的 HTML 生效",
    },
    {
      key: "web",
      label: "仅网络地址",
      desc: "只对 http / https 页面生效",
    },
  ];

  const DEFAULT_SETTINGS = { scope: "all" };

  /** 把任意输入收敛成合法的设置对象。 */
  function normalizeSettings(raw) {
    const value = raw && typeof raw === "object" ? raw : {};
    const scope = SCOPES.some((s) => s.key === value.scope) ? value.scope : "all";
    return { scope };
  }

  /** 判断某个 URL 在当前设置下是否允许批注。 */
  function allowsUrl(settings, url) {
    const scope = normalizeSettings(settings).scope;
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

  async function readSettings() {
    try {
      const stored = await chrome.storage.sync.get(SETTINGS_KEY);
      return normalizeSettings(stored && stored[SETTINGS_KEY]);
    } catch (err) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async function writeSettings(next) {
    const value = normalizeSettings(next);
    await chrome.storage.sync.set({ [SETTINGS_KEY]: value });
    return value;
  }

  root.HtmlAnnoSettings = {
    SETTINGS_KEY,
    SCOPES,
    DEFAULT_SETTINGS,
    normalizeSettings,
    allowsUrl,
    readSettings,
    writeSettings,
  };
})(typeof self !== "undefined" ? self : this);
