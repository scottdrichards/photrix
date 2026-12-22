import { useEffect, useState } from "react";
import type { UnreadableFile } from "@photrix/api-contract";
import { fetchUnreadableFiles, retryUnreadableFiles } from "../../api";
import { attempt } from "../../result";
import { formatFileSize } from "../../formatFileSize";
import { plural } from "../../plural";
import { describeUnreadable } from "./describeUnreadable";
import css from "./StatusModal.module.css";

const splitAtName = (path: string) => {
  const slash = path.lastIndexOf("/");
  return { folder: path.slice(0, slash) || "/", name: path.slice(slash + 1) };
};

/** Library files the server can't decode, grouped by folder, with why and a way to try again. */
export const UnreadableFilesPanel = () => {
  const [files, setFiles] = useState<UnreadableFile[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    const loaded = await attempt(fetchUnreadableFiles());
    if (loaded.ok) setFiles(loaded.value);
    else setError(`Couldn't load the list: ${loaded.error.message}`);
  };

  useEffect(() => {
    void load();
  }, []);

  const retry = async (path?: string) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    const asked = await attempt(retryUnreadableFiles(path));
    setBusy(false);
    if (!asked.ok) {
      setError(`Couldn't try again: ${asked.error.message}`);
      return;
    }
    setMessage(
      `Trying ${plural(asked.value.queued, "file")} again in the background. ` +
        "Any that can be read now will leave this list; refresh to check.",
    );
  };

  const feedback = (
    <>
      <span role="status">{message}</span>
      {error && (
        <span className={css.errorText} role="alert">
          {error}
        </span>
      )}
    </>
  );

  if (!files) return error ? feedback : <progress />;

  const byFolder = new Map<string, UnreadableFile[]>();
  for (const file of files) {
    const { folder } = splitAtName(file.path);
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), file]);
  }

  return (
    <div className={css.container}>
      {files.length === 0 ? (
        <span className={css.emptyText}>Every file the server has tried can be read.</span>
      ) : (
        <small>
          {plural(files.length, "file")} in the library can&apos;t be read. They are skipped until they
          change on disk. Nothing has been deleted.
        </small>
      )}
      <div className={css.unreadableActions}>
        {files.length > 0 && (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => void retry()}
          >
            Try all again
          </button>
        )}
        <button type="button" className="btn btn-ghost" onClick={() => void load()}>
          Refresh
        </button>
      </div>
      {feedback}
      {[...byFolder].map(([folder, inFolder]) => (
        <details key={folder} className={css.unreadableFolder} open={byFolder.size === 1}>
          <summary>
            {folder} ({inFolder.length})
          </summary>
          <ul className={css.unreadableList}>
            {inFolder.map((file) => {
              const { name } = splitAtName(file.path);
              const size = formatFileSize(file.sizeInBytes);
              return (
                <li key={file.path} className={css.unreadableRow}>
                  <div className={css.unreadableText}>
                    <span>{name}</span>
                    <small>{describeUnreadable(file)}</small>
                    <small className={css.emptyText}>
                      {size && `${size}, `}
                      last tried {new Date(file.failedAt).toLocaleDateString()}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    aria-label={`Try ${name} again`}
                    disabled={busy}
                    onClick={() => void retry(file.path)}
                  >
                    Try again
                  </button>
                </li>
              );
            })}
          </ul>
        </details>
      ))}
    </div>
  );
};
