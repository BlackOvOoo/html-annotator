/**
 * 弹出面板：切换批注的生效范围。
 *
 * 改完立刻写回 chrome.storage，并同步到已经打开的标签页——
 * 否则用户改完设置还得手动刷新才能生效，体验很差。
 */
(async function () {
  const api = self.HtmlAnnoSettings;
  const groupEl = document.getElementById("group");
  const savedEl = document.getElementById("saved");
  const currentEl = document.getElementById("current");

  let settings = await api.readSettings();

  /** 渲染三个选项。 */
  function render() {
    groupEl.innerHTML = "";
    for (const scope of api.SCOPES) {
      const label = document.createElement("label");
      label.className = "opt";

      const input = document.createElement("input");
      input.type = "radio";
      input.name = "scope";
      input.value = scope.key;
      input.checked = settings.scope === scope.key;
      input.addEventListener("change", () => apply(scope.key));

      const text = document.createElement("div");
      const name = document.createElement("div");
      name.className = "opt-name";
      name.textContent = scope.label;
      const desc = document.createElement("div");
      desc.className = "opt-desc";
      desc.textContent = scope.desc;
      text.appendChild(name);
      text.appendChild(desc);

      label.appendChild(input);
      label.appendChild(text);
      groupEl.appendChild(label);
    }
  }

  let flashTimer = 0;
  function flashSaved() {
    savedEl.classList.add("show");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => savedEl.classList.remove("show"), 1200);
  }

  async function apply(scope) {
    settings = await api.writeSettings({ scope });
    flashSaved();
    await notifyTabs();
    renderCurrent();
  }

  /** 让已打开的页面按新设置重新判断，不用手动刷新。 */
  async function notifyTabs() {
    const tabs = await chrome.tabs.query({}).catch(() => []);
    for (const tab of tabs) {
      if (!tab.id) continue;
      // 主动发消息；没注入内容脚本的页面会报错，属正常情况，忽略即可
      chrome.tabs.sendMessage(tab.id, { type: "html-anno:settings-changed" }).catch(() => {});
    }
  }

  async function renderCurrent() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    const url = tabs && tabs[0] ? tabs[0].url || "" : "";
    if (!url) {
      currentEl.textContent = "—";
      return;
    }
    const allowed = api.allowsUrl(settings, url);
    currentEl.textContent = `${shortUrl(url)}（${allowed ? "可批注" : "已关闭"}）`;
  }

  function shortUrl(url) {
    try {
      const u = new URL(url);
      if (u.protocol === "file:") return "本地文件";
      return u.host || url;
    } catch (err) {
      return url;
    }
  }

  document.getElementById("options").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });

  render();
  renderCurrent();
})();
