import { useEffect, useState } from 'react';
import { MessageSquarePlus, Trash2 } from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import { newId } from '@/lib/api-model';
import { Button, IconButton, Input, Label } from './ui';

const AUTHOR_KEY = 'htk.comment-author';

export function CommentsTab({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const [author, setAuthor] = useState('You');
  const [text, setText] = useState('');

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(AUTHOR_KEY);
      if (stored) setAuthor(stored);
    } catch {
      // Ignore storage access.
    }
  }, []);

  if (!request) return null;
  const comments = request.comments;

  const addComment = () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const cleanAuthor = author.trim() || 'You';
    try {
      window.localStorage.setItem(AUTHOR_KEY, cleanAuthor);
    } catch {
      // Ignore storage access.
    }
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
    setText('');
  };

  return (
    <div className="space-y-3 p-3">
      <div className="flex items-center gap-2">
        <Label>Team comments</Label>
        <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {comments.length}
        </span>
      </div>
      {comments.length === 0 ? (
        <div className="rounded-md border border-dashed border-[var(--htk-hairline)] px-3 py-6 text-center text-[12px] text-[var(--htk-text-tertiary)]">
          No comments yet. Comments travel with exports and team bundles.
        </div>
      ) : (
        <div className="space-y-2">
          {comments.map((comment) => (
            <div
              key={comment.id}
              className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5"
            >
              <div className="flex items-center gap-2">
                <span className="text-[11.5px] font-medium text-[var(--htk-text-primary)]">
                  {comment.author.trim() || 'Unknown'}
                </span>
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {new Date(comment.createdAt).toLocaleString()}
                </span>
                <div className="flex-1" />
                <IconButton
                  label="Delete comment"
                  danger
                  onClick={() =>
                    workspace.updateSelectedRequest((current) => ({
                      ...current,
                      comments: current.comments.filter((item) => item.id !== comment.id),
                    }))
                  }
                >
                  <Trash2 size={12} />
                </IconButton>
              </div>
              <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-[1.45] text-[var(--htk-text-secondary)]">
                {comment.text}
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="space-y-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5">
        <Label>Add a comment</Label>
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
          <Button size="sm" variant="signal" disabled={!text.trim()} onClick={addComment}>
            <MessageSquarePlus size={12} /> Add comment
          </Button>
        </div>
      </div>
    </div>
  );
}
