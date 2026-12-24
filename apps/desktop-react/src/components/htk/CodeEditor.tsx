import { useEffect, useRef } from 'react';
import { useTheme } from 'next-themes';
import { configureMonaco, monaco } from '@/lib/monaco-env';
import { cn } from '@/lib/utils';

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

  return (
    <div
      ref={hostRef}
      className={cn('h-full min-h-0 w-full overflow-hidden', className)}
    />
  );
}
