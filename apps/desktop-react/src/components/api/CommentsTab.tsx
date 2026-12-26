import { useEffect, useRef, useState } from 'react';
import { MessageSquarePlus, Pencil, RefreshCw, Trash2 } from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import { newId } from '@/lib/api-model';
import {
  apiCommentTarget,
  conflictsForTarget,
  isRecordPending,
  sharedCommentsForTarget,
} from '@/lib/shared-notes';
import {
  sharedSyncStatusLabel,
  useSharedNotes,
} from '@/lib/use-shared-notes';
import { Button, IconButton, Input, Label } from './ui';

const AUTHOR_KEY = 'htk.comment-author';

function formatTimestamp(value: number | string): string {
  const date = typeof value === 'number' ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

export function CommentsTab({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;
  const shared = useSharedNotes();
  const snapshot = shared.snapshot;
  const sharedEnabled = snapshot.ready && snapshot.enabled;
  const [author, setAuthor] = useState('You');
  const [text, setText] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const authorLoadedRef = useRef(false);

  useEffect(() => {
    if (authorLoadedRef.current || !snapshot.ready) return;
    authorLoadedRef.current = true;
    let stored = '';
    try {
      stored = window.localStorage.getItem(AUTHOR_KEY) ?? '';
    } catch {
      // Ignore storage access.
    }
    setAuthor(stored || snapshot.identity.name);
  }, [snapshot.ready, snapshot.identity.name]);

  if (!request) return null;

  const collectionId = collection
    ? workspace.collectionContextId(collection) || workspace.collectionKey(collection)
    : '';
  const target = apiCommentTarget(collectionId, request.id);
  const comments = request.comments;
  const teamComments = sharedEnabled
    ? sharedCommentsForTarget(snapshot.state, target)
    : [];
  const localIds = new Set(comments.map((comment) => comment.id));
  const visibleTeamComments = teamComments.filter((comment) => !localIds.has(comment.id));
  const conflicts = sharedEnabled ? conflictsForTarget(snapshot.state, target) : [];
  const pending =
    sharedEnabled &&
    visibleTeamComments.some((comment) =>
      isRecordPending(snapshot.state, comment.id),
    );

  const persistAuthor = async (rawAuthor: string): Promise<string> => {
    const cleanAuthor = rawAuthor.trim() || 'You';
    try {
      window.localStorage.setItem(AUTHOR_KEY, cleanAuthor);
    } catch {
      // Ignore storage access.
    }
    if (sharedEnabled) {
      await shared.setIdentityName(cleanAuthor);
    }
    return cleanAuthor;
  };

  const addComment = async () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setError(null);
    try {
      const cleanAuthor = await persistAuthor(author);
      setAuthor(cleanAuthor);
      if (sharedEnabled) {
        await shared.addComment(target, trimmed);
      } else {
        workspace.updateSelectedRequest((current) => ({
          ...current,
          comments: [
            ...current.comments,
            {
              id: newId('cmt'),
              author: cleanAuthor,
              text: trimmed,
              createdAt: new Date().toISOString(),
            },
          ],
        }));
      }
      setText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const startEdit = (id: string, currentText: string) => {
    setEditingId(id);
    setEditText(currentText);
    setError(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditText('');
  };

  const saveEdit = async (kind: 'local' | 'shared', id: string) => {
    const trimmed = editText.trim();
    if (!trimmed || busyId) return;
    setBusyId(id);
    setError(null);
    try {
      if (kind === 'shared') {
        await shared.editNote(id, trimmed);
      } else {
        await persistAuthor(author);
        workspace.updateSelectedRequest((current) => ({
          ...current,
          comments: current.comments.map((comment) =>
            comment.id === id ? { ...comment, text: trimmed } : comment,
          ),
        }));
      }
      cancelEdit();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const deleteComment = async (kind: 'local' | 'shared', id: string) => {
    if (busyId) return;
    setBusyId(id);
    setError(null);
    try {
      if (kind === 'shared') {
        await shared.deleteNote(id);
      } else {
        workspace.updateSelectedRequest((current) => ({
          ...current,
          comments: current.comments.filter((item) => item.id !== id),
        }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const totalComments = comments.length + visibleTeamComments.length;

  return (
    <div className="space-y-3 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Label>Team comments</Label>
        <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {totalComments}
        </span>
        {sharedEnabled ? (
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            · {sharedSyncStatusLabel(snapshot)}
          </span>
        ) : null}
        {sharedEnabled && snapshot.pendingCount > 0 ? (
          <span className="font-mono text-[10px] text-[var(--htk-warn)]">
            {snapshot.pendingCount} pending
          </span>
        ) : null}
        <div className="flex-1" />
        {sharedEnabled ? (
          <button
            type="button"
            disabled={snapshot.syncing}
            onClick={() => void shared.syncNow()}
            className="inline-flex items-center gap-1 rounded border border-[var(--htk-hairline)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
          >
            <RefreshCw size={10} />
            {snapshot.syncing ? 'Syncing…' : 'Sync now'}
          </button>
        ) : null}
      </div>
      {!sharedEnabled ? (
        <div className="font-mono text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
          Local comments travel with exports and team bundles. Enable shared
          annotations & team notes in Settings → Team sharing to sync comments
          across users.
        </div>
      ) : (
        <div className="font-mono text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
          Shared through workspace {snapshot.workspaceKey}; offline edits stay
          queued until the relay is reachable.
          {pending ? ' One of these comments is waiting to sync.' : ''}
        </div>
      )}
      {sharedEnabled && snapshot.lastSyncError ? (
        <div className="flex items-start gap-2 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-2 py-1.5 font-mono text-[10px] text-[var(--htk-danger)]">
          <span className="min-w-0 flex-1 break-words">{snapshot.lastSyncError}</span>
          <button
            type="button"
            className="shrink-0 underline outline-none"
            onClick={() => void shared.dismissSyncError()}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {conflicts.map((conflict) => (
        <div
          key={conflict.id}
          className="flex items-start gap-2 rounded-md border border-[color-mix(in_srgb,var(--htk-warn)_40%,transparent)] bg-[color-mix(in_srgb,var(--htk-warn)_10%,transparent)] px-2 py-1.5 text-[11px] leading-4 text-[var(--htk-warn)]"
        >
          <span className="min-w-0 flex-1">
            {conflict.message}
            {conflict.local && conflict.resolution === 'server-wins' ? (
              <span className="mt-0.5 block text-[10px] text-[var(--htk-text-tertiary)]">
                Your version: {conflict.local.note || '(empty)'}
              </span>
            ) : null}
          </span>
          <button
            type="button"
            className="shrink-0 underline outline-none"
            onClick={() => void shared.dismissConflict(conflict.id)}
          >
            Dismiss
          </button>
        </div>
      ))}
      {error ? (
        <div className="rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-2 py-1.5 font-mono text-[10px] text-[var(--htk-danger)]">
          {error}
        </div>
      ) : null}
      {totalComments === 0 ? (
        <div className="rounded-md border border-dashed border-[var(--htk-hairline)] px-3 py-6 text-center text-[12px] text-[var(--htk-text-tertiary)]">
          {sharedEnabled
            ? 'No comments yet. Team comments are shared with everyone in this workspace.'
            : 'No comments yet. Comments travel with exports and team bundles.'}
        </div>
      ) : (
        <div className="space-y-2">
          {visibleTeamComments.map((comment) => {
            const isEditing = editingId === comment.id;
            const commentPending = isRecordPending(snapshot.state, comment.id);
            return (
              <div
                key={comment.id}
                className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                    {comment.authorName.trim() || 'Unknown'}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {formatTimestamp(comment.updatedAtUnixMs)}
                    {comment.updatedAtUnixMs !== comment.createdAtUnixMs ? ' · edited' : ''}
                  </span>
                  <span className="rounded-sm border border-[color-mix(in_srgb,var(--htk-info)_35%,transparent)] px-1 font-mono text-[9px] uppercase text-[var(--htk-info)]">
                    Team
                  </span>
                  {commentPending ? (
                    <span className="font-mono text-[9px] uppercase text-[var(--htk-warn)]">
                      Pending sync
                    </span>
                  ) : null}
                  <div className="flex-1" />
                  <IconButton
                    label="Edit comment"
                    onClick={() => startEdit(comment.id, comment.note)}
                  >
                    <Pencil size={12} />
                  </IconButton>
                  <IconButton
                    label="Delete comment"
                    danger
                    disabled={busyId === comment.id}
                    onClick={() => void deleteComment('shared', comment.id)}
                  >
                    <Trash2 size={12} />
                  </IconButton>
                </div>
                {isEditing ? (
                  <div className="mt-1.5 space-y-1.5">
                    <textarea
                      value={editText}
                      onChange={(event) => setEditText(event.target.value)}
                      rows={2}
                      className="w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[12px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
                    />
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="signal"
                        disabled={!editText.trim() || busyId === comment.id}
                        onClick={() => void saveEdit('shared', comment.id)}
                      >
                        {busyId === comment.id ? 'Saving…' : 'Save'}
                      </Button>
                      <Button size="sm" variant="outline" onClick={cancelEdit}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-[1.45] text-[var(--htk-text-secondary)]">
                    {comment.note}
                  </div>
                )}
              </div>
            );
          })}
          {comments.map((comment) => {
            const isEditing = editingId === comment.id;
            return (
              <div
                key={comment.id}
                className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                    {comment.author.trim() || 'Unknown'}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {formatTimestamp(comment.createdAt)}
                  </span>
                  {sharedEnabled ? (
                    <span className="rounded-sm border border-[var(--htk-hairline)] px-1 font-mono text-[9px] uppercase text-[var(--htk-text-tertiary)]">
                      Local
                    </span>
                  ) : null}
                  <div className="flex-1" />
                  <IconButton
                    label="Edit comment"
                    onClick={() => startEdit(comment.id, comment.text)}
                  >
                    <Pencil size={12} />
                  </IconButton>
                  <IconButton
                    label="Delete comment"
                    danger
                    disabled={busyId === comment.id}
                    onClick={() => void deleteComment('local', comment.id)}
                  >
                    <Trash2 size={12} />
                  </IconButton>
                </div>
                {isEditing ? (
                  <div className="mt-1.5 space-y-1.5">
                    <textarea
                      value={editText}
                      onChange={(event) => setEditText(event.target.value)}
                      rows={2}
                      className="w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[12px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
                    />
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="signal"
                        disabled={!editText.trim() || busyId === comment.id}
                        onClick={() => void saveEdit('local', comment.id)}
                      >
                        {busyId === comment.id ? 'Saving…' : 'Save'}
                      </Button>
                      <Button size="sm" variant="outline" onClick={cancelEdit}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-[1.45] text-[var(--htk-text-secondary)]">
                    {comment.text}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="space-y-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5">
        <Label>{sharedEnabled ? 'Add a team comment' : 'Add a comment'}</Label>
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={3}
          placeholder="Share a note about this request…"
          className="w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
        />
        <div className="flex items-center gap-2">
          <Input
            value={author}
            onChange={setAuthor}
            placeholder="Your name"
            mono={false}
            className="w-[150px]"
          />
          <Button
            size="sm"
            variant="signal"
            disabled={!text.trim() || busyId !== null}
            onClick={() => void addComment()}
          >
            <MessageSquarePlus size={12} /> {sharedEnabled ? 'Add team comment' : 'Add comment'}
          </Button>
        </div>
      </div>
    </div>
  );
}
