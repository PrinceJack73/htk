import { useEffect, useMemo, useState } from 'react';
import { Braces } from 'lucide-react';
import { decodeGrpcBody, detectBodyKind } from '@/lib/body-content';
import {
  decodeProtoToString,
  parseProtoSchema,
  protoMessageNames,
  protoShortName,
  type ProtoSchema,
} from '@/lib/capture-proto';
import { decodeBase64 } from '@/lib/format';
import {
  ActionButton,
  CaptureDialog,
  InlineError,
  InlineNote,
  SectionLabel,
  inputClass,
} from './ui';
import { SelectMenu } from '@/components/htk/SelectMenu';

export function ProtoSchemaDialog({
  initialSource = '',
  initialMessage = '',
  responseBase64,
  responseContentType = '',
  onApply,
  onClose,
}: {
  initialSource?: string;
  initialMessage?: string;
  responseBase64?: string | null;
  responseContentType?: string;
  onApply: (source: string, message: string) => Promise<void> | void;
  onClose: () => void;
}) {
  const [source, setSource] = useState(initialSource);
  const [schema, setSchema] = useState<ProtoSchema | null>(null);
  const [message, setMessage] = useState(initialMessage);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const parse = (text: string) => {
    setError(null);
    try {
      const parsed = parseProtoSchema(text);
      const names = protoMessageNames(parsed);
      setSchema(parsed);
      setMessage((current) =>
        current && names.includes(current) ? current : names[0] ?? '',
      );
    } catch (err) {
      setSchema(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (initialSource.trim()) parse(initialSource);
    // Parse the persisted schema once when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const names = useMemo(() => (schema ? protoMessageNames(schema) : []), [schema]);

  const transcript = useMemo(() => {
    if (!schema || !message || !responseBase64) return null;
    try {
      const bytes = decodeBase64(responseBase64);
      const kind = detectBodyKind(responseContentType, bytes);
      if (kind !== 'protobuf' && kind !== 'grpc') {
        return { text: '', error: `Selected response is ${kind}, not protobuf/gRPC.` };
      }
      let payload = bytes;
      if (kind === 'grpc') {
        const decodedGrpc = decodeGrpcBody(responseContentType, bytes);
        if (decodedGrpc.messages.length === 0) {
          return { text: '', error: 'No complete gRPC messages in the response.' };
        }
        payload = decodedGrpc.messages[0].payload;
      }
      const text = decodeProtoToString(schema, message, payload);
      return { text: text || `(empty ${protoShortName(schema, message)})`, error: null };
    } catch (err) {
      return { text: '', error: err instanceof Error ? err.message : String(err) };
    }
  }, [schema, message, responseBase64, responseContentType]);

  const loadFile = async () => {
    setError(null);
    try {
      const picked = await window.htk.dialogs.openFile([{ name: 'Proto file', extensions: ['proto'] }]);
      if (!picked) return;
      const text = new TextDecoder('utf-8').decode(decodeBase64(picked.base64));
      setSource(text);
      parse(text);
    } catch (err) {
      setError(`Could not open file: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const apply = async () => {
    if (!schema) return;
    setBusy(true);
    setApplyError(null);
    try {
      await onApply(source, message);
      onClose();
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <CaptureDialog
      title="Proto schema"
      subtitle="Paste or open a .proto file to decode protobuf wire fields and gRPC messages with field names and types. Live gRPC reflection is not included in the React preview."
      icon={<Braces size={16} />}
      onClose={onClose}
      className="w-[900px]"
      footer={
        <div className="flex w-full items-center gap-2">
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {schema
              ? `${schema.userMessages.length} message${schema.userMessages.length === 1 ? '' : 's'} parsed`
              : 'No schema parsed yet'}
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            <ActionButton onClick={onClose} disabled={busy}>
              Cancel
            </ActionButton>
            <ActionButton kind="signal" onClick={() => void apply()} disabled={!schema || busy}>
              {busy ? 'Saving…' : 'Use schema'}
            </ActionButton>
          </div>
        </div>
      }
    >
      <div className="grid min-h-0 grid-cols-[1fr_320px] gap-3 p-4">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center gap-2">
            <SectionLabel>.proto source</SectionLabel>
            <div className="ml-auto flex items-center gap-1.5">
              <ActionButton onClick={() => void loadFile()}>Open file…</ActionButton>
              <ActionButton
                kind="outline"
                onClick={() => {
                  if (!source.trim()) {
                    setError('Paste a .proto file or open one from disk.');
                    return;
                  }
                  parse(source);
                }}
              >
                Parse
              </ActionButton>
            </div>
          </div>
          <textarea
            value={source}
            onChange={(event) => setSource(event.target.value)}
            spellCheck={false}
            placeholder={'syntax = "proto3";\nmessage User {\n  string name = 1;\n  int64 id = 2;\n}'}
            className="h-[260px] w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 font-mono text-[11px] leading-4 text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
          />
          {error ? <InlineError>{error}</InlineError> : null}
          {applyError ? <InlineError>{applyError}</InlineError> : null}
          {schema ? (
            <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2">
              <div className="mb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Root message
              </div>
              <SelectMenu
                ariaLabel="Root message"
                value={message}
                onChange={setMessage}
                options={names.map((name) => ({ value: name, label: name }))}
                className={inputClass}
                itemClassName="font-mono text-[11px]"
              />
            </div>
          ) : null}
        </div>
        <div className="flex min-h-0 min-w-0 flex-col gap-2">
          <SectionLabel>Decode preview</SectionLabel>
          <div className="min-h-[300px] flex-1 overflow-auto rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
            {!responseBase64 ? (
              <InlineNote>
                No response body loaded for the selected exchange. The schema is still saved and can be
                used from the Body tab.
              </InlineNote>
            ) : !schema || !message ? (
              <InlineNote>Parse a schema to preview the selected response.</InlineNote>
            ) : transcript?.error ? (
              <InlineNote tone="warn">{transcript.error}</InlineNote>
            ) : (
              <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
                {transcript?.text ?? ''}
              </pre>
            )}
          </div>
        </div>
      </div>
    </CaptureDialog>
  );
}
