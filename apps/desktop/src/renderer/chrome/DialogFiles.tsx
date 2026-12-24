import { Fragment, type ReactElement } from "react";
import { decoyExtension, fileKind, hidesText, pathPieces, shownExtension, splitPath, totalBytes, visibleLines, visibleParts, type DialogFile, type FileKind, type TextPart } from "../../shared/dialog-files";
import { formatBytes } from "../../shared/downloads";
import { t } from "../common/i18n";
import { IconArchive, IconFile, IconFileCode, IconFileText, IconImage, IconMusic, IconTable, IconVideo, IconWarning } from "../common/icons";

const ICONS: Record<FileKind, (p: { size?: number }) => ReactElement> = {
  image: IconImage,
  video: IconVideo,
  audio: IconMusic,
  document: IconFileText,
  sheet: IconTable,
  archive: IconArchive,
  code: IconFileCode,
  other: IconFile,
};

/** Text Corvus did not write: what cannot be seen in it is drawn as a code, and it never reorders its surroundings. */
export function UntrustedText({ text }: { text: string }) {
  return <Parts parts={visibleParts(text)} />;
}

/** The same for text of several lines, each kept on its own (in an element that keeps line breaks). */
export function UntrustedLines({ text }: { text: string }) {
  return (
    <>
      {visibleLines(text).map((parts, i) => (
        <Fragment key={i}>
          {i > 0 ? "\n" : null}
          <Parts parts={parts} />
        </Fragment>
      ))}
    </>
  );
}

function Parts({ parts }: { parts: TextPart[] }) {
  return (
    <bdi dir="ltr">
      {parts.map((part, i) =>
        "text" in part ? (
          <Fragment key={i}>{part.text}</Fragment>
        ) : (
          <span key={i} className="dialog-unseen" title={"code" in part ? t("Hidden character") : undefined}>
            {"code" in part ? part.code : part.spaces === 1 ? t("[1 space]") : t("[{n} spaces]", { n: part.spaces })}
          </span>
        ),
      )}
    </bdi>
  );
}

export function FilesSummary({ files }: { files: DialogFile[] }) {
  return (
    <div className="dialog-files-summary">
      <strong>{files.length === 1 ? t("1 file") : t("{n} files", { n: files.length })}</strong>
      <span>{t("{size} in total", { size: formatBytes(totalBytes(files)) })}</span>
    </div>
  );
}

/** One row per file: its whole name, then its folder, its type and its size. Nothing is cut: long ones wrap. */
export function DialogFiles({ files }: { files: DialogFile[] }) {
  return (
    <ul className="dialog-files" role="list">
      {files.map((file, i) => (
        <FileRow key={i} file={file} />
      ))}
    </ul>
  );
}

function FileRow({ file }: { file: DialogFile }) {
  const { folder, name } = splitPath(file.path);
  const ext = shownExtension(name);
  const decoy = decoyExtension(name);
  const Icon = ICONS[fileKind(name)];
  return (
    <li className="dialog-file" data-dialog-file>
      <span className="dialog-file-icon">
        <Icon size={18} />
      </span>
      <div className="dialog-file-text">
        <div className="dialog-file-name">
          <UntrustedText text={ext ? name.slice(0, -ext.length - 1) : name} />
          {ext ? <bdi className="dialog-file-ext">.{ext}</bdi> : null}
        </div>
        <div className="dialog-file-folder">
          {pathPieces(folder).map((piece, i) => (
            <Fragment key={i}>
              <UntrustedText text={piece} />
              <wbr />
            </Fragment>
          ))}
        </div>
        {hidesText(file.path) ? <Warning text={t("Hidden characters or extra spaces, marked in this path, can make it look like another file.")} /> : null}
        {decoy ? <Warning text={t("Two file types in the name: this is a .{ext} file, not a .{decoy} file.", { ext, decoy })} /> : null}
      </div>
      <div className="dialog-file-meta">
        <span>{ext ? ext.toUpperCase() : t("No file type")}</span>
        <span>{formatBytes(file.bytes)}</span>
      </div>
    </li>
  );
}

export function Warning({ text }: { text: string }) {
  return (
    <div className="dialog-file-warning">
      <IconWarning size={13} />
      <span>{text}</span>
    </div>
  );
}
