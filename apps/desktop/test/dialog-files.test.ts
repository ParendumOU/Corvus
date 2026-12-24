import { describe, expect, it } from "vitest";
import { decoyExtension, fileKind, hidesText, pathPieces, shownExtension, splitPath, totalBytes, visibleLines, visibleParts, visibleText } from "../src/shared/dialog-files";
import { formatBytes } from "../src/shared/downloads";

describe("a path in the list of files", () => {
  it("splits into folder and name, in Windows and POSIX, losing nothing", () => {
    expect(splitPath("C:\\Users\\ana\\Documents\\report.pdf")).toEqual({ folder: "C:\\Users\\ana\\Documents\\", name: "report.pdf" });
    expect(splitPath("D:/files\\mixed/a.txt")).toEqual({ folder: "D:/files\\mixed/", name: "a.txt" });
    expect(splitPath("C:\\a.txt")).toEqual({ folder: "C:\\", name: "a.txt" });
    expect(splitPath("/home/ana/a.txt")).toEqual({ folder: "/home/ana/", name: "a.txt" });
    expect(splitPath("/a.txt")).toEqual({ folder: "/", name: "a.txt" });
  });

  it("keeps a backslash in a POSIX name: it separates nothing there", () => {
    expect(splitPath("/tmp/public\\notes.txt")).toEqual({ folder: "/tmp/", name: "public\\notes.txt" });
    expect(pathPieces("/tmp/odd\\folder/")).toEqual(["/", "tmp/", "odd\\folder/"]);
  });

  it("wraps after separators", () => {
    expect(pathPieces("C:\\Users\\ana\\")).toEqual(["C:\\", "Users\\", "ana\\"]);
    for (const folder of ["C:\\Users/ana\\\\x\\", "/home//ana/", "/", ""]) expect(pathPieces(folder).join("")).toBe(folder);
  });
});

describe("text that hides something", () => {
  it("shows a right-to-left override as its code, with the rest in its real order", () => {
    expect(visibleParts("invoice\u202efdp.html")).toEqual([{ text: "invoice" }, { code: "U+202E" }, { text: "fdp.html" }]);
    expect(visibleText("invoice\u202efdp.html")).toBe("invoice[U+202E]fdp.html");
  });

  it("shows control, zero width, filler and other unseen characters", () => {
    for (const [char, code] of [["\n", "U+000A"], ["\u0000", "U+0000"], ["\u007f", "U+007F"], ["\u200b", "U+200B"], ["\u2066", "U+2066"], ["\ufeff", "U+FEFF"], ["\u00ad", "U+00AD"], ["\u2028", "U+2028"], ["\u3164", "U+3164"], ["\u2800", "U+2800"], ["\ue000", "U+E000"], ["\ud800", "U+D800"], ["\u{e0041}", "U+E0041"]] as const) {
      expect(visibleParts(`a${char}b`)).toEqual([{ text: "a" }, { code }, { text: "b" }]);
      expect(hidesText(`a${char}b`)).toBe(true);
    }
  });

  it("counts spaces that push the extension away, or sit at an end", () => {
    expect(visibleParts(`photo.jpg${" ".repeat(40)}.html`)).toEqual([{ text: "photo.jpg" }, { spaces: 40 }, { text: ".html" }]);
    expect(visibleParts("a.txt ")).toEqual([{ text: "a.txt" }, { spaces: 1 }]);
    expect(hidesText("My holiday photos.zip")).toBe(false);
  });

  it("leaves other alphabets and emoji alone", () => {
    for (const name of ["Año 2026 · informe.pdf", "חשבונית.pdf", "レポート.pdf", "👩‍💻 notes ❤️.md", "👍🏽.png"]) {
      expect(visibleParts(name)).toEqual([{ text: name }]);
      expect(hidesText(name)).toBe(false);
    }
  });

  it("does not warn about the odd space in macOS screenshot names", () => {
    const name = "Screenshot 2026-12-23 at 5.00.00\u202fPM.png";
    expect(visibleText(name)).toContain("[U+202F]");
    expect(hidesText(name)).toBe(false);
  });
});

describe("text of several lines", () => {
  const shown = (text: string): string[] => visibleLines(text).map((parts) => parts.map((p) => ("text" in p ? p.text : "code" in p ? `[${p.code}]` : `[${p.spaces}]`)).join(""));

  it("keeps line breaks, indentation and aligned columns as they are", () => {
    const script = "if true; then\r\n    echo one\n\techo two    # comment\n\nfi";
    expect(shown(script)).toEqual(["if true; then", "    echo one", "\techo two    # comment", "", "fi"]);
  });

  it("calls out what cannot be seen, what a line ends with and what pushes the rest away", () => {
    expect(shown("rm\u200b -rf\u00a0/tmp/x\ra\tb")).toEqual(["rm[U+200B] -rf[U+00A0]/tmp/x[U+000D]a[U+0009]b"]);
    expect(shown("a \\ \nb")).toEqual(["a \\[1]", "b"]);
    expect(shown(`a${" ".repeat(9)}b\n${" ".repeat(41)}c`)).toEqual(["a[9]b", "[41]c"]);
  });
});

describe("the type of a file", () => {
  it("comes from the last extension", () => {
    expect(["a.PDF", "archive.tar.gz", "x..txt", ".env", "id_rsa", "a.b c", `${"long".repeat(60)}.html`].map(shownExtension)).toEqual(["PDF", "gz", "txt", "", "", "", "html"]);
    expect(["a.JPG", "a.mov", "a.flac", "a.docx", "a.csv", "a.zip", "a.ts", "a.xyz", ".env"].map(fileKind)).toEqual(["image", "video", "audio", "document", "sheet", "archive", "code", "other", "other"]);
  });

  it("names the type a double extension pretends to be", () => {
    expect(decoyExtension("invoice.pdf.html")).toBe("pdf");
    expect(decoyExtension("photo.JPG   .zip")).toBe("jpg");
    expect(decoyExtension("photo.jpg\u200b.zip")).toBe("jpg");
    for (const name of ["report.pdf", "data.csv.gz", "archive.tar.gz", "v1.2.pdf", "styles.css.ts", "a.txt.txt", "id_rsa"]) expect(decoyExtension(name)).toBeNull();
  });
});

describe("sizes", () => {
  it("add up and read short", () => {
    expect(totalBytes([])).toBe(0);
    expect(formatBytes(totalBytes([{ path: "/a", bytes: 1024 }, { path: "/b", bytes: 512 }]))).toBe("1.5 KB");
    expect([0, 1023, 200 * 1024 * 1024].map(formatBytes)).toEqual(["0 B", "1023 B", "200 MB"]);
  });
});
