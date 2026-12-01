import { EditorState, Prec } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ask, message, open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";

type Mode = "edit" | "split" | "preview";
const MODES: Mode[] = ["edit", "split", "preview"];
const FILTERS = [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const mainEl = $("main");
const previewEl = $("preview");
const fileNameEl = $("file-name");
const fileStatusEl = $("file-status");
const appWindow = getCurrentWindow();

let filePath: string | null = null;
let savedText = "";
let emptyDismissed = false;

// ---------- 편집기 ----------

const highlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: "600", color: "var(--colorTextHeading)" },
  { tag: tags.strong, fontWeight: "600" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator, tags.url], color: "var(--colorTextSecondary)" },
  { tag: tags.link, color: "var(--colorLink)" },
  { tag: tags.quote, color: "var(--colorTextSecondary)" },
]);

// 들여쓰기나 목록 기호("1. ", "- ", "> ")만 남은 줄에서 Enter를 누르면 새 줄을 만들지 않고 그 줄을 비운다.
// 마크다운 기본 동작은 이 경우 빈 줄을 하나 더 넣거나 바깥 목록 기호를 다시 붙여서, 목록을 끝내고 싶을 때 불편하다.
const MARKUP_ONLY = /^[ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]*)?)?$/;

function clearMarkupLine(view: EditorView) {
  const { state } = view;
  const range = state.selection.main;
  if (state.selection.ranges.length > 1 || !range.empty) return false;
  const line = state.doc.lineAt(range.head);
  if (line.length === 0 || !MARKUP_ONLY.test(line.text)) return false;
  const node = syntaxTree(state).resolveInner(line.from, 1);
  for (let n: typeof node | null = node; n; n = n.parent) {
    if (n.name === "FencedCode" || n.name === "CodeBlock") return false;
  }
  view.dispatch({
    changes: { from: line.from, to: line.to },
    selection: { anchor: line.from },
    scrollIntoView: true,
    userEvent: "delete",
  });
  return true;
}

// 글이 창 맨 아래에 붙지 않도록, 커서 아래로 늘 이만큼의 여백을 둔다. 창이 작으면 높이의 1/3까지만.
const BOTTOM_GAP = 120;

const extensions = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightActiveLine(),
  drawSelection(),
  history(),
  Prec.highest(keymap.of([{ key: "Enter", run: clearMarkupLine }])),
  keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
  markdown({ base: markdownLanguage }),
  syntaxHighlighting(highlight),
  EditorView.lineWrapping,
  EditorView.scrollMargins.of((v) => ({ bottom: Math.min(BOTTOM_GAP, v.scrollDOM.clientHeight / 3) })),
  EditorView.contentAttributes.of({ spellcheck: "false", "aria-label": "마크다운 원문" }),
  EditorView.updateListener.of((u) => {
    if (u.docChanged) {
      scheduleRender();
      refreshFileInfo();
    }
  }),
];

const view = new EditorView({
  parent: $("editor"),
  state: EditorState.create({ doc: "", extensions }),
});

const currentText = () => view.state.doc.toString();
const isDirty = () => currentText() !== savedText;

// ---------- 미리보기 ----------

const md = new MarkdownIt({ html: true, linkify: true });

// 블록마다 원문 몇 번째 줄에서 왔는지 적어 둔다. 분할 화면에서 두 쪽의 스크롤을 맞출 때 쓴다.
md.core.ruler.push("source_line", (state) => {
  for (const t of state.tokens) {
    if (t.map && (t.nesting === 1 || t.type === "fence" || t.type === "code_block" || t.type === "hr")) {
      t.attrSet("data-line", String(t.map[0]));
    }
  }
});

// DOMPurify 기본 허용 주소에 "C:/…" 같은 윈도우 드라이브 경로를 더한다. (기본값은 이 경로의 src를 지워 버린다.)
const ALLOWED_URI =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix):|[a-z]:[\\/]|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

function render() {
  let html = md.render(currentText());
  // 할 일 목록: "- [ ] 일" / "- [x] 일"을 체크 상자로 바꾼다.
  html = html.replace(
    /<li( data-line="\d+")?>(\s*<p[^>]*>)?\[([ xX])\][ \t]/g,
    (_m, line: string | undefined, p: string | undefined, mark: string) =>
      `<li class="task"${line ?? ""}>${p ?? ""}<input type="checkbox" disabled${mark === " " ? "" : " checked"}> `,
  );
  previewEl.innerHTML = DOMPurify.sanitize(html, { ALLOWED_URI_REGEXP: ALLOWED_URI });
  for (const img of previewEl.querySelectorAll("img")) {
    img.addEventListener("load", () => syncFrom(scrollDriver));
    resolveImage(img);
  }
  syncFrom(scrollDriver);
}

// 내 컴퓨터에 있는 그림은 문서 위치를 기준으로 경로를 찾아 보여 준다.
function resolveImage(img: HTMLImageElement) {
  const src = img.getAttribute("src") ?? "";
  if (!src || /^(https?:|data:|blob:|asset:)/i.test(src)) return;
  let path: string;
  try {
    path = decodeURI(src).replace(/^file:\/\/\/?/i, "");
  } catch {
    return;
  }
  if (!/^([A-Za-z]:[\\/]|[\\/])/.test(path)) {
    if (!filePath) return;
    path = `${filePath.replace(/[\\/][^\\/]*$/, "")}/${path}`;
  }
  img.removeAttribute("src");
  const cached = imageUrls.get(path);
  if (cached) {
    img.src = cached;
    return;
  }
  invoke<ArrayBuffer>("read_image", { path })
    .then((bytes) => {
      const ext = (path.split(".").pop() ?? "").toLowerCase();
      const type = IMAGE_TYPES[ext] ?? "application/octet-stream";
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      imageUrls.set(path, url);
      img.src = url;
    })
    .catch(() => {});
}

const imageUrls = new Map<string, string>();
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  avif: "image/avif",
};

let renderTimer: number | undefined;
function scheduleRender() {
  window.clearTimeout(renderTimer);
  renderTimer = window.setTimeout(render, 150);
}

// 미리보기 안의 링크가 앱 화면을 바꾸지 않게, 웹 주소는 기본 브라우저로 연다.
previewEl.addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest("a");
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute("href") ?? "";
  if (/^(https?:|mailto:)/i.test(href)) openUrl(href);
});

// ---------- 분할 화면 스크롤 맞추기 ----------

const editorScroller = view.scrollDOM;
const previewScroller = previewEl.parentElement as HTMLElement;
type Side = "editor" | "preview";
// 사람이 지금 다루고 있는 쪽. 이쪽이 움직이면 다른 쪽을 따라오게 하고, 따라오는 쪽의 스크롤은 무시한다.
let scrollDriver: Side = "editor";

// 원문 줄과 미리보기 블록의 위치를 짝지어 [편집기 스크롤, 미리보기 스크롤] 목록을 만든다.
function scrollPairs(): [number, number][] {
  const editorMax = editorScroller.scrollHeight - editorScroller.clientHeight;
  const previewMax = previewScroller.scrollHeight - previewScroller.clientHeight;
  const editorOffset = view.documentTop - editorScroller.getBoundingClientRect().top + editorScroller.scrollTop;
  const previewOffset = previewScroller.scrollTop - previewScroller.getBoundingClientRect().top;
  const doc = view.state.doc;
  const pairs: [number, number][] = [[0, 0]];
  for (const el of previewEl.querySelectorAll<HTMLElement>("[data-line]")) {
    const line = Number(el.dataset.line) + 1;
    if (line > doc.lines) continue;
    const e = view.lineBlockAt(doc.line(line).from).top + editorOffset;
    const p = el.getBoundingClientRect().top + previewOffset;
    const [lastE, lastP] = pairs[pairs.length - 1];
    if (e <= lastE || p <= lastP || e >= editorMax || p >= previewMax) continue;
    pairs.push([e, p]);
  }
  pairs.push([Math.max(editorMax, 0), Math.max(previewMax, 0)]);
  return pairs;
}

function syncFrom(source: Side) {
  if (mainEl.dataset.mode !== "split") return;
  const from = source === "editor" ? 0 : 1;
  const [src, dst] = source === "editor" ? [editorScroller, previewScroller] : [previewScroller, editorScroller];
  const pairs = scrollPairs();
  const y = src.scrollTop;
  let i = 1;
  while (i < pairs.length - 1 && pairs[i][from] < y) i++;
  const a = pairs[i - 1];
  const b = pairs[i];
  const span = b[from] - a[from];
  const t = span > 0 ? Math.min(Math.max((y - a[from]) / span, 0), 1) : 0;
  dst.scrollTop = a[1 - from] + (b[1 - from] - a[1 - from]) * t;
}

let syncFrame = 0;
for (const [side, el] of [["editor", $("editor")], ["preview", previewScroller]] as const) {
  const take = () => (scrollDriver = side);
  for (const type of ["pointerenter", "pointerdown", "wheel", "keydown", "focusin", "touchstart"]) {
    el.addEventListener(type, take, { passive: true, capture: true });
  }
}
for (const [side, el] of [["editor", editorScroller], ["preview", previewScroller]] as const) {
  el.addEventListener("scroll", () => {
    if (scrollDriver !== side) return;
    cancelAnimationFrame(syncFrame);
    syncFrame = requestAnimationFrame(() => syncFrom(side));
  });
}

// ---------- 보기 방식 ----------

const segButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".seg button"));

function setMode(mode: Mode) {
  mainEl.dataset.mode = mode;
  for (const b of segButtons) b.setAttribute("aria-checked", String(b.dataset.mode === mode));
  try {
    localStorage.setItem("mode", mode);
  } catch {}
  if (mode !== "preview") view.focus();
  requestAnimationFrame(() => syncFrom(scrollDriver));
}

for (const b of segButtons) b.addEventListener("click", () => setMode(b.dataset.mode as Mode));

function cycleMode() {
  const i = MODES.indexOf(mainEl.dataset.mode as Mode);
  setMode(MODES[(i + 1) % MODES.length]);
}

// ---------- 파일 이름 · 상태 ----------

function baseName(path: string) {
  return path.split(/[\\/]/).pop() ?? path;
}

function refreshFileInfo() {
  const name = filePath ? baseName(filePath) : "제목 없음.md";
  const dirty = isDirty();
  fileNameEl.textContent = name;
  fileStatusEl.textContent = dirty ? "저장하지 않은 내용이 있습니다" : filePath ? "저장됨" : "";
  appWindow.setTitle(`${dirty ? "● " : ""}${name} — 마크다운`);
  mainEl.classList.toggle("is-empty", !emptyDismissed && !filePath && view.state.doc.length === 0);
}

function dismissEmpty() {
  emptyDismissed = true;
  refreshFileInfo();
  view.focus();
}

$("empty").addEventListener("click", dismissEmpty);

// ---------- 열기 · 저장 ----------

async function confirmDiscard(question: string, okLabel: string) {
  if (!isDirty()) return true;
  return ask(question, { title: "마크다운", kind: "warning", okLabel, cancelLabel: "취소" });
}

async function loadFile(path: string) {
  try {
    const text = await invoke<string>("read_file", { path });
    filePath = path;
    savedText = text;
    view.setState(EditorState.create({ doc: text, extensions }));
    render();
    refreshFileInfo();
    view.focus();
  } catch (err) {
    await message(`파일을 열지 못했습니다: ${err}`, { title: "마크다운", kind: "error" });
  }
}

async function openDialog() {
  if (!(await confirmDiscard("저장하지 않은 내용이 있습니다. 버리고 다른 파일을 열까요?", "버리고 열기"))) return;
  const picked = await open({ multiple: false, directory: false, filters: FILTERS });
  if (typeof picked === "string") await loadFile(picked);
}

async function saveFile() {
  let path = filePath;
  if (!path) {
    path = await save({ defaultPath: "제목 없음.md", filters: FILTERS });
    if (!path) return;
  }
  const text = currentText();
  try {
    await invoke("write_file", { path, contents: text });
    filePath = path;
    savedText = text;
    refreshFileInfo();
  } catch (err) {
    await message(`저장하지 못했습니다: ${err}`, { title: "마크다운", kind: "error" });
  }
}

$("open").addEventListener("click", openDialog);
$("save").addEventListener("click", saveFile);

// 편집기의 기본 단축키보다 먼저 받는다 (Ctrl+/는 CodeMirror의 주석 전환과 겹친다).
window.addEventListener(
  "keydown",
  (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    const action = key === "o" ? openDialog : key === "s" ? saveFile : key === "/" ? cycleMode : null;
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    action();
  },
  true,
);

// ---------- 끌어다 놓기 ----------

const DOC_RE = /\.(md|markdown|txt)$/i;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

// 문서 파일 기준의 상대 경로를 만든다. 문서가 아직 저장되지 않았거나 드라이브가 다르면 절대 경로를 쓴다.
function imageLink(imagePath: string) {
  const img = imagePath.replace(/\\/g, "/");
  if (!filePath) return img;
  const doc = filePath.replace(/\\/g, "/").split("/");
  doc.pop();
  const parts = img.split("/");
  let i = 0;
  while (i < doc.length && i < parts.length - 1 && doc[i].toLowerCase() === parts[i].toLowerCase()) i++;
  if (i === 0) return img;
  return [...doc.slice(i).map(() => ".."), ...parts.slice(i)].join("/");
}

function insertImages(paths: string[]) {
  const text = paths
    .map((p) => `![${baseName(p).replace(/\.[^.]+$/, "")}](${encodeURI(imageLink(p))})`)
    .join("\n");
  const at = view.state.selection.main.head;
  view.dispatch({
    changes: { from: at, insert: text },
    selection: { anchor: at + text.length },
    scrollIntoView: true,
  });
  view.focus();
}

getCurrentWebview().onDragDropEvent(async (event) => {
  const p = event.payload;
  if (p.type === "enter" || p.type === "over") {
    mainEl.classList.add("is-dragging");
    return;
  }
  mainEl.classList.remove("is-dragging");
  if (p.type !== "drop") return;
  const doc = p.paths.find((f) => DOC_RE.test(f));
  if (doc) {
    if (await confirmDiscard("저장하지 않은 내용이 있습니다. 버리고 이 파일을 열까요?", "버리고 열기")) {
      await loadFile(doc);
    }
    return;
  }
  const images = p.paths.filter((f) => IMAGE_RE.test(f));
  if (images.length > 0) insertImages(images);
});

// ---------- 닫기 ----------

appWindow.onCloseRequested(async (event) => {
  if (!(await confirmDiscard("저장하지 않은 내용이 있습니다. 저장하지 않고 닫을까요?", "저장하지 않고 닫기"))) {
    event.preventDefault();
  }
});

// ---------- 시작 ----------

let initialMode: Mode = "split";
try {
  const stored = localStorage.getItem("mode") as Mode | null;
  if (stored && MODES.includes(stored)) initialMode = stored;
} catch {}
setMode(initialMode);
render();
refreshFileInfo();

// 탐색기에서 .md를 더블클릭해 실행했으면 그 파일을 연다.
invoke<string | null>("initial_file").then((path) => {
  if (path) loadFile(path);
});
