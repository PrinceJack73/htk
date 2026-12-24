import { useCallback, useEffect, useMemo, useState } from 'react';
import { Braces, FolderOpen, Save } from 'lucide-react';
import {
  ProtoSchemaError,
  parseProtoSchema,
  type ParsedProtoSchema,
  type ProtoMessage,
} from '@/lib/share';
import {
  ProtoSchemaStore,
  bridgeStorage,
  describeError,
  type SavedProtoSchema,
} from '@/lib/stores';
import { base64ToUtf8 } from '@/lib/team-bundle';
import {
  DialogButton,
  DialogShell,
  StatusLine,
  dialogInputClass,
  dialogLabelClass,
  dialogTextareaClass,
} from './DialogShell';
import { cn } from '@/lib/utils';

export interface ProtoSchemaDialogProps {
  open?: boolean;
  onClose: () => void;
  initialSource?: string;
  onSchemaLoaded?: (schema: ParsedProtoSchema, source: string, sourceName: string) => void;
  store?: ProtoSchemaStore;
}

export function ProtoSchemaDialog({
  open = true,
  onClose,
  initialSource = '',
  onSchemaLoaded,
  store,
}: ProtoSchemaDialogProps) {
  const schemaStore = useMemo(
    () => store ?? new ProtoSchemaStore(bridgeStorage()),
    [store],
  );
  const [source, setSource] = useState(initialSource);
  const [sourceName, setSourceName] = useState('pasted.proto');
  const [schema, setSchema] = useState<ParsedProtoSchema | null>(null);
  const [selectedMessage, setSelectedMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedProtoSchema[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadSaved = useCallback(async () => {
    try {
      setSaved(await schemaStore.load());
    } catch {
      setSaved([]);
    }
  }, [schemaStore]);

  useEffect(() => {
    void loadSaved();
  }, [loadSaved]);

  const parse = useCallback(
    (text: string, name: string) => {
      setError(null);
      setStatus(null);
      setBusy(true);
      try {
        const parsed = parseProtoSchema(text);
        setSchema(parsed);
        setSourceName(name);
        setSelectedMessage((current) =>
          current && parsed.messages.some((message) => message.fullName === current)
            ? current
            : (parsed.messages[0]?.fullName ?? null),
        );
        onSchemaLoaded?.(parsed, text, name);
        setStatus(
          `Parsed ${parsed.messages.length} message${parsed.messages.length === 1 ? '' : 's'}, ${parsed.services.length} service${parsed.services.length === 1 ? '' : 's'}.`,
        );
      } catch (err) {
        setSchema(null);
        setError(
          err instanceof ProtoSchemaError
            ? err.message
            : `Could not parse .proto: ${describeError(err)}`,
        );
      } finally {
        setBusy(false);
      }
    },
    [onSchemaLoaded],
  );

  useEffect(() => {
    if (initialSource.trim()) {
      setSource(initialSource);
      parse(initialSource, 'initial.proto');
    }
    // Only run for the initial prop value; later edits are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickFile = async () => {
    const dialogs = typeof window !== 'undefined' ? window.htk?.dialogs : undefined;
    if (!dialogs?.openFile) {
      setError('File picking is unavailable. Paste the .proto file instead.');
      return;
    }
    try {
      const file = await dialogs.openFile([
        { name: 'Protocol Buffers', extensions: ['proto', 'txt'] },
      ]);
      if (!file) return;
      const text = base64ToUtf8(file.base64);
      setSource(text);
      setSourceName(file.name || 'schema.proto');
      setError(null);
      setStatus(null);
    } catch (err) {
      setError(`Could not open .proto file: ${describeError(err)}`);
    }
  };

  const saveSchema = async () => {
    if (!schema || !source.trim()) return;
    try {
      const name = sourceName.replace(/\.proto$/i, '') || 'schema';
      setSaved(await schemaStore.save(name, source));
      setStatus(`Saved schema "${name}" to ~/.htk/proto_schemas.json.`);
    } catch (err) {
      setError(`Could not save schema: ${describeError(err)}`);
    }
  };

  const loadSavedSchema = (entry: SavedProtoSchema) => {
    setSource(entry.source);
    setSourceName(`${entry.name}.proto`);
    parse(entry.source, `${entry.name}.proto`);
  };

  const currentMessage: ProtoMessage | null = useMemo(
    () => schema?.messages.find((message) => message.fullName === selectedMessage) ?? null,
    [schema, selectedMessage],
  );

  return (
    <DialogShell
      open={open}
      title="Protobuf schema"
      subtitle={
        schema
          ? `${schema.package || '(no package)'} · ${schema.messages.length} messages · ${schema.services.length} services`
          : 'Paste or load a .proto file'
      }
      icon={<Braces size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[920px]"
      footer={
        <>
          <DialogButton
            variant="signal"
            disabled={busy}
            onClick={() => parse(source, sourceName)}
          >
            {busy ? 'Parsing…' : 'Parse schema'}
          </DialogButton>
          <DialogButton onClick={() => void pickFile()}>
            <FolderOpen size={12} /> Load .proto file
          </DialogButton>
          <DialogButton
            variant="quiet"
            disabled={!schema || !source.trim()}
            onClick={() => void saveSchema()}
          >
            <Save size={12} /> Save schema
          </DialogButton>
          <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            ~/.htk/proto_schemas.json
          </span>
        </>
      }
    >
      <div className="grid gap-3 lg:grid-cols-[1fr_280px]">
        <div className="space-y-2">
          <label className="block">
            <span className={dialogLabelClass}>Source name</span>
            <input
              value={sourceName}
              onChange={(event) => setSourceName(event.target.value)}
              className={dialogInputClass}
              placeholder="schema.proto"
            />
          </label>
          <label className="block">
            <span className={dialogLabelClass}>.proto source</span>
            <textarea
              value={source}
              onChange={(event) => {
                setSource(event.target.value);
                setError(null);
                setStatus(null);
              }}
              rows={12}
              spellCheck={false}
              placeholder={'syntax = "proto3";\npackage example;\n\nmessage Item {\n  string id = 1;\n}'}
              className={dialogTextareaClass}
            />
          </label>
          {error ? <StatusLine tone="danger">{error}</StatusLine> : null}
          {status ? <StatusLine tone="success">{status}</StatusLine> : null}
        </div>

        <aside className="space-y-3">
          {saved.length > 0 ? (
            <div className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
              <div className="border-b border-[var(--htk-hairline)] px-2.5 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Saved schemas
              </div>
              <div className="max-h-[140px] divide-y divide-[var(--htk-hairline)] overflow-auto">
                {saved.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => loadSavedSchema(entry)}
                    className="block w-full px-2.5 py-1.5 text-left text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
                  >
                    <div className="truncate font-medium">{entry.name}.proto</div>
                    <div className="font-mono text-[9px] text-[var(--htk-text-tertiary)]">
                      {new Date(entry.updatedAtUnixMs).toLocaleString()}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
            <div className="border-b border-[var(--htk-hairline)] px-2.5 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              Messages {schema ? `(${schema.messages.length})` : ''}
            </div>
            <div className="max-h-[200px] divide-y divide-[var(--htk-hairline)] overflow-auto">
              {schema?.messages.length ? (
                schema.messages.map((message) => (
                  <button
                    key={message.fullName}
                    type="button"
                    onClick={() => setSelectedMessage(message.fullName)}
                    className={cn(
                      'block w-full px-2.5 py-1.5 text-left font-mono text-[11px] outline-none',
                      selectedMessage === message.fullName
                        ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                        : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
                    )}
                  >
                    <div className="truncate">{message.fullName}</div>
                    <div className="text-[9px] text-[var(--htk-text-tertiary)]">
                      {message.fields.length} field{message.fields.length === 1 ? '' : 's'}
                    </div>
                  </button>
                ))
              ) : (
                <div className="px-2.5 py-3 text-[11px] text-[var(--htk-text-tertiary)]">
                  No schema loaded.
                </div>
              )}
            </div>
          </div>

          {schema && schema.services.length > 0 ? (
            <div className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
              <div className="border-b border-[var(--htk-hairline)] px-2.5 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Services ({schema.services.length})
              </div>
              <div className="max-h-[180px] overflow-auto p-2.5">
                {schema.services.map((service) => (
                  <div key={service.fullName} className="mb-2 last:mb-0">
                    <div className="font-mono text-[11px] font-medium text-[var(--htk-text-primary)]">
                      {service.fullName}
                    </div>
                    {service.rpcs.map((rpc) => (
                      <div
                        key={rpc.name}
                        className="mt-1 font-mono text-[10px] leading-4 text-[var(--htk-text-secondary)]"
                      >
                        rpc {rpc.name}({rpc.clientStreaming ? 'stream ' : ''}
                        {rpc.input}) returns ({rpc.serverStreaming ? 'stream ' : ''}
                        {rpc.output})
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </aside>
      </div>

      {currentMessage ? (
        <div className="mt-3 rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
          <div className="flex items-center justify-between border-b border-[var(--htk-hairline)] px-3 py-2">
            <span className="font-mono text-[12px] font-medium text-[var(--htk-text-primary)]">
              {currentMessage.fullName}
            </span>
            <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              package {schema?.package || '—'}
            </span>
          </div>
          <div className="divide-y divide-[var(--htk-hairline)]">
            {currentMessage.fields.length === 0 ? (
              <div className="px-3 py-2 text-[11px] text-[var(--htk-text-tertiary)]">
                No fields parsed.
              </div>
            ) : (
              currentMessage.fields.map((field) => (
                <div
                  key={`${field.number}-${field.name}`}
                  className="grid grid-cols-[64px_110px_1fr] gap-2 px-3 py-1.5 font-mono text-[11px]"
                >
                  <span className="text-[var(--htk-text-tertiary)]">{field.label}</span>
                  <span className="break-all text-[var(--htk-info)]">{field.type}</span>
                  <span className="text-[var(--htk-text-primary)]">
                    {field.name} <span className="text-[var(--htk-text-tertiary)]">= {field.number}</span>
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}

      {schema && schema.enums.length > 0 ? (
        <div className="mt-3 rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
          <div className="border-b border-[var(--htk-hairline)] px-3 py-2 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Enums ({schema.enums.length})
          </div>
          <div className="grid gap-2 p-3 sm:grid-cols-2">
            {schema.enums.map((item) => (
              <div key={item.fullName}>
                <div className="font-mono text-[11px] font-medium text-[var(--htk-text-primary)]">
                  {item.fullName}
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-[var(--htk-text-secondary)]">
                  {item.values.map((value) => `${value.name}=${value.number}`).join(', ')}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </DialogShell>
  );
}
