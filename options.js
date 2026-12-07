/** 完整设置页：同样只有「生效范围」一项，讲得更详细些。 */
(async function () {
  const api = self.HtmlAnnoSettings;
  const groupEl = document.getElementById("group");
  const savedEl = document.getElementById("saved");

  let settings = await api.readSettings();
  let flashTimer = 0;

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
      input.addEventListener("change", () => {
        apply(scope.key);
      });

      const text = document.createElement("div");
      const name = document.createElement("div");
      name.className = "opt-name";
      const copy = api.scopeText(scope);
      name.textContent = copy.label;
      const desc = document.createElement("div");
      desc.className = "opt-desc";
      desc.textContent = copy.desc;
      text.appendChild(name);
      text.appendChild(desc);

      label.appendChild(input);
      label.appendChild(text);
      groupEl.appendChild(label);
    }
  }

  async function apply(scope) {
    settings = await api.writeSettings({ scope });
    savedEl.classList.add("show");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => savedEl.classList.remove("show"), 1400);
    const tabs = await chrome.tabs.query({}).catch(() => []);
    for (const tab of tabs) {
      if (!tab.id) continue;
      chrome.tabs.sendMessage(tab.id, { type: "html-anno:settings-changed" }).catch(() => {});
    }
  }

  render();
})();
