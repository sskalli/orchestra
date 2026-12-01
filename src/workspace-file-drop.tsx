// Dropping files on a composer: each file is uploaded to the local server and shown as a pill; sending adds the stored paths to the message.
import { useEffect, useRef, useState } from "react";
import type { DragEvent } from "react";
import { LuFile, LuX } from "react-icons/lu";
import "./workspace-file-drop.css";

/** Mirrors attachmentLimits in workspace-attachments.ts, so oversized drops fail before uploading. */
const maxFiles = 10;
const maxFileBytes = 25 * 1024 * 1024;

const hasFiles = (event: { dataTransfer: DataTransfer | null }) => Boolean(event.dataTransfer?.types.includes("Files"));

// A file dropped anywhere else would make the browser open it in place of the workspace.
if (typeof window !== "undefined") {
  window.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer && !(event.target instanceof Element && event.target.closest("[data-file-drop]"))) {
      event.dataTransfer.dropEffect = "none";
    }
  });
  window.addEventListener("drop", (event) => { if (hasFiles(event)) event.preventDefault(); });
}

async function upload(file: File) {
  const response = await fetch(`/api/attachments?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  });
  const body = await response.json().catch(() => ({})) as { path?: string; error?: string };
  if (!response.ok || typeof body.path !== "string") throw new Error(body.error ?? `${file.name} could not be attached.`);
  return body.path;
}

export type AttachedFile = { path: string; name: string };

/** Best effort: a copy that could not be deleted only stays on disk. */
function deleteStored(paths: string[]) {
  for (const path of paths) void fetch(`/api/attachments?path=${encodeURIComponent(path)}`, { method: "DELETE" }).catch(() => {});
}

/** Wraps a path in inline code, with a longer fence when the path itself contains backticks. */
function pathReference(path: string) {
  const fence = "`".repeat(Math.max(0, ...[...path.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
  return fence.length > 1 ? `${fence} ${path} ${fence}` : `${fence}${path}${fence}`;
}

/** The message as the agent receives it: the typed text, then one stored path per attached file. */
export function withAttachments(text: string, files: readonly AttachedFile[]) {
  if (!files.length) return text;
  const paths = files.map(({ path }) => pathReference(path)).join("\n");
  return text.trim() ? `${text.trimEnd()}\n\n${paths}` : paths;
}

// Pills survive switching chats within the page, so a composer's files are kept by scope until sent or removed.
const keptFiles = new Map<string, AttachedFile[]>();

/**
 * Lets an element accept dropped files and tracks them as pills. Spread `dropProps` on the drop target and style it
 * with `data-dropping`. Errors go to `onError`; an empty string clears a previous drop error.
 * `scope` keeps the files while the composer is unmounted, such as when another chat is open.
 */
export function useFileDrop({ disabled, onError, scope }: {
  disabled?: boolean;
  onError: (message: string) => void;
  scope?: string;
}) {
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [files, setFiles] = useState<AttachedFile[]>(() => (scope && keptFiles.get(scope)) || []);
  const filesRef = useRef(files);
  filesRef.current = files;
  const depth = useRef(0);

  useEffect(() => {
    if (!scope) return;
    if (files.length) keptFiles.set(scope, files);
    else keptFiles.delete(scope);
  }, [scope, files]);

  async function attach(dropped: File[]) {
    if (filesRef.current.length + dropped.length > maxFiles) {
      onError(`Attach at most ${maxFiles} files to one message.`);
      return;
    }
    const tooLarge = dropped.find((file) => file.size > maxFileBytes);
    if (tooLarge) {
      onError(`${tooLarge.name} is larger than ${maxFileBytes / 1024 / 1024} MB.`);
      return;
    }
    onError("");
    setUploading((count) => count + dropped.length);
    let settled = 0;
    try {
      for (const file of dropped) {
        const path = await upload(file);
        settled += 1;
        setUploading((count) => count - 1);
        setFiles((current) => [...current, { path, name: path.split(/[\\/]/).pop() || file.name }]);
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : "The files could not be attached.");
      // Only this drop's unfinished files stop counting; another drop may still be uploading.
      setUploading((count) => Math.max(0, count - (dropped.length - settled)));
    }
  }

  const active = !disabled;
  const dropProps = {
    "data-file-drop": active ? "" : undefined,
    "data-dropping": dragging || undefined,
    onDragEnter: (event: DragEvent<HTMLElement>) => {
      if (!active || !hasFiles(event)) return;
      event.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!active || !hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!active || !hasFiles(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (!depth.current) setDragging(false);
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      depth.current = 0;
      setDragging(false);
      if (!active || !hasFiles(event)) return;
      event.preventDefault();
      void attach([...event.dataTransfer.files]);
    },
  };

  return {
    dropProps, uploading, files,
    /** Takes a file off the message and deletes its stored copy. */
    remove: (path: string) => {
      setFiles((current) => current.filter((file) => file.path !== path));
      deleteStored([path]);
    },
    /** Forgets the files once the message that carries them is sent; their stored copies stay for the agent. */
    clear: () => setFiles([]),
    /** Drops the files of a message that will not be sent, deleting their stored copies. */
    discard: () => {
      deleteStored(filesRef.current.map(({ path }) => path));
      setFiles([]);
    },
  };
}

/** One pill per attached file, styled like the model picker. Hovering the file icon turns it into a remove button. */
export function AttachmentPills({ files, uploading, onRemove, disabled }: {
  files: readonly AttachedFile[];
  uploading?: number;
  onRemove: (path: string) => void;
  disabled?: boolean;
}) {
  if (!files.length && !uploading) return null;
  return <ul className="chat-attachments" aria-label="Attached files">
    {files.map(({ path, name }) => <li key={path} className="chat-attachment" title={path}>
      <button type="button" className="chat-attachment-remove" aria-label={`Remove ${name}`} disabled={disabled}
        onClick={() => onRemove(path)}>
        <LuFile className="chat-attachment-file" aria-hidden="true" strokeWidth={1.5} />
        <LuX className="chat-attachment-x" aria-hidden="true" strokeWidth={1.5} />
      </button>
      <span>{name}</span>
    </li>)}
    {uploading ? <li className="chat-attachment-status" role="status">Attaching {uploading} file{uploading === 1 ? "" : "s"}…</li> : null}
  </ul>;
}
