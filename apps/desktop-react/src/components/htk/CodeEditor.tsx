import { useContext, useEffect, useRef } from 'react';
import { useTheme } from 'next-themes';
import { configureMonaco, monaco } from '@/lib/monaco-env';
import { variableTokens } from '@/lib/api/variables';
import { cn } from '@/lib/utils';
import { VariableContext } from './VariableInput';

export interface CodeEditorProps {
  value: string;
  language?: string;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  className?: string;
  ariaLabel?: string;
  onKeyDown?: (event: KeyboardEvent) => void;
}

/**
 * Bundled Monaco editor wired to the Obsidian & Signal palette. The editor
 * loads offline from the Vite bundle and follows the app theme (dark/light).
 */
export function CodeEditor({
  value,
  language = 'plaintext',
  onChange,
  readOnly = false,
  className,
  ariaLabel,
  onKeyDown,
}: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const onChangeRef = useRef(onChange);
  const onKeyDownRef = useRef(onKeyDown);
  onChangeRef.current = onChange;
  onKeyDownRef.current = onKeyDown;
  const context = useContext(VariableContext);
  const variables = readOnly ? null : context;
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme !== 'light';

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const m = configureMonaco();
    const editor = m.editor.create(host, {
      value,
      language,
      theme: dark ? 'htk-dark' : 'htk-light',
      readOnly,
      automaticLayout: true,
      fontFamily: '"JetBrainsMono", ui-monospace, monospace',
      fontSize: 13,
      lineHeight: 19,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      smoothScrolling: false,
      cursorBlinking: 'smooth',
      renderLineHighlight: 'line',
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      glyphMargin: false,
      folding: true,
      lineNumbersMinChars: 3,
      padding: { top: 8, bottom: 8 },
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
      wordWrap: 'off',
      tabSize: 2,
      ariaLabel,
    });
    editorRef.current = editor;
    const subscription = editor.onDidChangeModelContent(() => {
      onChangeRef.current?.(editor.getValue());
    });
    const keyDisposable = editor.onKeyDown((event) => {
      if (!onKeyDownRef.current) return;
      onKeyDownRef.current(event.browserEvent);
    });
    return () => {
      subscription.dispose();
      keyDisposable.dispose();
      editor.dispose();
      editorRef.current = null;
    };
    // The editor instance is intentionally created once per mount; value and
    // language updates are handled by the effects below without recreating it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const model = editor.getModel();
    if (model && model.getLanguageId() !== language) {
      monaco.editor.setModelLanguage(model, language);
    }
  }, [language]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (editor.getValue() !== value) editor.setValue(value);
  }, [value]);

  useEffect(() => {
    const editor = editorRef.current;
    if (editor) monaco.editor.setTheme(dark ? 'htk-dark' : 'htk-light');
  }, [dark]);

  useEffect(() => {
    const editor = editorRef.current;
    if (editor) editor.updateOptions({ readOnly });
  }, [readOnly]);

  // Colours `{{name}}` and shows the variable card on hover.
  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || !variables) return;
    const marks = editor.createDecorationsCollection();
    const rangeOf = (token: { start: number; end: number }) =>
      monaco.Range.fromPositions(model.getPositionAt(token.start), model.getPositionAt(token.end));
    let found = { version: -1, tokens: variableTokens('') };
    const tokens = () => {
      const version = model.getVersionId();
      if (found.version !== version) found = { version, tokens: variableTokens(model.getValue()) };
      return found.tokens;
    };
    const paint = () =>
      marks.set(
        tokens().map((token) => ({
          range: rangeOf(token),
          options: {
            inlineClassName: variables.isDefined(token.name)
              ? 'htk-variable-set'
              : 'htk-variable-unset',
          },
        })),
      );
    paint();
    let hovered = '';
    const leave = () => {
      if (hovered) variables.leave();
      hovered = '';
    };
    const disposables = [
      editor.onDidChangeModelContent(paint),
      editor.onMouseDown(() => {
        hovered = '';
        variables.hide();
      }),
      editor.onDidScrollChange(leave),
      editor.onMouseLeave(leave),
      editor.onMouseMove((event) => {
        const position =
          event.target.type === monaco.editor.MouseTargetType.CONTENT_TEXT
            ? event.target.position
            : null;
        const offset = position ? model.getOffsetAt(position) : -1;
        const token = tokens().find((item) => offset >= item.start && offset <= item.end);
        const host = hostRef.current;
        const start = token && editor.getScrolledVisiblePosition(rangeOf(token).getStartPosition());
        if (!token || !host || !start) {
          leave();
          return;
        }
        const id = `${token.start}:${token.name}`;
        if (hovered === id) return;
        hovered = id;
        const box = host.getBoundingClientRect();
        const top = box.top + start.top;
        variables.show({
          name: token.name,
          rect: { left: Math.max(box.left, box.left + start.left), top, bottom: top + start.height },
          replace: (name) => {
            editor.pushUndoStop();
            editor.executeEdits('variable', [{ range: rangeOf(token), text: `{{${name}}}` }]);
            editor.pushUndoStop();
            editor.focus();
          },
        });
      }),
    ];
    return () => {
      for (const disposable of disposables) disposable.dispose();
      marks.clear();
    };
  }, [variables]);

  return (
    <div
      ref={hostRef}
      className={cn('h-full min-h-0 w-full overflow-hidden', className)}
    />
  );
}
