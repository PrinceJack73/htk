import {
  cloneElement,
  isValidElement,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type Ref,
} from 'react';
import {
  Copy,
  ClipboardPaste,
  Redo2,
  Scissors,
  TextCursorInput,
  Trash2,
  Undo2,
} from 'lucide-react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@/components/motion/context-menu';
import { assignRef } from '@/lib/merge-refs';
import { cn } from '@/lib/utils';

type EditableInput = HTMLInputElement | HTMLTextAreaElement;

interface EditableChildProps {
  ref?: Ref<EditableInput>;
  onContextMenu?: (event: ReactMouseEvent<EditableInput>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<EditableInput>) => void;
}

const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const mod = isMac ? '⌘' : 'Ctrl+';
const shift = isMac ? '⇧' : 'Shift+';

/** BeUI context menu for a controlled text input or textarea. */
export function InputContextMenu({
  children,
  menuClassName,
}: {
  children: ReactElement;
  menuClassName?: string;
}) {
  const inputRef = useRef<EditableInput | null>(null);
  const selectionRef = useRef<{ start: number; end: number } | null>(null);
  const [hasSelection, setHasSelection] = useState(false);

  const captureSelection = (input: EditableInput) => {
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? start;
    selectionRef.current = { start, end };
    setHasSelection(end > start);
  };

  const readSelection = () => {
    const input = inputRef.current;
    if (!input) return null;
    const length = input.value.length;
    const start = Math.min(
      Math.max(0, selectionRef.current?.start ?? input.selectionStart ?? 0),
      length,
    );
    const end = Math.min(
      Math.max(start, selectionRef.current?.end ?? input.selectionEnd ?? start),
      length,
    );
    return { input, start, end, value: input.value };
  };

  const focusSelection = (input: EditableInput, start: number, end: number) => {
    input.focus();
    input.setSelectionRange(start, end);
    selectionRef.current = { start, end };
    setHasSelection(end > start);
  };

  const replaceRange = (
    input: EditableInput,
    start: number,
    end: number,
    text: string,
  ) => {
    const next = `${input.value.slice(0, start)}${text}${input.value.slice(end)}`;
    const proto =
      input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    setter?.call(input, next);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const caret = start + text.length;
    selectionRef.current = { start: caret, end: caret };
    setHasSelection(false);
    window.requestAnimationFrame(() => {
      if (inputRef.current !== input) return;
      input.focus();
      input.setSelectionRange(caret, caret);
    });
  };

  const copySelection = async (cut: boolean) => {
    const selection = readSelection();
    if (!selection || selection.end <= selection.start) return;
    const { input, start, end, value } = selection;
    const selected = value.slice(start, end);
    try {
      await navigator.clipboard.writeText(selected);
    } catch {
      focusSelection(input, start, end);
      document.execCommand('copy');
    }
    if (cut) replaceRange(input, start, end, '');
    else focusSelection(input, start, end);
  };

  const pasteSelection = async () => {
    const selection = readSelection();
    if (!selection) return;
    const { input, start, end } = selection;
    try {
      const text = await navigator.clipboard.readText();
      replaceRange(input, start, end, text);
    } catch {
      focusSelection(input, start, end);
      document.execCommand('paste');
    }
  };

  const deleteSelection = () => {
    const selection = readSelection();
    if (!selection || selection.end <= selection.start) return;
    replaceRange(selection.input, selection.start, selection.end, '');
  };

  const selectAll = () => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
    selectionRef.current = { start: 0, end: input.value.length };
    setHasSelection(input.value.length > 0);
  };

  const history = (command: 'undo' | 'redo') => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    document.execCommand(command);
  };

  const childProps = isValidElement(children)
    ? (children.props as EditableChildProps)
    : null;
  const childRef = childProps?.ref;
  const trigger =
    childProps && isValidElement(children)
      ? cloneElement(children as ReactElement<EditableChildProps>, {
          ref: (node: EditableInput | null) => {
            inputRef.current = node;
            assignRef(childRef, node);
          },
          onContextMenu: (event: ReactMouseEvent<EditableInput>) => {
            childProps.onContextMenu?.(event);
            captureSelection(event.currentTarget);
          },
          onKeyDown: (event: ReactKeyboardEvent<EditableInput>) => {
            childProps.onKeyDown?.(event);
            if (
              event.key === 'ContextMenu' ||
              (event.shiftKey && event.key === 'F10')
            ) {
              captureSelection(event.currentTarget);
            }
          },
        })
      : children;

  return (
    <ContextMenu>
      <ContextMenuTrigger>{trigger as ReactElement<any>}</ContextMenuTrigger>
      <ContextMenuContent className={cn('w-[196px]', menuClassName)}>
        <ContextMenuItem
          className="text-[12px]"
          textValue="Undo"
          onSelect={() => history('undo')}
        >
          <Undo2 size={12} /> Undo
          <ContextMenuShortcut>{mod}Z</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem
          className="text-[12px]"
          textValue="Redo"
          onSelect={() => history('redo')}
        >
          <Redo2 size={12} /> Redo
          <ContextMenuShortcut>
            {shift}
            {mod}Z
          </ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          className="text-[12px]"
          textValue="Cut"
          disabled={!hasSelection}
          onSelect={() => void copySelection(true)}
        >
          <Scissors size={12} /> Cut
          <ContextMenuShortcut>{mod}X</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem
          className="text-[12px]"
          textValue="Copy"
          disabled={!hasSelection}
          onSelect={() => void copySelection(false)}
        >
          <Copy size={12} /> Copy
          <ContextMenuShortcut>{mod}C</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem
          className="text-[12px]"
          textValue="Paste"
          onSelect={() => void pasteSelection()}
        >
          <ClipboardPaste size={12} /> Paste
          <ContextMenuShortcut>{mod}V</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem
          className="text-[12px]"
          textValue="Delete"
          disabled={!hasSelection}
          onSelect={deleteSelection}
        >
          <Trash2 size={12} /> Delete
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          className="text-[12px]"
          textValue="Select all"
          onSelect={selectAll}
        >
          <TextCursorInput size={12} /> Select all
          <ContextMenuShortcut>{mod}A</ContextMenuShortcut>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
