import { App, TFile, normalizePath } from "obsidian";

export const READING_FOLDER = "阅读";
export const MEDIA_FOLDER = "影视";
/** 书房统一目录：笔记/封面/原文/回收站都放子文件夹里，不散落在根上 */
export const READING_NOTES = READING_FOLDER + "/笔记";
export const READING_EPUBS = READING_FOLDER + "/EPUB原文";
export const READING_PDFS = READING_FOLDER + "/PDF原文";
export const READING_TRASH = READING_FOLDER + "/回收站";
export const MEDIA_NOTES = MEDIA_FOLDER + "/笔记";
export const MEDIA_COVERS = MEDIA_FOLDER + "/封面";
export const MEDIA_TRASH = MEDIA_FOLDER + "/回收站";
export const MEDIA_SITE = "https://shen806.de5.net";
export const YOUKU_SEARCH = "https://so.youku.com/search_video/q_";
export const DOUBAN_SEARCH = "https://search.douban.com/movie/subject_search?search_text=";

export interface NoteData {
  fm: Record<string, unknown>;
  body: string;
}

const FM_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/;

export function splitFrontmatter(raw: string): { head: string; body: string } {
  const m = raw.match(FM_RE);
  if (!m) return { head: "", body: raw };
  return { head: m[0], body: raw.slice(m[0].length) };
}

export async function readNote(app: App, file: TFile): Promise<NoteData> {
  const raw = await app.vault.read(file);
  const cache = app.metadataCache.getFileCache(file);
  const fm: Record<string, unknown> = { ...((cache?.frontmatter as Record<string, unknown>) ?? {}) };
  delete fm.position;
  const { body } = splitFrontmatter(raw);
  return { fm, body: body.replace(/^\s+/, "") };
}

/** 只取 frontmatter（走 metadataCache，不读文件，列表渲染用） */
export function noteFrontmatter(app: App, file: TFile): Record<string, unknown> {
  const cache = app.metadataCache.getFileCache(file);
  const fm: Record<string, unknown> = { ...((cache?.frontmatter as Record<string, unknown>) ?? {}) };
  delete fm.position;
  return fm;
}

/** 只读正文（详情打开时按需读，避免列表渲染时把几百个 md 全读一遍） */
export async function readNoteBody(app: App, file: TFile): Promise<string> {
  const raw = await app.vault.read(file);
  const { body } = splitFrontmatter(raw);
  return body.replace(/^\s+/, "");
}

export async function writeBody(app: App, file: TFile, body: string): Promise<void> {
  const raw = await app.vault.read(file);
  const { head } = splitFrontmatter(raw);
  const clean = body.replace(/\r\n/g, "\n");
  await app.vault.modify(file, `${head}${clean.endsWith("\n") ? clean : clean + "\n"}`);
}

export async function setFrontmatter(
  app: App,
  file: TFile,
  patch: Record<string, unknown>
): Promise<void> {
  await app.fileManager.processFrontMatter(file, (fm) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === undefined || value === "") {
        delete fm[key];
      } else {
        fm[key] = value;
      }
    }
  });
}

export function str(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.join(" / ");
  return String(value).trim();
}

export function firstStr(value: unknown): string {
  if (Array.isArray(value)) return str(value[0]);
  return str(value);
}

/** 分类标签：兼容 YAML 列表 / "a / b" 字符串，统一成数组 */
export function tagList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  const s = String(value).trim();
  if (!s) return [];
  return s.split(/[\/、,，;；|]+/).map((x) => x.trim()).filter(Boolean);
}

export function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 把 frontmatter 里的封面值（外链 / 库内相对路径 / wiki 链接）解析成可给 <img src> 用的地址 */
export function resolveCoverUrl(app: App, value: unknown): string | null {
  let v = firstStr(value);
  if (!v) return null;
  if (/^(https?:|data:|app:\/\/)/i.test(v)) return v;
  const wiki = v.match(/^!?\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/);
  if (wiki) v = wiki[1].trim();
  v = v.replace(/^\.\//, "");
  const path = normalizePath(v);
  const abstract = app.vault.getAbstractFileByPath(path);
  let file: TFile | null = abstract instanceof TFile ? abstract : null;
  if (!file) {
    file = app.vault.getFiles().find((f) => f.path === path || f.name === v) ?? null;
  }
  if (file) return app.vault.adapter.getResourcePath(file.path);
  return null;
}

export function isUnderFolder(path: string, folder: string): boolean {
  const f = normalizePath(folder).replace(/\/$/, "");
  return path === f || path.startsWith(`${f}/`);
}

/** 只认文件夹的直接子文件（不含子文件夹里的） */
export function isDirectChild(path: string, folder: string): boolean {
  const f = normalizePath(folder).replace(/\/$/, "");
  if (!path.startsWith(`${f}/`)) return false;
  return !path.slice(f.length + 1).includes("/");
}

export function debounce(fn: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      fn();
    }, ms);
  };
}

export function starText(rating: number | null): string {
  if (!rating) return "";
  const n = Math.max(0, Math.min(5, Math.round(rating)));
  return "★".repeat(n) + "☆".repeat(5 - n);
}

export function todayStr(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
