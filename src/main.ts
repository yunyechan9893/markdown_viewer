import { EditorState, Line, Prec, RangeSetBuilder, Text, countColumn } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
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
  if (line.length === 0 || !MARKUP_ONLY.test(line.text) || inCode(state, line.from)) return false;
  view.dispatch({
    changes: { from: line.from, to: line.to },
    selection: { anchor: line.from },
    scrollIntoView: true,
    userEvent: "delete",
  });
  return true;
}

// 번호만 있는 빈 줄("   1. ")에서 "-" "*" "+"를 치면 "1.-"로 붙이지 않고, 같은 깊이의 글머리 항목으로 바꾼다.
// 편집기에는 번호가 "a."처럼 그려져 있어서 번호를 지우고 다시 치기가 번거롭다.
const EMPTY_ORDERED = /^([ \t]*)\d{1,9}[.)][ \t]+$/;

const bulletFromEmptyItem = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  if (!/^[-+*]$/.test(text) || from !== to || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(from);
  const m = EMPTY_ORDERED.exec(line.text);
  if (!m || from !== line.to || inCode(state, line.from)) return false;
  const insert = `${text} `;
  view.dispatch({
    changes: { from: line.from + m[1].length, to: line.to, insert },
    selection: { anchor: line.from + m[1].length + insert.length },
    userEvent: "input.type",
  });
  return true;
});

function inCode(state: EditorState, pos: number) {
  const node = syntaxTree(state).resolveInner(pos, 1);
  for (let n: typeof node | null = node; n; n = n.parent) {
    if (n.name === "FencedCode" || n.name === "CodeBlock") return true;
  }
  return false;
}

// 목록 항목 줄. indent는 기호 앞 칸 수, num은 번호(글머리 기호면 null), mark는 "." ")" "-" 같은 기호,
// prefix는 기호와 뒤 공백까지의 글자 수, content는 본문이 시작하는 칸이다.
type ListItem = { indent: number; num: number | null; mark: string; prefix: number; content: number };
const LIST_ITEM = /^([ \t]*)(?:(\d{1,9})([.)])|([-+*]))(?:([ \t]+)|$)/;

function listItem(text: string): ListItem | null {
  const m = LIST_ITEM.exec(text);
  if (!m) return null;
  const indent = countColumn(m[1], 4);
  const marker = m[2] ? m[2].length + 1 : 1;
  const space = m[5] ? countColumn(m[5], 4) : 1;
  return {
    indent,
    num: m[2] ? Number(m[2]) : null,
    mark: m[3] ?? m[4],
    prefix: m[0].length,
    content: indent + marker + (space <= 4 ? space : 1),
  };
}

// 위로 올라가며 목록 항목을 하나씩 돌려준다. 들여쓰지 않은 일반 글을 만나면 목록이 끝난 것으로 본다.
function* itemsAbove(doc: Text, lineNo: number) {
  for (let n = lineNo - 1; n >= 1; n--) {
    const text = doc.line(n).text;
    const item = listItem(text);
    if (item) yield item;
    else if (/^\S/.test(text)) return;
  }
}

function listLineAt(state: EditorState) {
  const range = state.selection.main;
  if (state.selection.ranges.length > 1) return null;
  const line = state.doc.lineAt(range.from);
  if (range.to > line.to) return null;
  const item = listItem(line.text);
  return item && !inCode(state, line.from) ? { line, item } : null;
}

function setItemPrefix(view: EditorView, line: Line, item: ListItem, indent: number, mark: string) {
  const prefix = " ".repeat(indent) + mark + " ";
  const move = (pos: number) => line.from + Math.max(prefix.length, pos - line.from + prefix.length - item.prefix);
  const { anchor, head } = view.state.selection.main;
  view.dispatch({
    changes: { from: line.from, to: line.from + item.prefix, insert: prefix },
    selection: { anchor: move(anchor), head: move(head) },
    userEvent: "input.indent",
  });
  return true;
}

// 목록 줄에서 Tab: 바로 위 같은 단계 항목의 본문 자리까지 들여써서 그 아래 단계로 넣는다.
// 그냥 두 칸만 들이면 "1. " 아래로는 들어가지 않아(세 칸이 필요하다) 미리보기에서 단계가 생기지 않는다.
function indentListItem(view: EditorView) {
  const at = listLineAt(view.state);
  if (!at) return false;
  const { line, item } = at;
  const doc = view.state.doc;
  let prev: ListItem | null = null;
  for (const it of itemsAbove(doc, line.number)) {
    if (it.indent < item.indent) break;
    if (it.indent === item.indent) {
      prev = it;
      break;
    }
  }
  if (!prev) return true; // 같은 단계의 첫 항목은 더 들어갈 곳이 없다.
  const indent = prev.content;
  // 새 단계에 이미 번호 항목이 있으면 그다음 번호를, 없으면 1부터 붙인다.
  let num = 1;
  for (const it of itemsAbove(doc, line.number)) {
    if (it.indent < indent) break;
    if (it.indent === indent) {
      if (it.num !== null) num = it.num + 1;
      break;
    }
  }
  return setItemPrefix(view, line, item, indent, item.num === null ? item.mark : `${num}${item.mark}`);
}

// 목록 줄에서 Shift+Tab: 한 단계 위 항목과 같은 자리로 꺼내고, 그 항목의 기호(번호면 다음 번호)를 따른다.
function outdentListItem(view: EditorView) {
  const at = listLineAt(view.state);
  if (!at) return false;
  const { line, item } = at;
  for (const parent of itemsAbove(view.state.doc, line.number)) {
    if (parent.indent >= item.indent) continue;
    const mark = parent.num === null ? parent.mark : `${parent.num + 1}${parent.mark}`;
    return setItemPrefix(view, line, item, parent.indent, mark);
  }
  return false;
}

// ---------- 목록 기호 모양 ----------
// 단계가 깊어질 때마다 번호·기호 모양을 바꾸고, 표 끝까지 가면 처음부터 되풀이한다.
// 번호 단계는 위쪽 번호 목록 수만, 글머리 단계는 위쪽 글머리 목록 수만 센다. 미리보기와 편집기가 같은 표를 쓴다.
// "circled"는 style.css의 @counter-style로 정의했다.
const ORDERED_STYLES = ["decimal", "lower-alpha", "lower-roman", "hangul", "circled"];
const BULLET_STYLES = ["disc", "circle", "square"];
const BULLET_GLYPHS = ["•", "◦", "▪"];

const ROMAN: [number, string][] = [
  [1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"],
  [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"],
];

// a, b, …, z, aa, ab … 처럼 글자를 이어 붙여 센다. (CSS의 alphabetic 방식과 같다.)
function alphabetic(n: number, symbols: string) {
  let s = "";
  for (; n > 0; n = Math.floor((n - 1) / symbols.length)) s = symbols[(n - 1) % symbols.length] + s;
  return s;
}

function orderedLabel(n: number, depth: number) {
  const style = ORDERED_STYLES[depth % ORDERED_STYLES.length];
  if (n < 1 || n > 3999) return `${n}.`;
  if (style === "lower-alpha") return `${alphabetic(n, "abcdefghijklmnopqrstuvwxyz")}.`;
  if (style === "hangul") return `${alphabetic(n, "가나다라마바사아자차카타파하")}.`;
  if (style === "circled") return n <= 20 ? String.fromCharCode(0x2460 + n - 1) : `${n}.`;
  if (style === "lower-roman") {
    let s = "";
    for (const [value, letters] of ROMAN) for (; n >= value; n -= value) s += letters;
    return `${s}.`;
  }
  return `${n}.`;
}

class ListMarkWidget extends WidgetType {
  constructor(readonly label: string) {
    super();
  }
  eq(other: ListMarkWidget) {
    return other.label === this.label;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-list-mark";
    span.textContent = this.label;
    return span;
  }
}

// 편집기에서도 미리보기와 같은 기호가 보이도록, 원문의 "1." "-"를 화면에서만 바꿔 그린다. 파일 내용은 그대로다.
function listMarkDecorations(view: EditorView) {
  const builder = new RangeSetBuilder<Decoration>();
  const { state } = view;
  let last = -1;
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (ref) => {
        if (ref.name !== "ListMark" || ref.from <= last) return;
        const item = ref.node.parent;
        const list = item?.parent;
        if (!item || !list) return;
        let depth = 0;
        for (let p = list.parent; p; p = p.parent) if (p.name === list.name) depth++;
        let label: string;
        if (list.name === "OrderedList") {
          if (depth % ORDERED_STYLES.length === 0) return; // 숫자 단계는 원문 그대로 둔다.
          const firstMark = list.getChild("ListItem")?.getChild("ListMark");
          const start = firstMark ? parseInt(state.sliceDoc(firstMark.from, firstMark.to), 10) : 1;
          let index = 0;
          for (let sib = item.prevSibling; sib; sib = sib.prevSibling) if (sib.name === "ListItem") index++;
          label = orderedLabel(start + index, depth);
        } else {
          if (/^[ \t]+\[[ xX]\]/.test(state.sliceDoc(ref.to, ref.to + 8))) return; // 할 일 항목은 그대로
          label = BULLET_GLYPHS[depth % BULLET_GLYPHS.length];
        }
        builder.add(ref.from, ref.to, Decoration.replace({ widget: new ListMarkWidget(label) }));
        last = ref.from;
      },
    });
  }
  return builder.finish();
}

const listMarks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = listMarkDecorations(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.decorations = listMarkDecorations(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

// 글이 창 맨 아래에 붙지 않도록, 커서 아래로 늘 이만큼의 여백을 둔다. 창이 작으면 높이의 1/3까지만.
const BOTTOM_GAP = 120;

const extensions = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightActiveLine(),
  drawSelection(),
  history(),
  Prec.highest(
    keymap.of([
      { key: "Enter", run: clearMarkupLine },
      { key: "Tab", run: indentListItem, shift: outdentListItem },
    ]),
  ),
  keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
  markdown({ base: markdownLanguage }),
  listMarks,
  bulletFromEmptyItem,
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
  for (const list of previewEl.querySelectorAll<HTMLElement>("ol, ul")) {
    let depth = 0;
    for (let p = list.parentElement; p && p !== previewEl; p = p.parentElement) if (p.tagName === list.tagName) depth++;
    const styles = list.tagName === "OL" ? ORDERED_STYLES : BULLET_STYLES;
    list.style.listStyleType = styles[depth % styles.length];
  }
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
