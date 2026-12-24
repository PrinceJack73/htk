import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker';

let configured = false;

export function configureMonaco(): typeof monaco {
  if (configured) return monaco;
  configured = true;
  (self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
    getWorker(_workerId: string, label: string) {
      if (label === 'json') return new jsonWorker();
      if (label === 'css' || label === 'scss' || label === 'less') {
        return new cssWorker();
      }
      if (label === 'html' || label === 'handlebars' || label === 'razor') {
        return new htmlWorker();
      }
      if (label === 'typescript' || label === 'javascript') {
        return new tsWorker();
      }
      return new editorWorker();
    },
  };

  monaco.editor.defineTheme('htk-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6B7280', fontStyle: 'italic' },
      { token: 'string', foreground: 'C8F751' },
      { token: 'number', foreground: 'F5B65C' },
      { token: 'keyword', foreground: '6EA8FE' },
      { token: 'type', foreground: 'C4A5FF' },
      { token: 'delimiter', foreground: '9BA3AF' },
    ],
    colors: {
      'editor.background': '#0A0B0D',
      'editor.foreground': '#E8EAED',
      'editorLineNumber.foreground': '#4B5563',
      'editorLineNumber.activeForeground': '#9BA3AF',
      'editor.lineHighlightBackground': '#171A20',
      'editor.selectionBackground': '#2A3312',
      'editor.inactiveSelectionBackground': '#2A331280',
      'editorCursor.foreground': '#C8F751',
      'editorIndentGuide.background1': '#1F232A',
      'editorIndentGuide.activeBackground1': '#333941',
      'editorWidget.background': '#1C2027',
      'editorWidget.border': '#333941',
      'editorSuggestWidget.background': '#1C2027',
      'editorSuggestWidget.border': '#333941',
      'editorSuggestWidget.selectedBackground': '#2A3312',
      'input.background': '#0A0B0D',
      'input.border': '#333941',
      'focusBorder': '#C8F751',
      'scrollbarSlider.background': '#33394180',
      'scrollbarSlider.hoverBackground': '#333941',
    },
  });

  monaco.editor.defineTheme('htk-light', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '8A93A0', fontStyle: 'italic' },
      { token: 'string', foreground: '4F7A00' },
      { token: 'number', foreground: 'B45309' },
      { token: 'keyword', foreground: '2563EB' },
      { token: 'type', foreground: '7C3AED' },
      { token: 'delimiter', foreground: '5A6270' },
    ],
    colors: {
      'editor.background': '#F7F8FA',
      'editor.foreground': '#10131A',
      'editorLineNumber.foreground': '#A6AEBB',
      'editorLineNumber.activeForeground': '#5A6270',
      'editor.lineHighlightBackground': '#F2F4F7',
      'editor.selectionBackground': '#EDF6D8',
      'editor.inactiveSelectionBackground': '#EDF6D880',
      'editorCursor.foreground': '#4F7A00',
      'editorIndentGuide.background1': '#E9ECF0',
      'editorIndentGuide.activeBackground1': '#C9CFD8',
      'editorWidget.background': '#FFFFFF',
      'editorWidget.border': '#C9CFD8',
      'editorSuggestWidget.background': '#FFFFFF',
      'editorSuggestWidget.border': '#C9CFD8',
      'editorSuggestWidget.selectedBackground': '#EDF6D8',
      'input.background': '#F7F8FA',
      'input.border': '#C9CFD8',
      'focusBorder': '#4F7A00',
    },
  });

  return monaco;
}

export { monaco };
