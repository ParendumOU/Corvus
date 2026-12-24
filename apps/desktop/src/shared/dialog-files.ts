/**
 * The files a dialog lists (DialogSpec.files), told apart for the person who decides on them. Names
 * and folders are untrusted text (an AI agent chose them): what would mislead is made visible.
 */
import { fileExtension } from "./download-trust";

export interface DialogFile {
  /** The path exactly as it will be used. */
  path: string;
  bytes: number;
}

/** A path as its folder (with the last separator) and its name: `folder + name` is the path. */
export function splitPath(path: string): { folder: string; name: string } {
  // On POSIX a backslash is a letter of the name like any other.
  const windows = /^(?:[a-z]:|\\)/i.test(path);
  const at = Math.max(path.lastIndexOf("/"), windows ? path.lastIndexOf("\\") : -1);
  return { folder: path.slice(0, at + 1), name: path.slice(at + 1) };
}

/** A folder in the pieces it may wrap between: each one ends with its separator. */
export function pathPieces(folder: string): string[] {
  const separators = /^(?:[a-z]:|\\)/i.test(folder) ? /[^\\/]*[\\/]+|[^\\/]+$/g : /[^/]*\/+|[^/]+$/g;
  return folder.match(separators) ?? [];
}

/** A run of plain text, a character that cannot be seen (as its code), or spaces that push the rest away. */
export type TextPart = { text: string } | { code: string } | { spaces: number };

/**
 * Characters nobody sees, or that reorder the text around them: controls, format characters (bidi
 * overrides, zero width), line separators, spaces that are not the space bar's, fillers, variation
 * selectors, private use and lone surrogates.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
/** An emoji with the joiners and selectors that belong to it: drawn as one picture, nothing hidden. */
const EMOJI = /\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier})?(?:\u200d\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier})?)*/u;
const PIECES = new RegExp(`(?<emoji>${EMOJI.source})|(?<unseen>${UNSEEN.source})|(?<spaces>^ +| {2,}| +$)`, "gu");

/** "U+202E". */
function codeOf(char: string): string {
  return `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Untrusted text with everything that cannot be seen in it called out. */
export function visibleParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  const plain = (piece: string): void => {
    if (!piece) return;
    const last = parts.at(-1);
    if (last && "text" in last) last.text += piece;
    else parts.push({ text: piece });
  };
  let at = 0;
  for (const match of text.matchAll(PIECES)) {
    plain(text.slice(at, match.index));
    at = match.index + match[0].length;
    if (match.groups?.emoji) plain(match[0]);
    else if (match.groups?.spaces) parts.push({ spaces: match[0].length });
    else parts.push({ code: codeOf(match[0]) });
  }
  plain(text.slice(at));
  return parts;
}

/** Longer runs of spaces than these do more than align or indent a text. */
const ALIGNING_SPACES = 8;
const INDENT_SPACES = 40;

/**
 * Untrusted text of several lines, line by line. Line breaks, indentation and aligned columns look
 * like what they are; everything else that cannot be seen is called out as in visibleParts.
 */
export function visibleLines(text: string): TextPart[][] {
  return text.split(/\r?\n/).map((line) => {
    const indent = /^[ \t]*/.exec(line)![0];
    if (indent.length > INDENT_SPACES) return visibleParts(line);
    const parts = visibleParts(line.slice(indent.length));
    const shown = parts.map((part, i): TextPart => ("spaces" in part && part.spaces <= ALIGNING_SPACES && i < parts.length - 1 ? { text: " ".repeat(part.spaces) } : part));
    return indent ? [{ text: indent }, ...shown] : shown;
  });
}

/** The same in one string, for where only plain text goes (a bar, a notification, the system's box). */
export function visibleText(text: string): string {
  return visibleParts(text)
    .map((p) => ("text" in p ? p.text : "code" in p ? `[${p.code}]` : " ".repeat(p.spaces)))
    .join("");
}

/** macOS puts one of these before "AM" and "PM" in its screenshots' names: shown, but no reason to warn. */
const ODD_SPACES = new Set(["U+00A0", "U+202F"]);

/** Whether text hides something worth a warning. */
export function hidesText(text: string): boolean {
  return visibleParts(text).some((p) => "spaces" in p || ("code" in p && !ODD_SPACES.has(p.code)));
}

export type FileKind = "image" | "video" | "audio" | "document" | "sheet" | "archive" | "code" | "other";

const KINDS: Record<Exclude<FileKind, "other">, string> = {
  image: "avif bmp gif heic heif ico jpeg jpg png psd raw svg tif tiff webp",
  video: "avi m4v mkv mov mp4 mpeg mpg webm wmv",
  audio: "aac aiff flac m4a mid midi mp3 oga ogg opus wav wma",
  document: "doc docx epub md odp odt pages pdf ppt pptx rtf txt",
  sheet: "csv numbers ods tsv xls xlsm xlsx",
  archive: "7z br bz2 gz rar tar tgz xz zip zst",
  code: "c cpp cs css go h html java js json jsx kt php py rb rs sh sql swift toml ts tsx xml yaml yml",
};
const KIND_OF = new Map(Object.entries(KINDS).flatMap(([kind, exts]) => exts.split(" ").map((ext) => [ext, kind as FileKind] as const)));

/** The name's extension as written, without its dot; "" when it has none (".env", "id_rsa", "notes. old"). */
export function shownExtension(name: string): string {
  return /.\.([\p{L}\p{N}_-]{1,16})$/u.exec(name)?.[1] ?? "";
}

export function fileKind(name: string): FileKind {
  return KIND_OF.get(shownExtension(name).toLowerCase()) ?? "other";
}

/** Endings that go on top of a file's own type: "data.csv.gz" is no disguise. */
const WRAPPERS = new Set(["7z", "asc", "br", "bz2", "gz", "sig", "xz", "zst"]);

/** The type a name pretends to have before its real one ("invoice.pdf.html" is no PDF), or null. */
export function decoyExtension(name: string): string | null {
  const ext = shownExtension(name);
  if (!ext || WRAPPERS.has(ext.toLowerCase())) return null;
  // Spaces and unseen characters between the two are part of the trick.
  const before = name.slice(0, -ext.length - 1).replace(new RegExp(`(?:\\s|${UNSEEN.source})+$`, "u"), "");
  const decoy = fileExtension(before);
  const kind = KIND_OF.get(decoy);
  // "styles.css.ts" and the like are everyday names of code.
  return kind && kind !== "code" && decoy !== ext.toLowerCase() ? decoy : null;
}

export function totalBytes(files: readonly DialogFile[]): number {
  return files.reduce((sum, f) => sum + f.bytes, 0);
}
