"use client";

import { useState } from "react";
import { BTN_OUTLINE, BTN_SOLID, INPUT, LABEL } from "./adminStyles";

type Send = (path: string, body: Record<string, unknown>, successText: string) => Promise<boolean>;

function CategoryRow({
  name,
  count,
  busy,
  send,
}: {
  name: string;
  count: number;
  busy: boolean;
  send: Send;
}) {
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(name);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  async function saveRename() {
    const ok = await send(
      "/api/admin/categories/rename",
      { oldName: name, newName: draft },
      `Renamed "${name}" to "${draft.trim()}".`
    );
    if (ok) setRenaming(false);
  }

  return (
    <li className="flex items-center justify-between gap-3 border-b border-border py-2 last:border-b-0">
      {renaming ? (
        <>
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className={`${INPUT} mt-0 max-w-xs`}
            autoFocus
          />
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" disabled={busy || !draft.trim()} onClick={() => void saveRename()} className={BTN_SOLID}>
              Save
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(name);
                setRenaming(false);
              }}
              className={BTN_OUTLINE}
            >
              Cancel
            </button>
          </div>
        </>
      ) : confirmingDelete ? (
        <>
          <span className="text-sm text-text">
            {count === 0 ? (
              <>Delete &quot;{name}&quot;? No files use it.</>
            ) : (
              <>
                Delete &quot;{name}&quot;? {count} file{count === 1 ? "" : "s"} use it and will have the tag removed.
              </>
            )}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void send("/api/admin/categories/delete", { name }, `Deleted "${name}".`)}
              className={BTN_SOLID}
            >
              Yes, delete
            </button>
            <button type="button" onClick={() => setConfirmingDelete(false)} className={BTN_OUTLINE}>
              Keep
            </button>
          </div>
        </>
      ) : (
        <>
          <span className="text-sm text-text">
            {name} <span className="text-text-muted">({count} file{count === 1 ? "" : "s"})</span>
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={() => setRenaming(true)} className={BTN_OUTLINE}>
              Rename
            </button>
            <button type="button" onClick={() => setConfirmingDelete(true)} className={BTN_OUTLINE}>
              Delete
            </button>
          </div>
        </>
      )}
    </li>
  );
}

export default function CategoryManager({
  categories,
  categoryCounts,
  busy,
  send,
}: {
  categories: string[];
  categoryCounts: Record<string, number>;
  busy: boolean;
  send: Send;
}) {
  const [newName, setNewName] = useState("");

  async function addCategory() {
    const ok = await send("/api/admin/categories/add", { name: newName }, `Added "${newName.trim()}".`);
    if (ok) setNewName("");
  }

  return (
    <section id="categories" className="mt-10 scroll-mt-4">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-text-muted">Categories ({categories.length})</h2>
      <p className="mt-1 text-xs text-text-muted">
        These are the mechanism tags shown in filters, the submit form, and the per-category pages. Renaming updates every file that
        uses it and redirects the old category page; deleting removes the tag from every file that has it.
      </p>

      <ul className="mt-3 max-h-[60vh] overflow-y-auto rounded-md border border-border bg-surface px-4">
        {categories.map((c) => (
          <CategoryRow key={c} name={c} count={categoryCounts[c] ?? 0} busy={busy} send={send} />
        ))}
      </ul>

      <div className="mt-4 flex items-end gap-2">
        <div className="max-w-xs flex-1">
          <label className={LABEL} htmlFor="new-category">
            Add a category
          </label>
          <input
            id="new-category"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="e.g. Counter Roller Shooter"
            className={INPUT}
          />
        </div>
        <button type="button" disabled={busy || !newName.trim()} onClick={() => void addCategory()} className={BTN_SOLID}>
          Add
        </button>
      </div>
    </section>
  );
}
