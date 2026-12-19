import {
  App,
  ItemView,
  Menu,
  Modal,
  Notice,
  TFile,
  WorkspaceLeaf,
  normalizePath,
} from "obsidian";
import type ObEpubPlugin from "../main";
import { ConfirmModal } from "../ConfirmModal";
import { EpubMetaCache } from "../EpubMetaCache";
import { ProgressStore } from "../ProgressStore";
import {
  DOUBAN_SEARCH,
  MEDIA_COVERS,
  MEDIA_FOLDER,
  MEDIA_NOTES,
  MEDIA_SITE,
  MEDIA_TRASH,
  READING_EPUBS,
  READING_FOLDER,
  READING_NOTES,
  READING_TRASH,
  YOUKU_SEARCH,
  debounce,
  firstStr,
  isDirectChild,
  isUnderFolder,
  noteFrontmatter,
  num,
  readNote,
  readNoteBody,
  resolveCoverUrl,
  setFrontmatter,
  starText,
  str,
  tagList,
  todayStr,
  writeBody,
} from "./studyUtils";

export const READING_LIBRARY_VIEW_TYPE = "shufang-reading-library";
export const MEDIA_LIBRARY_VIEW_TYPE = "shufang-media-library";

const READING_STATUSES = ["想读", "在读", "已读"];
const MEDIA_STATUSES = ["待看", "在看", "已看"];

const MEDIA_SORTS: Array<[string, string]> = [
  ["default", "默认 · 看完日期 新→旧"],
  ["finishAsc", "看完日期 旧→新"],
  ["yearDesc", "年份 新→旧"],
  ["yearAsc", "年份 旧→新"],
  ["ratingDesc", "我的评分 高→低"],
  ["doubanDesc", "豆瓣评分 高→低"],
  ["nameAsc", "片名 A→Z"],
  ["addedDesc", "添加日期 新→旧"],
  ["custom", "自定义（拖动排序）"],
];

const READING_SORTS: Array<[string, string]> = [
  ["default", "默认 · 在读优先"],
  ["lastReadDesc", "最近阅读"],
  ["nameAsc", "书名 A→Z"],
  ["ratingDesc", "评分 高→低"],
  ["percentDesc", "阅读进度 高→低"],
  ["finishDesc", "看完日期 新→旧"],
  ["finishAsc", "看完日期 旧→新"],
  ["custom", "自定义（拖动排序）"],
];

const RATING_FILTERS: Array<[string, string]> = [
  ["all", "评分不限"],
  ["5", "我的评分 5 星"],
  ["4", "我的评分 ≥4 星"],
  ["3", "我的评分 ≥3 星"],
];

const DECADES: Array<[string, string]> = [
  ["all", "年代不限"],
  ["2020", "2020 年后"],
  ["2010", "2010–2019"],
  ["2000", "2000–2009"],
  ["older", "2000 年前"],
];

function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "未命名";
}

class StudyPromptModal extends Modal {
  private titleText: string;
  private placeholder: string;
  private onSubmit: (value: string) => void;

  constructor(app: App, titleText: string, placeholder: string, onSubmit: (value: string) => void) {
    super(app);
    this.titleText = titleText;
    this.placeholder = placeholder;
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: this.titleText });
    const input = contentEl.createEl("input", {
      type: "text",
      cls: "study-prompt-input",
      attr: { placeholder: this.placeholder },
    });
    const row = contentEl.createDiv({ cls: "study-prompt-row" });
    const ok = row.createEl("button", { text: "确定", cls: "mod-cta" });
    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      this.close();
      this.onSubmit(value);
    };
    ok.addEventListener("click", submit);
    input.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });
    window.setTimeout(() => input.focus(), 30);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

function fieldRow(parent: HTMLElement, label: string): HTMLElement {
  const row = parent.createDiv({ cls: "study-field" });
  row.createDiv({ cls: "study-field-label", text: label });
  return row.createDiv({ cls: "study-field-control" });
}

function coverPlaceholder(parent: HTMLElement, title: string, kind: "book" | "media"): HTMLElement {
  const ph = parent.createDiv({ cls: `study-cover-placeholder study-cover-placeholder-${kind}` });
  ph.setText(title.slice(0, 12));
  return ph;
}

interface ViewState {
  query: string;
  status: string;
  category: string;
  type: string;
  sort: string;
  rating: string;
  decade: string;
}

abstract class StudyBaseView extends ItemView {
  protected plugin: ObEpubPlugin;
  protected root!: HTMLElement;
  protected gridEl!: HTMLElement;
  protected detailEl!: HTMLElement;
  protected countEl!: HTMLElement;
  protected toolbarEl!: HTMLElement;
  protected searchSlot: HTMLElement | null = null;
  protected searchInputEl: HTMLInputElement | null = null;
  protected searchTimer: number | null = null;
  protected state: ViewState = {
    query: "",
    status: "全部",
    category: "全部",
    type: "全部",
    sort: "default",
    rating: "all",
    decade: "all",
  };
  protected selectedKey: string | null = null;
  protected renderToken = 0;
  private scheduleRefresh: () => void;

  constructor(leaf: WorkspaceLeaf, plugin: ObEpubPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.scheduleRefresh = debounce(() => {
      if (this.root) void this.render();
    }, 350);
  }

  protected abstract matches(file: TFile): boolean;
  abstract render(): Promise<void>;

  async onOpen(): Promise<void> {
    this.buildShell();
    this.registerEvent(
      this.app.vault.on("create", (f) => {
        if (f instanceof TFile && this.matches(f)) this.scheduleRefresh();
      })
    );
    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        if (f instanceof TFile && this.matches(f)) this.scheduleRefresh();
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (f) => {
        if (f instanceof TFile && this.matches(f)) this.scheduleRefresh();
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        if (f instanceof TFile && (this.matches(f) || this.matchesPath(oldPath))) this.scheduleRefresh();
      })
    );
    await this.render();
  }

  protected matchesPath(path: string): boolean {
    return false;
  }

  async onClose(): Promise<void> {
    this.renderToken += 1;
    try {
      this.contentEl.empty();
    } catch (err) {
      console.error("shufang: close view failed", err);
    }
  }

  refresh(): void {
    if (this.root) void this.render();
  }

  protected buildShell(): void {
    const container = this.contentEl;
    container.empty();
    container.addClass("study-view");
    this.root = container.createDiv({ cls: "study-root" });

    const header = this.root.createDiv({ cls: "study-header" });
    const titleRow = header.createDiv({ cls: "study-title-row" });
    titleRow.createEl("h2", { cls: "study-title", text: this.getDisplayText() });
    this.countEl = titleRow.createDiv({ cls: "study-count" });
    titleRow.createDiv({ cls: "study-spacer" });
    const refreshBtn = titleRow.createEl("button", { cls: "study-btn study-btn-icon", text: "⟳" });
    refreshBtn.title = "刷新（重新读取库里的文件）";
    refreshBtn.addEventListener("click", () => void this.refreshAll());
    const newBtn = titleRow.createEl("button", { cls: "study-btn study-btn-primary", text: "＋ 新建" });
    newBtn.addEventListener("click", () => this.onNewClick());

    this.toolbarEl = header.createDiv({ cls: "study-toolbar" });
    // 搜索框放在工具栏外面单独一层，render() 清空 toolbarEl 时不会把它一起拆掉（否则打一个字就丢焦点）
    this.searchSlot = header.createDiv({ cls: "study-search-slot" });

    const body = this.root.createDiv({ cls: "study-body" });
    this.gridEl = body.createDiv({ cls: "study-grid" });
    this.detailEl = body.createDiv({ cls: "study-detail" });
  }

  protected abstract onNewClick(): void;

  /** 刷新按钮：重扫进度/元数据后重绘，不用重启插件 */
  protected async refreshAll(): Promise<void> {
    try {
      const store = (this.plugin as unknown as { progressStore?: { load?: () => Promise<void> } }).progressStore;
      if (store?.load) await store.load();
    } catch (err) {
      console.warn("shufang: refresh progress failed", err);
    }
    await this.render();
    new Notice("已刷新");
  }

  protected openDetail(): void {
    this.root.addClass("is-detail-open");
  }

  protected closeDetail(): void {
    this.root.removeClass("is-detail-open");
    this.selectedKey = null;
    this.detailEl.empty();
  }

  /** 右键卡片 → 菜单（打开笔记 / 删除）→ 点删除再确认 → 移到 回收站 子文件夹 */
  protected attachTrashMenu(card: HTMLElement, file: TFile, label: string): void {
    card.addEventListener("contextmenu", (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle("打开笔记")
          .setIcon("file-text")
          .onClick(() => {
            void this.app.workspace.getLeaf(false).openFile(file);
          })
      );
      menu.addItem((item) =>
        item
          .setTitle("复制标题")
          .setIcon("copy")
          .onClick(() => {
            void navigator.clipboard?.writeText(label);
          })
      );
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle("删除…")
          .setIcon("trash")
          .onClick(() => {
            new ConfirmModal(
              this.app,
              "确认删除",
              `把「${label}」移到回收站？之后想恢复，从「回收站」文件夹里移回来就行。`,
              () => void this.moveToTrash(file),
              { confirmLabel: "删除" }
            ).open();
          })
      );
      menu.showAtMouseEvent(e);
    });
  }

  private async moveToTrash(file: TFile): Promise<void> {
    const isBook = isUnderFolder(file.path, READING_FOLDER);
    const trashPath = normalizePath(isBook ? READING_TRASH : MEDIA_TRASH);
    try {
      if (!(await this.app.vault.adapter.exists(trashPath))) {
        await this.app.vault.createFolder(trashPath);
      }
      const { fm } = await readNote(this.app, file);
      const coverRel = firstStr(fm.封面);
      if (coverRel) {
        const cover = this.app.vault.getAbstractFileByPath(normalizePath(coverRel));
        if (cover instanceof TFile) {
          const target = normalizePath(trashPath + "/" + cover.name);
          if (!this.app.vault.getAbstractFileByPath(target)) {
            await this.app.fileManager.renameFile(cover, target);
          }
        }
      }
      const dest = normalizePath(trashPath + "/" + file.name);
      const existing = this.app.vault.getAbstractFileByPath(dest);
      if (existing instanceof TFile) await this.app.vault.delete(existing);
      await this.app.fileManager.renameFile(file, dest);
      if (this.selectedKey === file.path) this.closeDetail();
      new Notice(`已移到回收站：${label}`);
      void this.render();
    } catch (err) {
      console.error("shufang: move to trash failed", err);
      new Notice("移到回收站失败，详情看控制台日志");
    }
  }

  protected renderSearchInput(): HTMLInputElement {
    const slot = this.searchSlot ?? this.toolbarEl;
    if (!this.searchInputEl) {
      const input = slot.createEl("input", {
        type: "search",
        cls: "study-search",
        attr: { placeholder: "搜索片名 / 导演 / 标签…", spellcheck: "false" },
      });
      // 中文输入法：拼音组字期间绝不能改 input.value，也不能中途重绘（否则会把「蜘蛛侠」吃掉只剩「蜘蛛」）
      let composing = false;
      const schedule = () => {
        const v = input.value;
        if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
        this.searchTimer = window.setTimeout(() => {
          this.searchTimer = null;
          const next = v.trim();
          if (next === this.state.query) return;
          this.state.query = next;
          void this.render();
        }, 220);
      };
      input.addEventListener("compositionstart", () => {
        composing = true;
      });
      input.addEventListener("compositionend", () => {
        composing = false;
        schedule();
      });
      input.addEventListener("input", () => {
        if (composing) return;
        schedule();
      });
      input.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Escape" && input.value) {
          e.preventDefault();
          input.value = "";
          schedule();
        }
      });
      this.searchInputEl = input;
    } else if (this.searchInputEl.parentElement !== slot) {
      slot.appendChild(this.searchInputEl);
    }
    // 只有用户没在输入时才回写值（输入过程中回写会把组字打断）
    const focused = document.activeElement === this.searchInputEl;
    if (!focused && this.searchInputEl.value !== this.state.query) {
      this.searchInputEl.value = this.state.query;
    }
    return this.searchInputEl;
  }

  protected renderTabs(options: string[], current: string, onPick: (v: string) => void): void {
    const wrap = this.toolbarEl.createDiv({ cls: "study-tabs" });
    for (const opt of options) {
      const b = wrap.createEl("button", {
        cls: `study-tab${opt === current ? " is-active" : ""}`,
        text: opt,
      });
      b.addEventListener("click", () => onPick(opt));
    }
  }

  protected renderCategoryChips(categories: string[], current: string): void {
    if (categories.length === 0) return;
    const wrap = this.toolbarEl.createDiv({ cls: "study-chips" });
    for (const cat of ["全部", ...categories]) {
      const c = wrap.createEl("button", {
        cls: `study-chip${cat === current ? " is-active" : ""}`,
        text: cat,
      });
      c.addEventListener("click", () => {
        this.state.category = cat;
        void this.render();
      });
    }
  }

  protected renderSelect(options: Array<[string, string]>, current: string, onChange: (v: string) => void, cls = "study-select"): HTMLSelectElement {
    const sel = this.toolbarEl.createEl("select", { cls });
    for (const [value, label] of options) {
      const opt = sel.createEl("option", { text: label, attr: { value } });
      if (value === current) opt.selected = true;
    }
    sel.addEventListener("change", () => onChange(sel.value));
    return sel;
  }

  protected async openNoteFile(file: TFile): Promise<void> {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.openFile(file);
  }

  /** 拖动排序：把新顺序写进各 md 的「顺序」字段 */
  protected async applyCustomOrder(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i++) {
      const path = keys[i];
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) continue;
      await setFrontmatter(this.app, file, { 顺序: i + 1 });
    }
  }
}

/* ------------------------------------------------------------------ */
/* 阅读库                                                              */
/* ------------------------------------------------------------------ */

interface BookItem {
  key: string;
  noteFile: TFile | null;
  epubFile: TFile | null;
  title: string;
  author: string;
  coverUrl: string | null;
  status: string;
  categories: string[];
  rating: number | null;
  intro: string;
  body: string;
  percent: number;
  lastRead: string;
  finishDate: string;
  order: number | null;
}

export class ReadingLibraryView extends StudyBaseView {
  private metaCache: EpubMetaCache;
  private progressStore: ProgressStore;

  constructor(leaf: WorkspaceLeaf, plugin: ObEpubPlugin) {
    super(leaf, plugin);
    this.metaCache = plugin.epubMetaCache;
    this.progressStore = plugin.progressStore;
  }

  getViewType(): string {
    return READING_LIBRARY_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "阅读库";
  }

  getIcon(): string {
    return "book-open";
  }

  protected matches(file: TFile): boolean {
    return (
      (file.extension === "md" && isUnderFolder(file.path, READING_NOTES)) ||
      (file.extension === "epub" && isUnderFolder(file.path, READING_EPUBS))
    );
  }

  protected matchesPath(path: string): boolean {
    return isUnderFolder(path, READING_NOTES) || isUnderFolder(path, READING_EPUBS);
  }

  protected onNewClick(): void {
    new StudyPromptModal(this.app, "新建书籍", "书名", async (title) => {
      const folder = normalizePath(READING_NOTES);
      if (!(await this.app.vault.adapter.exists(folder))) {
        await this.app.vault.createFolder(folder).catch(() => undefined);
      }
      const path = normalizePath(`${folder}/${safeFileName(title)}.md`);
      if (this.app.vault.getAbstractFileByPath(path)) {
        new Notice("同名书籍已存在");
        return;
      }
      const content = `---\n书名: ${title}\n状态: 想读\n---\n`;
      const file = await this.app.vault.create(path, content);
      this.selectedKey = file.path;
      await this.render();
    }).open();
  }

  private resolveEpub(app: App, value: unknown, epubs: TFile[]): TFile | null {
    const v = str(value);
    if (v) {
      const path = normalizePath(v.replace(/^\.\//, ""));
      const direct = app.vault.getAbstractFileByPath(path);
      if (direct instanceof TFile && direct.extension === "epub") return direct;
      const byName = epubs.find((f) => f.path === path || f.name === v || f.basename === v);
      if (byName) return byName;
    }
    return null;
  }

  private async collect(): Promise<BookItem[]> {
    const app = this.app;
    const mdFiles = app.vault
      .getMarkdownFiles()
      .filter((f) => isDirectChild(f.path, READING_NOTES))
      .sort((a, b) => a.basename.localeCompare(b.basename));
    const epubFiles = app.vault
      .getFiles()
      .filter((f) => f.extension === "epub" && isDirectChild(f.path, READING_EPUBS))
      .sort((a, b) => a.basename.localeCompare(b.basename));

    const items: BookItem[] = [];
    const claimed = new Set<string>();

    for (const file of mdFiles) {
      const fm = noteFrontmatter(app, file);
      const body = "";
      const epubFile = this.resolveEpub(app, fm.epub ?? fm.EPUB, epubFiles);
      if (epubFile) claimed.add(epubFile.path);
      const progress = epubFile ? await this.progressStore.resolveProgress(epubFile.path) : null;
      const percent = progress ? Math.round((progress.percent ?? 0) * 100) : (num(fm.进度) ?? 0);
      let status = firstStr(fm.状态);
      if (!READING_STATUSES.includes(status)) {
        status = progress?.finished ? "已读" : percent > 0 ? "在读" : "想读";
      }
      let coverUrl = resolveCoverUrl(app, fm.封面);
      if (!coverUrl && epubFile) {
        coverUrl = this.metaCache.peek(epubFile.path)?.coverUrl ?? null;
        if (!coverUrl) {
          try {
            coverUrl = (await this.metaCache.getMeta(epubFile)).coverUrl ?? null;
          } catch (err) {
            console.warn("shufang: epub cover failed", epubFile.path, err);
          }
        }
      }
      items.push({
        key: file.path,
        noteFile: file,
        epubFile,
        title: firstStr(fm.书名) || file.basename,
        author: firstStr(fm.作者),
        coverUrl,
        status,
        categories: tagList(fm.分类),
        rating: num(fm.评分),
        intro: str(fm.简介),
        body,
        percent,
        lastRead: progress?.lastRead ?? "",
        finishDate: firstStr(fm.看完日期),
        order: num(fm.顺序),
      });
    }

    for (const epub of epubFiles) {
      if (claimed.has(epub.path)) continue;
      let meta = this.metaCache.peek(epub.path);
      if (!meta) {
        try {
          meta = await this.metaCache.getMeta(epub);
        } catch (err) {
          console.warn("shufang: epub meta failed", epub.path, err);
        }
      }
      const progress = await this.progressStore.resolveProgress(epub.path);
      const percent = progress ? Math.round((progress.percent ?? 0) * 100) : 0;
      const status = progress?.finished ? "已读" : percent > 0 ? "在读" : "想读";
      items.push({
        key: epub.path,
        noteFile: null,
        epubFile: epub,
        title: meta?.title || epub.basename,
        author: meta?.author ?? "",
        coverUrl: meta?.coverUrl ?? null,
        status,
        categories: [],
        rating: null,
        intro: "",
        body: "",
        percent,
        lastRead: progress?.lastRead ?? "",
        finishDate: "",
        order: null,
      });
    }
    return items;
  }

  private sortItems(items: BookItem[]): BookItem[] {
    const byTitle = (a: BookItem, b: BookItem) => a.title.localeCompare(b.title, "zh");
    const list = [...items];
    switch (this.state.sort) {
      case "lastReadDesc":
        return list.sort((a, b) => (b.lastRead || "").localeCompare(a.lastRead || "") || byTitle(a, b));
      case "nameAsc":
        return list.sort(byTitle);
      case "ratingDesc":
        return list.sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || byTitle(a, b));
      case "percentDesc":
        return list.sort((a, b) => b.percent - a.percent || byTitle(a, b));
      case "finishDesc":
        return list.sort((a, b) => (b.finishDate || "").localeCompare(a.finishDate || "") || byTitle(a, b));
      case "finishAsc":
        return list.sort((a, b) => (a.finishDate || "9999").localeCompare(b.finishDate || "9999") || byTitle(a, b));
      case "custom":
        return list.sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999) || byTitle(a, b));
      default: {
        const order: Record<string, number> = { 在读: 0, 想读: 1, 已读: 2 };
        return list.sort((a, b) => {
          const sa = order[a.status] ?? 9;
          const sb = order[b.status] ?? 9;
          if (sa !== sb) return sa - sb;
          if (a.lastRead !== b.lastRead) return a.lastRead < b.lastRead ? 1 : -1;
          return byTitle(a, b);
        });
      }
    }
  }

  async render(): Promise<void> {
    if (!this.root) return;
    const token = ++this.renderToken;
    const all = await this.collect();
    if (token !== this.renderToken) return;

    const categories = Array.from(new Set(all.flatMap((i) => i.categories))).sort();
    const q = this.state.query.toLowerCase();
    const filtered = all.filter((i) => {
      if (this.state.status !== "全部" && i.status !== this.state.status) return false;
      if (this.state.category !== "全部" && !i.categories.includes(this.state.category)) return false;
      if (this.state.rating !== "all") {
        const min = Number(this.state.rating);
        if ((i.rating ?? 0) < min) return false;
      }
      if (q && !`${i.title} ${i.author} ${i.categories.join(" ")}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const sorted = this.sortItems(filtered);

    this.toolbarEl.empty();
    this.renderTabs(["全部", ...READING_STATUSES], this.state.status, (v) => {
      this.state.status = v;
      void this.render();
    });
    this.renderSearchInput();
    this.renderSelect(READING_SORTS, this.state.sort, (v) => {
      this.state.sort = v;
      void this.render();
    });
    this.renderSelect(RATING_FILTERS, this.state.rating, (v) => {
      this.state.rating = v;
      void this.render();
    });
    this.renderCategoryChips(categories, this.state.category);
    this.countEl.setText(`${sorted.length} 本`);

    this.gridEl.empty();
    if (sorted.length === 0) {
      this.gridEl.createDiv({
        cls: "study-empty",
        text: "还没有书。把 EPUB 直接放进 阅读/ 文件夹，或点右上角「＋ 新建」。",
      });
    }

    const keys = sorted.map((i) => i.key);
    sorted.forEach((item, idx) => {
      const card = this.gridEl.createDiv({
        cls: `study-card${this.selectedKey === item.key ? " is-selected" : ""}`,
      });
      this.makeDraggable(card, idx, keys);
      card.setAttr("role", "button");
      card.setAttr("tabindex", "0");
      const coverWrap = card.createDiv({ cls: "study-cover" });
      if (item.coverUrl) {
        const img = coverWrap.createEl("img", { attr: { alt: item.title, loading: "lazy" } });
        img.setAttr("draggable", "false");
        img.src = item.coverUrl;
      } else {
        coverPlaceholder(coverWrap, item.title, "book");
      }
      card.createDiv({ cls: "study-card-title", text: item.title });
      card.createDiv({ cls: "study-card-sub", text: item.author || " " });
      const metaRow = card.createDiv({ cls: "study-card-meta" });
      metaRow.createEl("span", { cls: "study-badge", text: item.status });
      if (item.percent > 0) {
        metaRow.createEl("span", { cls: "study-percent", text: `${item.percent}%` });
      }
      if (item.rating) {
        metaRow.createEl("span", { cls: "study-stars", text: starText(item.rating) });
      }
      const onPick = () => void this.openDetailForItem(item);
      const noteFile = item.noteFile ?? (this.app.vault.getAbstractFileByPath(item.key) as TFile | null);
      if (noteFile) this.attachTrashMenu(card, noteFile, item.title);
      card.addEventListener("click", onPick);
      card.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPick();
        }
      });
    });

    if (this.selectedKey) {
      const current = all.find((i) => i.key === this.selectedKey);
      if (current) void this.renderDetail(current, categories);
      else this.closeDetail();
    }
  }

  private makeDraggable(card: HTMLElement, index: number, keys: string[]): void {
    card.setAttr("draggable", "true");
    card.addEventListener("dragstart", (e: DragEvent) => {
      e.dataTransfer?.setData("text/plain", String(index));
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      card.addClass("is-dragging");
    });
    card.addEventListener("dragend", () => card.removeClass("is-dragging"));
    card.addEventListener("dragover", (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      card.addClass("is-drop-target");
    });
    card.addEventListener("dragleave", () => card.removeClass("is-drop-target"));
    card.addEventListener("drop", async (e: DragEvent) => {
      e.preventDefault();
      card.removeClass("is-drop-target");
      const from = Number(e.dataTransfer?.getData("text/plain"));
      if (!Number.isFinite(from) || from === index) return;
      const next = [...keys];
      const [moved] = next.splice(from, 1);
      next.splice(index, 0, moved);
      this.state.sort = "custom";
      await this.applyCustomOrder(next);
      // 等 Obsidian 的 metadataCache 刷新后再重绘，否则读到旧顺序像没生效
      await new Promise((res) => window.setTimeout(res, 450));
      await this.render();
    });
  }

  private async openDetailForItem(item: BookItem): Promise<void> {
    this.selectedKey = item.key;
    this.openDetail();
    const all = await this.collect();
    const current = all.find((i) => i.key === item.key) ?? item;
    const categories = Array.from(new Set(all.flatMap((i) => i.categories))).sort();
    this.gridEl.querySelectorAll(".study-card").forEach((el) => el.removeClass("is-selected"));
    this.renderDetail(current, categories);
  }

  private async renderDetail(item: BookItem, categories: string[]): Promise<void> {
    if (!item.body && item.noteFile) {
      try {
        item.body = await readNoteBody(this.app, item.noteFile);
      } catch (err) {
        console.warn("shufang: read note body failed", err);
      }
    }
    this.openDetail();
    const d = this.detailEl;
    d.empty();
    const closeBtn = d.createDiv({ cls: "study-detail-close", text: "×" });
    closeBtn.addEventListener("click", () => this.closeDetail());

    const head = d.createDiv({ cls: "study-detail-head" });
    const cover = head.createDiv({ cls: "study-detail-cover" });
    if (item.coverUrl) {
      const img = cover.createEl("img", { attr: { alt: item.title } });
      img.src = item.coverUrl;
    } else {
      coverPlaceholder(cover, item.title, "book");
    }
    const info = head.createDiv({ cls: "study-detail-info" });
    info.createDiv({ cls: "study-detail-title", text: item.title });
    info.createDiv({ cls: "study-detail-author", text: item.author });
    if (item.percent > 0) {
      info.createDiv({ cls: "study-detail-percent", text: `已读 ${item.percent}%` });
    }
    if (item.finishDate) {
      info.createDiv({ cls: "study-detail-percent", text: `读完于 ${item.finishDate}` });
    }
    if (item.intro) {
      const introBox = info.createDiv({ cls: "study-intro" });
      introBox.createDiv({ cls: "study-intro-label", text: "简介" });
      introBox.createDiv({ cls: "study-intro-text", text: item.intro });
    }

    const actions = d.createDiv({ cls: "study-actions" });
    if (item.epubFile) {
      const readBtn = actions.createEl("button", {
        cls: "study-btn study-btn-primary",
        text: item.percent > 0 ? "继续阅读" : "开始阅读",
      });
      readBtn.addEventListener("click", () => {
        if (item.epubFile) void this.plugin.openEpubFile(item.epubFile);
      });
    }
    if (item.noteFile) {
      const noteBtn = actions.createEl("button", { cls: "study-btn", text: "打开笔记" });
      noteBtn.addEventListener("click", () => {
        if (item.noteFile) void this.openNoteFile(item.noteFile);
      });
    }

    const form = d.createDiv({ cls: "study-form" });

    const statusSel = fieldRow(form, "状态").createEl("select", { cls: "dropdown" });
    for (const s of READING_STATUSES) {
      const opt = statusSel.createEl("option", { text: s, attr: { value: s } });
      if (s === item.status) opt.selected = true;
    }

    const catInput = fieldRow(form, "分类").createEl("input", { type: "text", cls: "study-input" });
    catInput.value = item.categories.join(" / ");
    catInput.setAttr("placeholder", "可多个，用 / 或 , 隔开，如 科幻 / 文学");
    if (categories.length) {
      const dl = d.createEl("datalist", { attr: { id: "study-book-cats" } });
      for (const c of categories) dl.createEl("option", { attr: { value: c } });
      catInput.setAttr("list", "study-book-cats");
    }

    const ratingSel = fieldRow(form, "评分").createEl("select", { cls: "dropdown" });
    ratingSel.createEl("option", { text: "—", attr: { value: "" } });
    for (let i = 1; i <= 5; i++) {
      const opt = ratingSel.createEl("option", { text: starText(i), attr: { value: String(i) } });
      if (item.rating === i) opt.selected = true;
    }

    const dateInput = fieldRow(form, "看完日期").createEl("input", { type: "date", cls: "study-input" });
    dateInput.value = item.finishDate.slice(0, 10);

    const bodyArea = fieldRow(form, "笔记").createEl("textarea", { cls: "study-textarea" });
    bodyArea.value = item.body;
    bodyArea.setAttr("rows", "8");
    bodyArea.setAttr("placeholder", "读书笔记 / 书评，支持 Markdown");

    const saveRow = d.createDiv({ cls: "study-save-row" });
    const saveBtn = saveRow.createEl("button", { cls: "study-btn study-btn-primary", text: "保存" });
    const savedTip = saveRow.createDiv({ cls: "study-saved-tip" });
    saveBtn.addEventListener("click", async () => {
      try {
        let noteFile = item.noteFile;
        if (!noteFile) {
          const folder = normalizePath(READING_NOTES);
          if (!(await this.app.vault.adapter.exists(folder))) {
            await this.app.vault.createFolder(folder).catch(() => undefined);
          }
          const path = normalizePath(`${folder}/${safeFileName(item.title)}.md`);
          const existing = this.app.vault.getAbstractFileByPath(path);
          if (existing instanceof TFile) {
            noteFile = existing;
          } else {
            noteFile = await this.app.vault.create(
              path,
              `---\n书名: ${item.title}\n作者: ${item.author}\n状态: ${item.status}\n---\n`
            );
          }
        }
        const patch: Record<string, unknown> = {
          书名: item.title,
          状态: statusSel.value,
          分类: catInput.value.trim() ? tagList(catInput.value) : "",
          评分: ratingSel.value ? Number(ratingSel.value) : "",
          看完日期: dateInput.value,
        };
        if (item.author) patch.作者 = item.author;
        if (item.epubFile) patch.epub = item.epubFile.path;
        await setFrontmatter(this.app, noteFile, patch);
        await writeBody(this.app, noteFile, bodyArea.value);
        this.selectedKey = noteFile.path;
        item.noteFile = noteFile;
        savedTip.setText("已保存");
        window.setTimeout(() => savedTip.setText(""), 2000);
        await this.render();
      } catch (err) {
        console.error("shufang: save book failed", err);
        new Notice("保存失败，看控制台");
      }
    });
  }
}

/* ------------------------------------------------------------------ */
/* 影视库                                                              */
/* ------------------------------------------------------------------ */

interface MediaItem {
  file: TFile;
  name: string;
  year: string;
  type: string;
  director: string;
  categories: string[];
  status: string;
  myRating: number | null;
  douban: string;
  finishDate: string;
  coverUrl: string | null;
  intro: string;
  body: string;
  added: string;
  order: number | null;
}

export class MediaLibraryView extends StudyBaseView {
  constructor(leaf: WorkspaceLeaf, plugin: ObEpubPlugin) {
    super(leaf, plugin);
  }

  getViewType(): string {
    return MEDIA_LIBRARY_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "影视库";
  }

  getIcon(): string {
    return "film";
  }

  protected matches(file: TFile): boolean {
    return file.extension === "md" && isUnderFolder(file.path, MEDIA_NOTES);
  }

  protected matchesPath(path: string): boolean {
    return path.endsWith(".md") && isUnderFolder(path, MEDIA_NOTES);
  }

  protected onNewClick(): void {
    new StudyPromptModal(this.app, "新建影视条目", "片名", async (name) => {
      const folder = normalizePath(MEDIA_NOTES);
      if (!(await this.app.vault.adapter.exists(folder))) {
        await this.app.vault.createFolder(folder).catch(() => undefined);
      }
      const path = normalizePath(`${folder}/${safeFileName(name)}.md`);
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing instanceof TFile) {
        this.selectedKey = existing.path;
        await this.render();
        return;
      }
      const content = `---\n名称: ${name}\n类型: 电影\n状态: 待看\n添加日期: ${todayStr()}\n---\n`;
      const file = await this.app.vault.create(path, content);
      this.selectedKey = file.path;
      await this.render();
    }).open();
  }

  private async collect(): Promise<MediaItem[]> {
    const files = this.app.vault
      .getMarkdownFiles()
      .filter((f) => isUnderFolder(f.path, MEDIA_NOTES));
    const items: MediaItem[] = [];
    for (const file of files) {
      const fm = noteFrontmatter(this.app, file);
      const body = "";
      const status = firstStr(fm.状态) || "待看";
      items.push({
        file,
        name: firstStr(fm.名称) || file.basename,
        year: firstStr(fm.年份),
        type: firstStr(fm.类型) || "电影",
        director: firstStr(fm.导演) || firstStr(fm["作者 / 导演"]),
        categories: tagList(fm.分类),
        status: MEDIA_STATUSES.includes(status) ? status : "待看",
        myRating: num(fm.我的评分),
        douban: firstStr(fm.豆瓣评分),
        finishDate: firstStr(fm.看完日期),
        coverUrl: resolveCoverUrl(this.app, fm.封面),
        intro: str(fm.简介),
        body,
        added: firstStr(fm.添加日期),
        order: num(fm.顺序),
      });
    }
    return items;
  }

  private sortItems(items: MediaItem[]): MediaItem[] {
    const byName = (a: MediaItem, b: MediaItem) => a.name.localeCompare(b.name, "zh");
    const list = [...items];
    switch (this.state.sort) {
      case "finishAsc":
        return list.sort((a, b) => (a.finishDate || "9999").localeCompare(b.finishDate || "9999") || byName(a, b));
      case "yearDesc":
        return list.sort((a, b) => (b.year || "").localeCompare(a.year || "") || byName(a, b));
      case "yearAsc":
        return list.sort((a, b) => (a.year || "9999").localeCompare(b.year || "9999") || byName(a, b));
      case "ratingDesc":
        return list.sort((a, b) => (b.myRating ?? -1) - (a.myRating ?? -1) || byName(a, b));
      case "doubanDesc":
        return list.sort((a, b) => (Number(b.douban) || -1) - (Number(a.douban) || -1) || byName(a, b));
      case "nameAsc":
        return list.sort(byName);
      case "addedDesc":
        return list.sort((a, b) => (b.added || "").localeCompare(a.added || "") || byName(a, b));
      case "custom":
        return list.sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999) || byName(a, b));
      default:
        return list.sort((a, b) => {
          if (a.finishDate !== b.finishDate) return a.finishDate < b.finishDate ? 1 : -1;
          if (a.added !== b.added) return a.added < b.added ? 1 : -1;
          return byName(a, b);
        });
    }
  }

  private matchDecade(year: string): boolean {
    if (this.state.decade === "all") return true;
    const y = Number(year);
    if (!y) return false;
    if (this.state.decade === "2020") return y >= 2020;
    if (this.state.decade === "2010") return y >= 2010 && y < 2020;
    if (this.state.decade === "2000") return y >= 2000 && y < 2010;
    if (this.state.decade === "older") return y < 2000;
    return true;
  }

  async render(): Promise<void> {
    if (!this.root) return;
    const token = ++this.renderToken;
    const all = await this.collect();
    if (token !== this.renderToken) return;

    const categories = Array.from(new Set(all.flatMap((i) => i.categories))).sort();
    const types = Array.from(new Set(all.map((i) => i.type).filter(Boolean))).sort();
    const q = this.state.query.toLowerCase();
    const filtered = all.filter((i) => {
      if (this.state.status !== "全部" && i.status !== this.state.status) return false;
      if (this.state.category !== "全部" && !i.categories.includes(this.state.category)) return false;
      if (this.state.type !== "全部" && i.type !== this.state.type) return false;
      if (!this.matchDecade(i.year)) return false;
      if (this.state.rating !== "all") {
        const min = Number(this.state.rating);
        if ((i.myRating ?? 0) < min) return false;
      }
      if (q && !`${i.name} ${i.director} ${i.categories.join(" ")} ${i.year}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const sorted = this.sortItems(filtered);

    this.toolbarEl.empty();
    this.renderTabs(["全部", ...MEDIA_STATUSES], this.state.status, (v) => {
      this.state.status = v;
      void this.render();
    });
    if (types.length > 1) {
      const typeWrap = this.toolbarEl.createDiv({ cls: "study-tabs study-type-tabs" });
      for (const t of ["全部", ...types]) {
        const b = typeWrap.createEl("button", {
          cls: `study-tab${t === this.state.type ? " is-active" : ""}`,
          text: t,
        });
        b.addEventListener("click", () => {
          this.state.type = t;
          void this.render();
        });
      }
    }
    this.renderSearchInput();
    this.renderSelect(MEDIA_SORTS, this.state.sort, (v) => {
      this.state.sort = v;
      void this.render();
    });
    this.renderSelect(RATING_FILTERS, this.state.rating, (v) => {
      this.state.rating = v;
      void this.render();
    });
    this.renderSelect(DECADES, this.state.decade, (v) => {
      this.state.decade = v;
      void this.render();
    });
    this.renderCategoryChips(categories, this.state.category);
    this.countEl.setText(`${sorted.length} 部`);

    this.gridEl.empty();
    if (sorted.length === 0) {
      this.gridEl.createDiv({
        cls: "study-empty",
        text: "没有符合条件的条目。换个筛选条件，或点右上角「＋ 新建」。",
      });
    }

    const keys = sorted.map((i) => i.file.path);
    sorted.forEach((item, idx) => {
      const card = this.gridEl.createDiv({
        cls: `study-card${this.selectedKey === item.file.path ? " is-selected" : ""}`,
      });
      this.makeDraggable(card, idx, keys);
      card.setAttr("role", "button");
      card.setAttr("tabindex", "0");
      const coverWrap = card.createDiv({ cls: "study-cover" });
      if (item.coverUrl) {
        const img = coverWrap.createEl("img", { attr: { alt: item.name, loading: "lazy" } });
        img.setAttr("draggable", "false");
        img.src = item.coverUrl;
      } else {
        coverPlaceholder(coverWrap, item.name, "media");
      }
      card.createDiv({ cls: "study-card-title", text: item.name });
      const sub = [item.year, item.director].filter(Boolean).join(" · ");
      card.createDiv({ cls: "study-card-sub", text: sub || " " });
      const metaRow = card.createDiv({ cls: "study-card-meta" });
      metaRow.createEl("span", { cls: `study-badge study-badge-${item.status}`, text: item.status });
      if (item.myRating) metaRow.createEl("span", { cls: "study-stars", text: starText(item.myRating) });
      else if (item.douban) metaRow.createEl("span", { cls: "study-douban", text: `豆瓣 ${item.douban}` });
      this.attachTrashMenu(card, item.file, item.name);
      const onPick = () => {
        this.selectedKey = item.file.path;
        this.openDetail();
        void this.renderDetail(item, categories);
        this.gridEl.querySelectorAll(".study-card").forEach((el) => el.removeClass("is-selected"));
        card.addClass("is-selected");
      };
      card.addEventListener("click", onPick);
      card.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPick();
        }
      });
    });

    if (this.selectedKey) {
      const current = all.find((i) => i.file.path === this.selectedKey);
      if (current) void this.renderDetail(current, categories);
      else this.closeDetail();
    }
  }

  private makeDraggable(card: HTMLElement, index: number, keys: string[]): void {
    card.setAttr("draggable", "true");
    card.addEventListener("dragstart", (e: DragEvent) => {
      e.dataTransfer?.setData("text/plain", String(index));
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      card.addClass("is-dragging");
    });
    card.addEventListener("dragend", () => card.removeClass("is-dragging"));
    card.addEventListener("dragover", (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      card.addClass("is-drop-target");
    });
    card.addEventListener("dragleave", () => card.removeClass("is-drop-target"));
    card.addEventListener("drop", async (e: DragEvent) => {
      e.preventDefault();
      card.removeClass("is-drop-target");
      const from = Number(e.dataTransfer?.getData("text/plain"));
      if (!Number.isFinite(from) || from === index) return;
      const next = [...keys];
      const [moved] = next.splice(from, 1);
      next.splice(index, 0, moved);
      this.state.sort = "custom";
      await this.applyCustomOrder(next);
      // 等 Obsidian 的 metadataCache 刷新后再重绘，否则读到旧顺序像没生效
      await new Promise((res) => window.setTimeout(res, 450));
      await this.render();
    });
  }

  private async renderDetail(item: MediaItem, categories: string[]): Promise<void> {
    if (!item.body) {
      try {
        item.body = await readNoteBody(this.app, item.file);
      } catch (err) {
        console.warn("shufang: read media body failed", err);
      }
    }
    const d = this.detailEl;
    d.empty();
    const closeBtn = d.createDiv({ cls: "study-detail-close", text: "×" });
    closeBtn.addEventListener("click", () => this.closeDetail());

    const head = d.createDiv({ cls: "study-detail-head" });
    const cover = head.createDiv({ cls: "study-detail-cover" });
    if (item.coverUrl) {
      const img = cover.createEl("img", { attr: { alt: item.name } });
      img.src = item.coverUrl;
    } else {
      coverPlaceholder(cover, item.name, "media");
    }
    const info = head.createDiv({ cls: "study-detail-info" });
    info.createDiv({ cls: "study-detail-title", text: item.name });
    const sub = [item.year, item.type, item.director].filter(Boolean).join(" · ");
    info.createDiv({ cls: "study-detail-author", text: sub });
    if (item.douban) info.createDiv({ cls: "study-douban", text: `豆瓣 ${item.douban}` });
    if (item.intro) {
      const introBox = info.createDiv({ cls: "study-intro" });
      introBox.createDiv({ cls: "study-intro-label", text: "简介" });
      introBox.createDiv({ cls: "study-intro-text", text: item.intro });
    }

    const actions = d.createDiv({ cls: "study-actions" });
    const enc = encodeURIComponent(item.name);
    const links: Array<[string, string]> = [
      ["影视站", `${MEDIA_SITE}/?s=${enc}`],
      ["优酷", `${YOUKU_SEARCH}${enc}`],
      ["豆瓣", `${DOUBAN_SEARCH}${enc}`],
    ];
    for (const [label, url] of links) {
      const a = actions.createEl("a", { cls: "study-btn study-link-btn", text: label, attr: { href: url } });
      a.setAttr("target", "_blank");
      a.setAttr("rel", "noopener");
    }
    const openBtn = actions.createEl("button", { cls: "study-btn", text: "打开笔记" });
    openBtn.addEventListener("click", () => void this.openNoteFile(item.file));

    const form = d.createDiv({ cls: "study-form" });

    const statusSel = fieldRow(form, "状态").createEl("select", { cls: "dropdown" });
    for (const s of MEDIA_STATUSES) {
      const opt = statusSel.createEl("option", { text: s, attr: { value: s } });
      if (s === item.status) opt.selected = true;
    }

    const catInput = fieldRow(form, "分类").createEl("input", { type: "text", cls: "study-input" });
    catInput.value = item.categories.join(" / ");
    catInput.setAttr("placeholder", "可多个，用 / 或 , 隔开，如 悬疑 / 科幻 / 漫威");
    if (categories.length) {
      const dl = d.createEl("datalist", { attr: { id: "study-media-cats" } });
      for (const c of categories) dl.createEl("option", { attr: { value: c } });
      catInput.setAttr("list", "study-media-cats");
    }

    const ratingSel = fieldRow(form, "我的评分").createEl("select", { cls: "dropdown" });
    ratingSel.createEl("option", { text: "—", attr: { value: "" } });
    for (let i = 1; i <= 5; i++) {
      const opt = ratingSel.createEl("option", { text: starText(i), attr: { value: String(i) } });
      if (item.myRating === i) opt.selected = true;
    }

    const dateInput = fieldRow(form, "看完日期").createEl("input", { type: "date", cls: "study-input" });
    dateInput.value = item.finishDate.slice(0, 10);

    const doubanInput = fieldRow(form, "豆瓣评分").createEl("input", { type: "text", cls: "study-input" });
    doubanInput.value = item.douban;
    doubanInput.setAttr("placeholder", "如 8.5");

    const bodyArea = fieldRow(form, "影评 / 短评").createEl("textarea", { cls: "study-textarea" });
    bodyArea.value = item.body;
    bodyArea.setAttr("rows", "8");
    bodyArea.setAttr("placeholder", "写点评价…");

    const saveRow = d.createDiv({ cls: "study-save-row" });
    const saveBtn = saveRow.createEl("button", { cls: "study-btn study-btn-primary", text: "保存" });
    const savedTip = saveRow.createDiv({ cls: "study-saved-tip" });
    saveBtn.addEventListener("click", async () => {
      try {
        await setFrontmatter(this.app, item.file, {
          名称: item.name,
          状态: statusSel.value,
          分类: catInput.value.trim() ? tagList(catInput.value) : "",
          我的评分: ratingSel.value ? Number(ratingSel.value) : "",
          看完日期: dateInput.value,
          豆瓣评分: doubanInput.value.trim(),
        });
        await writeBody(this.app, item.file, bodyArea.value);
        savedTip.setText("已保存");
        window.setTimeout(() => savedTip.setText(""), 2000);
        await this.render();
      } catch (err) {
        console.error("shufang: save media failed", err);
        new Notice("保存失败，看控制台");
      }
    });
  }
}

export function ensureMediaFolder(app: App): void {
  for (const p of [MEDIA_FOLDER, MEDIA_NOTES, MEDIA_COVERS, MEDIA_TRASH]) {
    const folder = normalizePath(p);
    if (!app.vault.getAbstractFileByPath(folder)) {
      void app.vault.createFolder(folder).catch(() => undefined);
    }
  }
}
