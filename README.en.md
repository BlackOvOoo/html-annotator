# HTML Annotator

**English** | [中文](README.md)

Annotate HTML documents, and the annotations are **written straight into the file itself**. Send the file to someone else and they open it and see everything — no extension, no localStorage, no server.

Think of it as Word-style review comments for plain HTML/Markdown.

```
Select some text → click "Annotate" → write → Save to file
       ↓
The saved file gains <mark> highlights + a sidebar of comments,
a dozen lines of inline script, zero external dependencies
       ↓
Send the file to a colleague. Double-click. Done.
```

> The interface follows your browser language (Chinese and English are built in).

## Why

Most web annotation tools store comments on a server or in browser local storage. The file itself stays clean, but switch machines or machines and nobody else can see the comments.

`docx` comments work because **the comments live inside the file**. HTML can do exactly the same thing — nobody had done it.

This extension does one thing: it welds annotations into the HTML file.

## Screenshots

Inside the editor: comment sidebar on the right, highlighted body text, colored cards.

![Annotation sidebar](docs/panel.png)

The saved file opened **without the extension** installed — highlights and sidebar are already baked in:

![Viewing without the extension](docs/standalone.png)

Four color codes: yellow (general), red (must fix), green (confirmed), blue (question).

![Colors](docs/colors.png)

> The screenshots were captured with a Chinese browser UI. The extension itself is fully localized — install it on an English Chrome and the interface follows your browser language.

## Install

1. Download `html-annotator-vX.Y.Z.zip` from [Releases](https://github.com/BlackOvOoo/html-annotator/releases) and unzip it
2. Open `chrome://extensions/` in Chrome
3. Turn on "Developer mode" (top right)
4. Click "Load unpacked" and pick the unzipped folder

> Not on the Chrome Web Store — grab it from Releases.

## Scope

Click the extension icon in the toolbar to choose where annotations apply:

| Option | Meaning |
|---|---|
| All pages (default) | Local HTML, http, and https pages |
| Local files only | Only HTML opened via `file://` |
| Web addresses only | Only http / https pages |

Changes take effect on already-open tabs immediately, no reload needed. Disabled pages have the sidebar, handle, highlights and temporary styles all removed — nothing to show the extension was ever there.

> This switch only controls **whether the extension appears on a page**. It does not affect annotations already written into the HTML — other people still see them.

## Usage

### Text annotations

1. Open an HTML file. A vertical "批注" handle sits on the right edge; the sidebar starts collapsed
2. **Select some body text** → a dark toolbar appears → click "批注"
3. Write your comment, `Ctrl+Enter` to save

### Element annotations

1. Click "拾取" (pick) in the sidebar header
2. Hover to highlight the target element → click it
3. Write your comment and save. A dashed box and a number badge appear on the element

### Colors

Pick a color while writing: yellow (general), red (must fix), green (confirmed), blue (question). The choice is remembered locally for next time.

### Status

Each annotation is either open or resolved. Resolving greys out the card and strikes through the body text.
The sidebar can filter: all / open / resolved.

### Replies

"回复" (reply) on a card appends to the discussion. Replies are ordered by time and indented under the original comment.

### Copy as Markdown

"复制为 Markdown" in the sidebar header exports all annotations as text you can paste into chat or email.

### Saving and attribution

- Fill in "署名" (name) at the top of the sidebar; subsequent annotations carry it (remembered locally)
- Click "保存到文件" (save to file) → downloads to your default download folder, replacing the original

> Reopening an annotated file restores the annotations automatically. Unsaved edits survive a page refresh.

## Interactions

| Action | Effect |
|---|---|
| Click a comment card | Scroll body to the anchor and deepen the highlight |
| Click "编辑" on a card | Edit the comment in place |
| Drag the sidebar header | Snap the sidebar to the left or right edge |
| Click the vertical handle | Expand the sidebar (the only persistent entry point when collapsed) |
| `Alt+Shift+A` | Toggle the sidebar |
| `Esc` | Collapse the sidebar / cancel editing |
| Click "删除" on a card | Delete that annotation |

## How saving works

Clicking "保存到文件" triggers a browser download into the **default download folder**, with the same filename as the original.

What happens to same-named files depends on Chrome's "Ask where to save each file before downloading" setting:
- On → a save dialog appears every time, so you can overwrite the original directly
- Off → it saves as `xxx (1).html`, and you replace the original yourself

## Where annotations live

**The HTML itself is modified.** Highlights are real `<mark class="__anno">` elements, the comment panel is an `<aside>` pinned to the right, and styles are inlined into `<head>`.

Recipients **don't need the extension** to see the highlights and the sidebar, and can click between them (a dozen lines of inline script, no external dependencies).

A JSON payload is kept alongside so the extension can restore the editable state on reopen:

```html
<script id="__html_annotations__" type="application/json">
{"version":2,"items":[{...}]}
</script>
```

## Anchoring

Annotations store neither XPath nor absolute character offsets. Instead:

| Field | Meaning |
|---|---|
| `startNode` | Index of the annotatable text node (document order) |
| `startOffset` | Character offset within that node |
| `quote` | The selected text |
| `prefix` / `suffix` | 32 characters of context on each side |

Restoration **first tries the exact node index** and verifies the quoted text. If the index no longer matches (the file was edited elsewhere), it **falls back to a full-text search by quote plus context scoring**, picking the best-matching position.

Annotations that cannot be located at all are marked in red as "text changed, anchor lost" — never silently mis-attached.

## File layout

| File | Responsibility |
|---|---|
| `manifest.json` | MV3 declaration |
| `anchor.js` | Text anchor creation and restoration (loaded first) |
| `element.js` | Element anchors: selector + text fingerprint |
| `save-file.js` | Serialization back to file, stripping extension artifacts |
| `content.js` | Selection, sidebar, highlights, navigation, saving |
| `content.css` | All styles, namespaced with a `html-anno-` prefix |
| `background.js` | Icon click → forward to the page |
| `i18n.js` | `chrome.i18n` wrapper: `t(key)` helper and the `data-i18n` DOM pass |
| `_locales/` | `zh_CN` and `en` message catalogs |
| `settings.js` | Scope setting shared by popup, options page, and content script |
| `popup.*` / `options.*` | Scope picker and full settings page |
| `make_icons.py` | Regenerate icons |

## Known limits

- Saving is "download + manual replace", not in-place writing (browser security model forbids extensions from writing local files directly)
- Main frame only; content inside iframes is not annotatable
- Element annotation excludes "huge containers" (over 85% of the viewport area) so you can't accidentally annotate the whole page
- After major structural edits, element annotations may lose their anchor and are flagged in red

## Compared to similar tools

| Tool | Where comments live | Recipient needs the extension? | Element-level |
|---|---|---|---|
| **This extension** | In the HTML file (`<mark>` + JSON) | **No** | Yes |
| Hypothesis | A cloud server | Yes (or the bookmarklet) | No |
| PagePin | A separate `.annotated.html` | No | Yes |
| Built-in browser "web markup" | Browser local storage | Can't see them | No |

The core difference is **single file, zero dependencies, works offline**: the saved HTML references no external resources, so it renders annotations with no network, inside an intranet, or when delivered offline.

## Roadmap

- [ ] Firefox support
- [ ] Export annotations to Word review format (`w:commentRangeStart`)
- [ ] Side-by-side comparison of two rounds of annotations
- [ ] Annotations inside iframes

## Development

Vanilla JS, no build step. Edit files and hit refresh in `chrome://extensions/`.

```
anchor.js    ← text anchors
element.js   ← element anchors
save-file.js ← serialization
content.js   ← main logic
```

`sample.html` is a demo document — use it to try the annotation features.

## License

[MIT](LICENSE)
