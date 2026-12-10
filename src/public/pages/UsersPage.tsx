import React, { useEffect, useRef, useState } from "react";
import { getJson, deleteJson, errorMessage, isArray, hasNumber, HttpError } from "../lib/http";
import { formatServerLocal } from "../lib/datetime";
import { TableRegion } from "../components/TableRegion";

/** What deleting an account removes besides the account row. */
interface DeleteScope {
  sessions: number;
  records: number;
  /** Rows in the legacy v1 history table, deleted with the account. */
  legacyHistory: number;
}

const isDeleteScope = hasNumber("sessions", "records", "legacyHistory");

interface User {
  id: number;
  username: string;
  email: string;
  createdAt: string;
  sessionCount: number;
  storeRecords: number;
}

export function UsersPage() {
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** Invalidates an in-flight preview when the operator changes rows. */
  const previewSeq = useRef(0);
  /**
   * The preview *and* the user it describes.
   *
   * The sequence guard already discards a stale response, but pairing the
   * counts with their userId makes the mismatch impossible to express rather
   * than merely unlikely: confirming reads the id back and refuses if it is
   * not the row being confirmed.
   */
  const [deletePreview, setDeletePreview] = useState<({ userId: number } & DeleteScope) | null>(
    null
  );

  async function load() {
    // try/finally: a rejected fetch previously skipped setLoading(false) and
    // left the page spinning, with an unhandled rejection.
    try {
      setUsers(await getJson<User[]>("/api/users", { expect: isArray }));
      setError(null);
    } catch (err) {
      setError(errorMessage(err, "Failed to load users"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  async function handleDelete(userId: number) {
    if (confirmDelete !== userId) {
      // Preview first: the cascade is not visible from the row, and deleting an
      // account also drops its sessions and every synced record.
      setConfirmDelete(userId);
      setDeletePreview(null);
      // Cleared here rather than only on success: an error from the previous
      // row otherwise sits above the confirmation for this one.
      setDeleteError(null);
      const seq = ++previewSeq.current;
      try {
        const preview = await getJson<DeleteScope>(
          `/api/users/${userId}/delete-preview`,
          // Every count: `records` alone let a response without `sessions`
          // enable "Yes, delete" and render an undefined session count.
          { expect: isDeleteScope }
        );
        // Bound to this request: a response for user A arriving after the
        // operator moved to user B would otherwise fill B's confirmation with
        // A's counts.
        if (seq !== previewSeq.current) return;
        setDeletePreview({ userId, ...preview });
      } catch (err) {
        if (seq !== previewSeq.current) return;
        // Close the confirm row rather than leaving it open with a disabled
        // button and no explanation of why it will never enable.
        setDeleteError(errorMessage(err, "Could not read what this would delete"));
        setConfirmDelete(null);
      }
      return;
    }
    // Confirmed against a specific preview, so send it: the server recomputes
    // the counts inside the transaction and refuses if the account grew.
    const confirmedScope = deletePreview;
    if (!confirmedScope || confirmedScope.userId !== userId) {
      // Unreachable through the UI, but the request must never carry a scope
      // that was computed for a different account.
      setDeleteError("Preview the deletion scope before confirming.");
      return;
    }
    const seq = previewSeq.current;
    setDeleting(userId);
    setConfirmDelete(null);
    setDeleteError(null);
    try {
      await deleteJson(`/api/users/${userId}`, {
        expectedScope: {
          sessions: confirmedScope.sessions,
          records: confirmedScope.records,
          legacyHistory: confirmedScope.legacyHistory,
        },
      });
      setUsers((prev) => prev.filter((u) => u.id !== userId));
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) {
        // Not a failure: the scope moved between preview and confirm. Show the
        // new numbers and ask again rather than reporting an error.
        // Validated like any other response body: a malformed 409 payload
        // would otherwise render "undefined session(s)" beside a live confirm.
        const candidate = (err.body as { preview?: unknown })?.preview;
        const fresh = isDeleteScope(candidate) ? (candidate as DeleteScope) : null;
        // Bound to this attempt: a 409 for one account arriving after the
        // operator moved to another would otherwise replace that row's live
        // preview with counts from a different user.
        if (seq !== previewSeq.current) return;
        previewSeq.current += 1;
        setDeletePreview(fresh ? { userId, ...fresh } : null);
        setConfirmDelete(fresh ? userId : null);
        setDeleteError(errorMessage(err, "This account changed since it was previewed"));
        return;
      }
      // Per-row, not page-level: replacing the table with an error screen
      // hides the very list the user was working in.
      setDeleteError(errorMessage(err, "Failed to delete user"));
    } finally {
      // In finally: a rejected DELETE previously left the row disabled until
      // a page reload.
      setDeleting(null);
    }
  }

  if (loading) return <div className="text-ink-subtle text-sm p-8">Loading…</div>;
  if (error) return <div className="text-danger text-sm p-8">{error}</div>;

  return (
    // Same padding as every other page: without it the admin pages sat flush
    // against the sidebar.
    <div className="p-4 sm:p-8 space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-ink">Users</h1>
        {deleteError && (
          <p role="alert" className="text-danger text-sm mt-2 mb-1">
            {deleteError}
          </p>
        )}
        <p className="text-ink-subtle text-sm mt-1">{users.length} registered account{users.length !== 1 ? "s" : ""}</p>
      </div>

      {users.length === 0 ? (
        <div className="text-ink-subtle text-sm">No users found.</div>
      ) : (
        <TableRegion label="Sync-server user accounts">
          <table data-stack aria-label="Sync-server user accounts" className="w-full text-sm">
            <thead>
              <tr className="border-b border-line bg-hover">
                <th className="text-left px-4 py-3 text-ink-subtle font-medium">ID</th>
                <th className="text-left px-4 py-3 text-ink-subtle font-medium">Username</th>
                <th className="text-left px-4 py-3 text-ink-subtle font-medium">Email</th>
                <th className="text-right px-4 py-3 text-ink-subtle font-medium">Sessions</th>
                <th className="text-right px-4 py-3 text-ink-subtle font-medium">Records</th>
                <th className="text-left px-4 py-3 text-ink-subtle font-medium">Registered</th>
                <th className="px-4 py-3"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {users.map((user, i) => (
                <tr
                  key={user.id}
                  className={`border-b border-line ${i % 2 === 0 ? "" : "bg-raised"}`}
                >
                  <td data-label="ID" className="px-4 py-3 text-ink-subtle text-xs">{user.id}</td>
                  <th scope="row" data-label="Username" className="px-4 py-3 text-left font-medium text-ink">
                    {user.username}
                  </th>
                  <td data-label="Email" className="px-4 py-3 text-ink-muted">{user.email}</td>
                  <td data-label="Sessions" className="px-4 py-3 text-right text-ink-muted">{user.sessionCount}</td>
                  <td data-label="Records" className="px-4 py-3 text-right text-brand font-medium">
                    {user.storeRecords.toLocaleString()}
                  </td>
                  <td data-label="Registered" className="px-4 py-3 text-ink-subtle text-xs">{formatServerLocal(user.createdAt)}</td>
                  <td className="px-4 py-3 text-right">
                    {confirmDelete === user.id ? (
                      <div className="flex items-center gap-2 justify-end">
                        <span className="text-xs text-warn">
                          {deletePreview
                            ? `Delete user, ${deletePreview.sessions} session(s), ${deletePreview.records.toLocaleString()} record(s)${
                                // Only when present: most servers never had
                                // v1 sync, and "0 legacy rows" is noise.
                                deletePreview.legacyHistory > 0
                                  ? ` and ${deletePreview.legacyHistory.toLocaleString()} legacy v1 history row(s)`
                                  : ""
                              }?`
                            : "Reading what this would delete…"}
                        </span>
                        <button
                          onClick={() => handleDelete(user.id)}
                          disabled={deleting === user.id || !deletePreview}
                          className="text-xs px-2 py-1 rounded bg-danger-soft text-danger border border-danger/30 hover:bg-danger-soft transition-colors"
                        >
                          Yes, delete
                        </button>
                        <button
                          onClick={() => {
                            // Invalidated as well as cleared: a preview still in
                            // flight would otherwise land after the cancel and
                            // re-populate the row.
                            previewSeq.current += 1;
                            setConfirmDelete(null);
                            setDeletePreview(null);
                            setDeleteError(null);
                          }}
                          className="text-xs px-2 py-1 rounded bg-hover text-ink-muted hover:bg-hover transition-colors"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => handleDelete(user.id)}
                        disabled={deleting === user.id}
                        className="text-xs px-3 py-1 rounded bg-danger-soft text-danger border border-danger/20 hover:bg-danger-soft transition-colors disabled:opacity-40"
                      >
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableRegion>
      )}
    </div>
  );
}
