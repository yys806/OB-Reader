import { describe, expect, it, vi } from "vitest";
import { TFile, WorkspaceLeaf, type App } from "obsidian";
import { MediaLibraryView, ReadingLibraryView } from "../src/study/StudyViews";
import type ObEpubPlugin from "../src/main";

function makeFile(path: string): TFile {
  const f = new TFile();
  const name = path.split("/").pop() ?? path;
  f.path = path;
  f.name = name;
  f.basename = name.replace(/\.[^.]+$/, "");
  f.extension = name.includes(".") ? name.split(".").pop() ?? "" : "";
  (f as unknown as { stat: { mtime: number; ctime: number; size: number } }).stat = {
    mtime: 1,
    ctime: 1,
    size: 1,
  };
  return f;
}

function parseFm(content: string): { fm: Record<string, unknown>; body: string } {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/);
  if (!m) return { fm: {}, body: content };
  const fm: Record<string, unknown> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"|"$/g, "");
  }
  return { fm, body: content.slice(m[0].length) };
}

function makeVault(notes: Record<string, string>) {
  const files = new Map<string, { file: TFile; content: string }>();
  for (const [path, content] of Object.entries(notes)) {
    files.set(path, { file: makeFile(path), content });
  }
  const folders = new Set<string>();
  for (const path of files.keys()) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
  }

  const vault = {
    on: () => ({}),
    getMarkdownFiles: () => [...files.values()].map((v) => v.file).filter((f) => f.extension === "md"),
    getFiles: () => [...files.values()].map((v) => v.file),
    getAbstractFileByPath: (p: string) => files.get(p)?.file ?? null,
    read: async (file: TFile) => files.get(file.path)?.content ?? "",
    modify: async (file: TFile, content: string) => {
      const entry = files.get(file.path);
      if (entry) entry.content = content;
    },
    create: async (p: string, content: string) => {
      const file = makeFile(p);
      files.set(p, { file, content });
      return file;
    },
    createFolder: async (p: string) => {
      folders.add(p);
    },
    adapter: {
      exists: async (p: string) => files.has(p) || folders.has(p),
      getResourcePath: (p: string) => `app://vault/${p}`,
    },
  };

  const app = {
    vault,
    metadataCache: {
      getFileCache: (file: TFile) => ({ frontmatter: parseFm(files.get(file.path)?.content ?? "").fm }),
    },
    fileManager: {
      processFrontMatter: async (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
        const entry = files.get(file.path);
        if (!entry) return;
        const { fm, body } = parseFm(entry.content);
        fn(fm);
        const lines = Object.entries(fm)
          .filter(([, v]) => v !== "" && v !== undefined && v !== null)
          .map(([k, v]) => `${k}: ${v}`);
        entry.content = `---\n${lines.join("\n")}\n---\n${body}`;
      },
    },
    workspace: {
      getLeaf: () => ({ openFile: async () => undefined }),
    },
  } as unknown as App;
  return { app, files };
}

const pluginStub = (overrides: Partial<ObEpubPlugin> = {}) =>
  ({
    epubMetaCache: {
      peek: () => null,
      getMeta: async (f: TFile) => ({
        path: f.path,
        mtime: 1,
        title: f.basename,
        author: "",
        coverFile: null,
        coverUrl: null,
      }),
    },
    progressStore: {
      resolveProgress: async () => ({ cfi: "", chapter: "", percent: 0.35, lastRead: "2026-12-01T10:00:00Z" }),
    },
    openEpubFile: vi.fn(async () => undefined),
    ...overrides,
  }) as unknown as ObEpubPlugin;

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("影视库视图", () => {
  const notes = {
    "影视/笔记/流浪地球.md":
      '---\n名称: 流浪地球\n类型: 电影\n状态: 已看\n年份: "2019"\n导演: 郭帆\n分类: 科幻\n我的评分: 5\n豆瓣评分: "8.6"\n看完日期: 2026-12-17\n---\n很好看，值得二刷。\n',
    "影视/笔记/沙丘.md": '---\n名称: 沙丘\n类型: 电影\n状态: 待看\n分类: 科幻\n---\n',
    "影视/笔记/漫长的季节.md": '---\n名称: 漫长的季节\n类型: 电视剧\n状态: 在看\n分类: 国产剧\n---\n',
  };

  it("按文件夹列出全部条目，状态筛选与搜索生效", async () => {
    const { app } = makeVault(notes);
    const view = new MediaLibraryView(new WorkspaceLeaf() as never, pluginStub());
    (view as unknown as { app: App }).app = app;
    await view.onOpen();

    expect(view.contentEl.querySelectorAll(".study-card").length).toBe(3);
    expect(view.contentEl.textContent).toContain("3 部");

    const waitingTab = [...view.contentEl.querySelectorAll(".study-tab")].find(
      (el) => el.textContent === "待看"
    ) as HTMLElement;
    waitingTab.click();
    await tick();
    expect(view.contentEl.querySelectorAll(".study-card").length).toBe(1);
    expect(view.contentEl.textContent).toContain("沙丘");
  });

  it("点开卡片显示详情：影评、三个链接按钮、可保存评分与分类", async () => {
    const { app, files } = makeVault(notes);
    const view = new MediaLibraryView(new WorkspaceLeaf() as never, pluginStub());
    (view as unknown as { app: App }).app = app;
    await view.onOpen();

    const cards = [...view.contentEl.querySelectorAll(".study-card")] as HTMLElement[];
    const card = cards.find((c) => c.textContent?.includes("流浪地球"))!;
    card.click();
    await tick();

    const detail = view.contentEl.querySelector(".study-detail") as HTMLElement;
    const bodyArea = detail.querySelector("textarea") as HTMLTextAreaElement;
    expect(bodyArea.value).toContain("很好看，值得二刷。");
    const links = [...detail.querySelectorAll(".study-link-btn")] as HTMLAnchorElement[];
    expect(links.map((a) => a.textContent)).toEqual(["影视站", "优酷", "豆瓣"]);
    expect(links[0].href).toContain("https://shen806.de5.net/?s=");
    expect(links[0].href).toContain(encodeURIComponent("流浪地球"));
    expect(links[1].href).toContain("https://so.youku.com/search_video/q_");

    // 改分类 + 评分 + 影评 → 保存
    const inputs = detail.querySelectorAll("input.study-input");
    (inputs[0] as HTMLInputElement).value = "硬科幻";
    const selects = detail.querySelectorAll("select");
    (selects[1] as HTMLSelectElement).value = "4";
    const textarea = detail.querySelector("textarea") as HTMLTextAreaElement;
    textarea.value = "改后的影评";
    const saveBtn = [...detail.querySelectorAll("button")].find((b) => b.textContent === "保存") as HTMLButtonElement;
    saveBtn.click();
    await tick();
    await tick();

    const saved = files.get("影视/笔记/流浪地球.md")!.content;
    expect(saved).toContain("分类: 硬科幻");
    expect(saved).toContain("我的评分: 4");
    expect(saved).toContain("改后的影评");
    // 正文被替换为新影评
    expect(saved.split("---")[2]).toContain("改后的影评");
  });
});

describe("阅读库视图", () => {
  const notes = {
    "阅读/笔记/三体.md":
      "---\n书名: 三体\n作者: 刘慈欣\n状态: 在读\n分类: 科幻\n评分: 5\nepub: 阅读/EPUB原文/三体.epub\n---\n我的读书笔记\n",
    "阅读/EPUB原文/三体.epub": "binary",
    "阅读/EPUB原文/活着.epub": "binary",
  };

  it("合并书籍笔记与孤儿 EPUB，显示进度与封面占位", async () => {
    const { app } = makeVault(notes);
    const view = new ReadingLibraryView(new WorkspaceLeaf() as never, pluginStub());
    (view as unknown as { app: App }).app = app;
    await view.onOpen();

    const cards = [...view.contentEl.querySelectorAll(".study-card")] as HTMLElement[];
    expect(cards.length).toBe(2);
    expect(view.contentEl.textContent).toContain("三体");
    expect(view.contentEl.textContent).toContain("活着");
    // 孤儿 epub 用 progressStore 的 35%
    expect(view.contentEl.textContent).toContain("35%");
  });

  it("点开详情能读到笔记正文，保存后写回 md 并保留 frontmatter", async () => {
    const { app, files } = makeVault(notes);
    const view = new ReadingLibraryView(new WorkspaceLeaf() as never, pluginStub());
    (view as unknown as { app: App }).app = app;
    await view.onOpen();

    const card = ([...view.contentEl.querySelectorAll(".study-card")] as HTMLElement[]).find((c) =>
      c.textContent?.includes("三体")
    )!;
    card.click();
    await tick();

    const detail = view.contentEl.querySelector(".study-detail") as HTMLElement;
    const textareas = detail.querySelectorAll("textarea");
    const bodyArea = textareas[textareas.length - 1] as HTMLTextAreaElement;
    expect(bodyArea.value).toContain("我的读书笔记");
    bodyArea.value = "更新后的笔记";
    const saveBtn = [...detail.querySelectorAll("button")].find((b) => b.textContent === "保存") as HTMLButtonElement;
    saveBtn.click();
    await tick();
    await tick();

    const saved = files.get("阅读/笔记/三体.md")!.content;
    expect(saved).toContain("书名: 三体");
    expect(saved).toContain("更新后的笔记");
  });
});
