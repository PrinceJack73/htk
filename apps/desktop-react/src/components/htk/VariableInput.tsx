import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  type ComponentPropsWithRef,
} from 'react';
import { variableTokens, type VariableToken } from '@/lib/api/variables';
import { mergeRefs } from '@/lib/merge-refs';

export interface VariableHover {
  name: string;
  /** Where the token is on screen. */
  rect: { left: number; top: number; bottom: number };
  /** Replaces the hovered token with another variable. */
  replace: (name: string) => void;
}

export interface VariableHighlighter {
  isDefined: (name: string) => boolean;
  show: (hover: VariableHover) => void;
  /** The pointer left the token; the card stays if the pointer enters it. */
  leave: () => void;
  /** The text changed or was clicked. */
  hide: () => void;
}

/** Null where `{{name}}` has no meaning, such as in scripts. */
export const VariableContext = createContext<VariableHighlighter | null>(null);

const ONLY_A_VARIABLE = /^\s*\{\{[^{}]+\}\}\s*$/;

let measuring: CanvasRenderingContext2D | null = null;

/** Where each token starts and ends, in pixels from the start of the text. */
function measureTokens(input: HTMLInputElement, tokens: VariableToken[]) {
  measuring ??= document.createElement('canvas').getContext('2d');
  if (!measuring) return [];
  const style = getComputedStyle(input);
  measuring.font = style.font;
  measuring.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing;
  const text = input.value;
  const widthTo = (end: number) => measuring!.measureText(text.slice(0, end)).width;
  return tokens.map((token) => ({
    token,
    left: widthTo(token.start),
    right: widthTo(token.end),
  }));
}

/** Replaces part of the text as if it were typed, so undo works. */
function replaceRange(input: HTMLInputElement, start: number, end: number, text: string) {
  input.focus();
  input.setSelectionRange(start, end);
  document.execCommand('insertText', false, text);
}

/**
 * A text input that colours `{{name}}` by whether the variable is set and
 * shows the variable card on hover. Outside a VariableContext, or with no
 * variables in the text, it is a plain input.
 */
export function VariableInput({
  ref,
  type,
  onMouseMove,
  onMouseLeave,
  onMouseDown,
  onScroll,
  ...props
}: ComponentPropsWithRef<'input'>) {
  const variables = useContext(VariableContext);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const hovered = useRef('');
  const value = String(props.value ?? '');
  // The name of a variable is not the secret, so it needn't be masked.
  const revealed = type === 'password' && variables !== null && ONLY_A_VARIABLE.test(value);
  const shownType = revealed ? 'text' : type;
  const active = variables !== null && shownType !== 'password' && value.includes('{{');

  // The text is painted by a gradient clipped to it, so the browser's own
  // caret, selection, scrolling and undo keep working.
  const paint = () => {
    const input = inputRef.current;
    if (!input) return;
    const spans = active ? measureTokens(input, variableTokens(input.value)) : [];
    if (spans.length === 0) {
      input.style.removeProperty('background-image');
      input.style.removeProperty('background-clip');
      input.style.removeProperty('-webkit-text-fill-color');
      return;
    }
    const offset = parseFloat(getComputedStyle(input).paddingLeft) - input.scrollLeft;
    const stops: string[] = [];
    let from = '0px';
    for (const { token, left, right } of spans) {
      const color = variables?.isDefined(token.name) ? 'var(--htk-signal)' : 'var(--htk-warn)';
      const start = `${offset + left}px`;
      const end = `${offset + right}px`;
      stops.push(`currentColor ${from} ${start}`, `${color} ${start} ${end}`);
      from = end;
    }
    stops.push(`currentColor ${from}`);
    input.style.backgroundImage = `linear-gradient(to right, ${stops.join(', ')}), none`;
    input.style.backgroundClip = 'text, border-box';
    input.style.setProperty('-webkit-text-fill-color', 'transparent');
  };

  useLayoutEffect(paint);
  useEffect(() => {
    // The first paint may have measured a fallback font.
    void document.fonts?.ready.then(paint);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Changing the type while typing moves the caret to the start.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || input !== document.activeElement || type !== 'password') return;
    if (input.selectionEnd === 0) input.setSelectionRange(input.value.length, input.value.length);
  }, [shownType, type]);

  const leave = () => {
    if (!hovered.current) return;
    hovered.current = '';
    variables?.leave();
  };

  return (
    <input
      {...props}
      type={shownType}
      ref={mergeRefs(inputRef, ref)}
      onScroll={(event) => {
        paint();
        onScroll?.(event);
      }}
      onMouseDown={(event) => {
        hovered.current = '';
        variables?.hide();
        onMouseDown?.(event);
      }}
      onMouseLeave={(event) => {
        leave();
        onMouseLeave?.(event);
      }}
      onMouseMove={(event) => {
        onMouseMove?.(event);
        const input = event.currentTarget;
        if (!active || !variables || event.buttons !== 0) return;
        const box = input.getBoundingClientRect();
        const origin =
          box.left +
          input.clientLeft +
          parseFloat(getComputedStyle(input).paddingLeft) -
          input.scrollLeft;
        const x = event.clientX - origin;
        const hit = measureTokens(input, variableTokens(input.value)).find(
          (span) => x >= span.left && x <= span.right,
        );
        if (!hit) {
          leave();
          return;
        }
        const id = `${hit.token.start}:${hit.token.name}`;
        if (hovered.current === id) return;
        hovered.current = id;
        variables.show({
          name: hit.token.name,
          rect: { left: Math.max(box.left, origin + hit.left), top: box.top, bottom: box.bottom },
          replace: (name) => {
            replaceRange(input, hit.token.start, hit.token.end, `{{${name}}}`);
          },
        });
      }}
    />
  );
}
