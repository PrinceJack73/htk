import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Pencil, Plus } from 'lucide-react';
import {
  storedVariableValue,
  withVariableValue,
  type ApiVariablePreview,
  type ApiVariableSource,
} from '@/lib/api/variables';
import { newApiVariable } from '@/lib/api/environments';
import type { ApiWorkspace } from '@/lib/use-api';
import { VariableContext, type VariableHover } from '@/components/htk/VariableInput';
import { cn } from '@/lib/utils';
import { Button } from './ui';

const SHOW_MS = 120;
/** Long enough to move the pointer from the text into the card. */
const HIDE_MS = 320;
/** How long a saved value stays up when the pointer is elsewhere. */
const SAVED_MS = 1200;
const WIDTH = 320;
const MARGIN = 8;

/**
 * Colours `{{name}}` in the request's fields and shows a card on hover, where
 * the variable can be read, edited, added or switched for another one.
 */
export function VariableProvider({
  workspace,
  children,
}: {
  workspace: ApiWorkspace;
  children: ReactNode;
}) {
  const [hover, setHover] = useState<VariableHover | null>(null);
  const [editing, setEditing] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const open = useRef(false);
  const pinned = useRef(false);
  open.current = hover !== null;
  pinned.current = editing;

  const cancel = useCallback(() => window.clearTimeout(timer.current), []);
  const close = useCallback(() => {
    cancel();
    setHover(null);
    setEditing(false);
  }, [cancel]);
  const leave = useCallback(() => {
    cancel();
    if (!pinned.current) timer.current = window.setTimeout(close, HIDE_MS);
  }, [cancel, close]);
  useEffect(() => cancel, [cancel]);
  // The pointer may have left while the value was being typed.
  const finishEditing = useCallback(
    (hovering: boolean) => {
      setEditing(false);
      cancel();
      if (!hovering) timer.current = window.setTimeout(close, SAVED_MS);
    },
    [cancel, close],
  );

  const previews = workspace.variablePreviews;
  const highlighter = useMemo(
    () => ({
      isDefined: (name: string) => previews[name]?.defined ?? false,
      show: (next: VariableHover) => {
        cancel();
        if (pinned.current) return;
        if (open.current) setHover(next);
        else timer.current = window.setTimeout(() => setHover(next), SHOW_MS);
      },
      leave,
      hide: close,
    }),
    [previews, cancel, leave, close],
  );

  const requestId = workspace.selectedRequestId;
  useEffect(close, [requestId, close]);

  return (
    <VariableContext.Provider value={highlighter}>
      {children}
      {hover
        ? createPortal(
            <VariableCard
              key={hover.name}
              workspace={workspace}
              hover={hover}
              editing={editing}
              onEdit={() => setEditing(true)}
              onEditEnd={finishEditing}
              onEnter={cancel}
              onLeave={leave}
              onClose={close}
            />,
            document.body,
          )
        : null}
    </VariableContext.Provider>
  );
}

/** Saves a variable where it lives. Resolves to an error message, or null. */
async function saveVariable(
  workspace: ApiWorkspace,
  target: ApiVariableSource,
  name: string,
  value: string,
): Promise<string | null> {
  const create = () => newApiVariable({ key: name, value });
  if (target === 'request') {
    workspace.updateSelectedRequest((request) => ({
      ...request,
      variables: withVariableValue(request.variables, name, value, create),
    }));
    return null;
  }
  if (target === 'collection') {
    workspace.updateSelectedCollection((collection) => ({
      ...collection,
      variables: withVariableValue(collection.variables, name, value, create),
    }));
    return null;
  }
  const environment = workspace.activeEnvironment;
  let saved = false;
  if (target === 'globals') {
    saved = await workspace.saveGlobals({
      ...workspace.globals,
      variables: withVariableValue(workspace.globals.variables, name, value, create),
    });
  } else if (environment) {
    saved = await workspace.saveEnvironment({
      ...environment,
      variables: withVariableValue(environment.variables, name, value, create),
    });
  }
  return saved ? null : 'Could not save. Open Environments for details.';
}

function VariableCard({
  workspace,
  hover,
  editing,
  onEdit,
  onEditEnd,
  onEnter,
  onLeave,
  onClose,
}: {
  workspace: ApiWorkspace;
  hover: VariableHover;
  editing: boolean;
  onEdit: () => void;
  onEditEnd: (hovering: boolean) => void;
  onEnter: () => void;
  onLeave: () => void;
  onClose: () => void;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const environment = workspace.activeEnvironment;
  const targets: { value: ApiVariableSource; label: string }[] = [
    ...(environment ? [{ value: 'environment' as const, label: environment.name }] : []),
    { value: 'collection', label: 'Collection' },
    { value: 'globals', label: 'Globals' },
  ];
  const [target, setTarget] = useState<ApiVariableSource>(targets[0].value);

  const { name } = hover;
  const preview: ApiVariablePreview | undefined = workspace.variablePreviews[name];
  const others = Object.values(workspace.variablePreviews)
    .filter((item) => item.name !== name)
    .sort((a, b) => a.name.localeCompare(b.name));

  // Below the text, or above it where there is no room.
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const { width, height } = card.getBoundingClientRect();
    const left = Math.min(hover.rect.left, window.innerWidth - width - MARGIN);
    const below = hover.rect.bottom + 4;
    const fits = below + height <= window.innerHeight - MARGIN;
    const top = fits ? below : hover.rect.top - height - 4;
    card.style.left = `${Math.max(MARGIN, left)}px`;
    card.style.top = `${Math.max(MARGIN, top)}px`;
  });

  useEffect(() => {
    const outside = (event: MouseEvent) => {
      if (!cardRef.current?.contains(event.target as Node)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', outside, true);
    window.addEventListener('keydown', escape);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('mousedown', outside, true);
      window.removeEventListener('keydown', escape);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  const startEditing = () => {
    const stored =
      preview?.source === 'request'
        ? workspace.selectedRequest?.variables
        : preview?.source === 'environment'
          ? environment?.variables
          : preview?.source === 'collection'
            ? workspace.selectedCollection?.variables
            : workspace.globals.variables;
    // A secret is never shown; it can only be replaced.
    setDraft(preview && !preview.secret ? storedVariableValue(stored ?? [], name) : '');
    setError(null);
    onEdit();
  };

  const endEditing = () => onEditEnd(cardRef.current?.matches(':hover') ?? false);

  const save = async () => {
    if (saving || (preview?.secret && !draft)) return;
    setSaving(true);
    const problem = await saveVariable(workspace, preview?.source ?? target, name, draft);
    setSaving(false);
    if (problem) setError(problem);
    else endEditing();
  };

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={`Variable ${name}`}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      style={{ width: WIDTH }}
      className="fixed z-[80] overflow-hidden rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] shadow-xl"
    >
      <div className="p-2.5">
        <div className="flex items-center gap-2">
          <span
            className={cn(
              'min-w-0 flex-1 truncate font-mono text-[12px] font-medium',
              preview ? 'text-[var(--htk-signal)]' : 'text-[var(--htk-warn)]',
            )}
          >
            {name}
          </span>
          <span className="max-w-[150px] shrink-0 truncate text-[10px] text-[var(--htk-text-tertiary)]">
            {preview ? preview.scopeLabel : 'Not set'}
          </span>
        </div>
        {editing ? (
          <form
            className="mt-2 space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <input
              autoFocus
              value={draft}
              type={preview?.secret ? 'password' : 'text'}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={preview?.secret ? 'New secret value' : 'Value'}
              aria-label={`Value of ${name}`}
              spellCheck={false}
              className="h-7 w-full rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)]"
            />
            {preview ? null : (
              <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Save to">
                <span className="mr-1 text-[10px] text-[var(--htk-text-tertiary)]">Save to</span>
                {targets.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={target === option.value}
                    onClick={() => setTarget(option.value)}
                    className={cn(
                      'h-6 max-w-[120px] truncate rounded-md border px-1.5 text-[10px] outline-none',
                      target === option.value
                        ? 'border-[var(--htk-signal)] text-[var(--htk-signal)]'
                        : 'border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
                    )}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
            {error ? <div className="text-[11px] text-[var(--htk-danger)]">{error}</div> : null}
            <div className="flex justify-end gap-1.5">
              <Button size="xs" variant="quiet" onClick={endEditing}>
                Cancel
              </Button>
              <Button
                size="xs"
                variant="signal"
                type="submit"
                disabled={saving || (preview?.secret && !draft)}
              >
                {preview ? 'Save' : 'Add variable'}
              </Button>
            </div>
          </form>
        ) : (
          <div className="mt-1.5 flex items-start gap-2">
            <div className="max-h-[76px] min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-all font-mono text-[12px] leading-[18px] text-[var(--htk-text-primary)]">
              {preview ? (
                preview.displayValue || (
                  <span className="text-[var(--htk-text-tertiary)]">Empty</span>
                )
              ) : (
                <span className="font-sans text-[11px] text-[var(--htk-text-secondary)]">
                  This variable has no value yet.
                </span>
              )}
            </div>
            <Button size="xs" onClick={startEditing}>
              {preview ? <Pencil size={10} /> : <Plus size={10} />}
              {preview ? 'Edit' : 'Add'}
            </Button>
          </div>
        )}
      </div>
      {!editing && others.length > 0 ? (
        <div className="border-t border-[var(--htk-hairline)]">
          <div className="px-2.5 pb-1 pt-1.5 text-[10px] text-[var(--htk-text-tertiary)]">
            Use another variable
          </div>
          <div className="max-h-[168px] overflow-auto pb-1">
            {others.map((item) => (
              <button
                key={item.name}
                type="button"
                title={item.scopeLabel}
                onClick={() => {
                  hover.replace(item.name);
                  onClose();
                }}
                className="flex w-full items-center gap-2 px-2.5 py-1 text-left font-mono text-[11px] outline-none hover:bg-[var(--htk-raised)] focus-visible:bg-[var(--htk-raised)]"
              >
                <span className="max-w-[55%] shrink-0 truncate text-[var(--htk-text-primary)]">
                  {item.name}
                </span>
                <span className="min-w-0 flex-1 truncate text-right text-[var(--htk-text-tertiary)]">
                  {item.displayValue}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
