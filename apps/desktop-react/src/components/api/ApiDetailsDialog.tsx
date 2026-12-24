import { Info } from 'lucide-react';
import type { RequestModel } from '@/lib/api-model';
import { Label, Modal, Tag } from './ui';

function asMap(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function pretty(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function typeLabel(schema: Record<string, any>): string {
  const type = schema['type'];
  if (Array.isArray(type)) return type.join(' | ');
  if (typeof type === 'string') {
    if (type === 'array') {
      const items = asMap(schema['items']);
      return `array<${typeLabel(items)}>`;
    }
    return type;
  }
  if (schema['$ref']) return String(schema['$ref']);
  if (schema['properties']) return 'object';
  if (schema['allOf']) return 'allOf';
  return '';
}

function SchemaView({ schema }: { schema: Record<string, any> }) {
  const properties = asMap(schema['properties']);
  const required = new Set(asList(schema['required']).map(String));
  const keys = Object.keys(properties);
  if (!keys.length) {
    return (
      <pre className="htk-data overflow-auto rounded border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[10.5px] text-[var(--htk-text-secondary)]">
        {pretty(schema)}
      </pre>
    );
  }
  return (
    <div className="overflow-hidden rounded border border-[var(--htk-hairline)]">
      {keys.map((key) => {
        const property = asMap(properties[key]);
        const description = String(property['description'] ?? '');
        return (
          <div
            key={key}
            className="grid grid-cols-[minmax(120px,30%)_1fr] gap-2 border-b border-[var(--htk-hairline)] px-2 py-1.5 text-[11px] last:border-b-0"
          >
            <div className="min-w-0">
              <span className="font-mono text-[var(--htk-info)]">{key}</span>
              {required.has(key) ? (
                <span className="ml-1 font-mono text-[9px] text-[var(--htk-danger)]">*</span>
              ) : null}
            </div>
            <div className="min-w-0">
              <div className="font-mono text-[var(--htk-text-secondary)]">
                {typeLabel(property) || 'value'}
              </div>
              {property['description'] ? (
                <div className="mt-0.5 text-[var(--htk-text-tertiary)]">
                  {String(property['description'])}
                </div>
              ) : null}
              {description && description !== property['description'] ? (
                <div className="mt-0.5 text-[var(--htk-text-tertiary)]">{description}</div>
              ) : null}
              {property['enum'] ? (
                <div className="mt-0.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {asList(property['enum']).map(String).join(' | ')}
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-2">
      <Label className="block text-[11px] text-[var(--htk-text-secondary)]">{title}</Label>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function ContentExamples({ content }: { content: Record<string, any> }) {
  const entries = Object.entries(content);
  if (!entries.length) {
    return (
      <div className="text-[11px] text-[var(--htk-text-tertiary)]">No content documented.</div>
    );
  }
  return (
    <div className="space-y-2">
      {entries.map(([mediaType, rawMedia]) => {
        const media = asMap(rawMedia);
        const schema = asMap(media['schema']);
        const examples = asMap(media['examples']);
        const example = media['example'] ?? Object.values(examples).map((item) => asMap(item)['value']).find((value) => value != null);
        const hasSchema = Object.keys(schema).length > 0;
        return (
          <div
            key={mediaType}
            className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2"
          >
            <div className="mb-1.5 flex items-center gap-2">
              <span className="rounded border border-[var(--htk-hairline)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-text-primary)]">
                {mediaType}
              </span>
              {hasSchema ? (
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {typeLabel(schema)}
                </span>
              ) : null}
            </div>
            {media['description'] ? (
              <div className="mb-1.5 text-[11px] text-[var(--htk-text-secondary)]">
                {String(media['description'])}
              </div>
            ) : null}
            {example != null ? (
              <pre className="htk-data mb-1.5 max-h-[180px] overflow-auto rounded border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[10.5px] text-[var(--htk-text-secondary)]">
                {pretty(example)}
              </pre>
            ) : null}
            {hasSchema ? <SchemaView schema={schema} /> : null}
          </div>
        );
      })}
    </div>
  );
}

export function ApiDetailsDialog({
  request,
  onClose,
}: {
  request: RequestModel;
  onClose: () => void;
}) {
  const docs = request.documentation ?? {};
  const summary = String(docs['summary'] ?? '').trim();
  const description = String(docs['description'] ?? '').trim();
  const operationId = String(docs['operationId'] ?? '').trim();
  const tags = asList(docs['tags']).map(String).filter(Boolean);
  const deprecated = docs['deprecated'] === true;
  const parameters = asList(docs['parameters']).map(asMap);
  const requestBody = asMap(docs['requestBody']);
  const responses = asMap(docs['responses']);
  const security = asList(docs['security']).map(asMap);
  const servers = asList(docs['servers']).map(asMap);
  const externalDocs = asMap(docs['externalDocs']);
  const extensions = Object.entries(docs).filter(([key]) => key.startsWith('x-'));

  return (
    <Modal
      title="API details"
      subtitle={request.name}
      icon={<Info size={16} />}
      onClose={onClose}
      width={900}
      height={760}
    >
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <Tag color="var(--htk-info)">{request.method.toUpperCase()}</Tag>
          {operationId ? <Tag>{operationId}</Tag> : null}
          {tags.map((tag) => (
            <Tag key={tag} color="var(--htk-signal)">
              {tag}
            </Tag>
          ))}
          {deprecated ? <Tag color="var(--htk-warn)">deprecated</Tag> : null}
          {extensions.map(([key, value]) => (
            <Tag key={key}>{`${key}: ${typeof value === 'object' ? pretty(value) : String(value)}`}</Tag>
          ))}
        </div>
        {summary && summary !== request.name.trim() ? (
          <div className="text-[12.5px] font-medium text-[var(--htk-text-primary)]">
            {summary}
          </div>
        ) : null}
        {description ? (
          <Section title="Description">
            <div className="whitespace-pre-wrap text-[12px] leading-[1.5] text-[var(--htk-text-secondary)]">
              {description}
            </div>
          </Section>
        ) : null}
        {parameters.length > 0 ? (
          <Section title="Parameters">
            {parameters.map((parameter, index) => {
              const schema = asMap(parameter['schema']);
              return (
                <div
                  key={`${String(parameter['name'] ?? index)}-${index}`}
                  className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11.5px] text-[var(--htk-text-primary)]">
                      {String(parameter['name'] ?? '')}
                    </span>
                    <Tag>{String(parameter['in'] ?? '')}</Tag>
                    {parameter['required'] === true ? (
                      <Tag color="var(--htk-danger)">required</Tag>
                    ) : null}
                    {typeLabel(schema) ? <Tag>{typeLabel(schema)}</Tag> : null}
                  </div>
                  {parameter['description'] ? (
                    <div className="mt-1 text-[11px] text-[var(--htk-text-secondary)]">
                      {String(parameter['description'])}
                    </div>
                  ) : null}
                  <div className="mt-1 flex flex-wrap gap-3 font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
                    {parameter['example'] != null ? (
                      <span>example: {pretty(parameter['example'])}</span>
                    ) : null}
                    {parameter['schema'] && schema['default'] != null ? (
                      <span>default: {pretty(schema['default'])}</span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </Section>
        ) : null}
        {Object.keys(requestBody).length > 0 ? (
          <Section title="Request body">
            {requestBody['description'] ? (
              <div className="text-[11.5px] text-[var(--htk-text-secondary)]">
                {String(requestBody['description'])}
              </div>
            ) : null}
            {requestBody['required'] === true ? <Tag color="var(--htk-danger)">required</Tag> : null}
            <ContentExamples content={asMap(requestBody['content'])} />
          </Section>
        ) : null}
        {Object.keys(responses).length > 0 ? (
          <Section title="Responses">
            {Object.entries(responses).map(([status, rawResponse]) => {
              const response = asMap(rawResponse);
              const content = asMap(response['content']);
              return (
                <div
                  key={status}
                  className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2"
                >
                  <div className="mb-1 flex items-center gap-2">
                    <Tag
                      color={
                        status.startsWith('2')
                          ? 'var(--htk-signal)'
                          : status.startsWith('4') || status.startsWith('5')
                            ? 'var(--htk-danger)'
                            : 'var(--htk-text-secondary)'
                      }
                    >
                      {status}
                    </Tag>
                    {response['description'] ? (
                      <span className="text-[11.5px] text-[var(--htk-text-secondary)]">
                        {String(response['description'])}
                      </span>
                    ) : null}
                  </div>
                  {Object.keys(content).length > 0 ? (
                    <ContentExamples content={content} />
                  ) : null}
                </div>
              );
            })}
          </Section>
        ) : null}
        {security.length > 0 ? (
          <Section title="Security">
            {security.map((requirement, index) => {
              const names = Object.keys(requirement);
              return (
                <div key={index} className="text-[11.5px] text-[var(--htk-text-secondary)]">
                  {names.length
                    ? names
                        .map((name) => {
                          const scopes = asList(requirement[name]).map(String);
                          return scopes.length ? `${name} (${scopes.join(', ')})` : name;
                        })
                        .join(' + ')
                    : 'No auth'}
                </div>
              );
            })}
          </Section>
        ) : null}
        {servers.length > 0 ? (
          <Section title="Servers">
            {servers.map((server, index) => (
              <div key={index} className="text-[11.5px] text-[var(--htk-text-secondary)]">
                <span className="font-mono">{String(server['url'] ?? '')}</span>
                {server['description'] ? ` — ${String(server['description'])}` : ''}
              </div>
            ))}
          </Section>
        ) : null}
        {Object.keys(externalDocs).length > 0 ? (
          <Section title="External docs">
            {externalDocs['url'] ? (
              <button
                type="button"
                onClick={() => void window.htk.app?.openExternal(String(externalDocs['url']))}
                className="text-left text-[11.5px] text-[var(--htk-info)] underline"
              >
                {String(externalDocs['description'] || externalDocs['url'])}
              </button>
            ) : null}
          </Section>
        ) : null}
        {Object.keys(docs).length === 0 ? (
          <div className="text-[12px] text-[var(--htk-text-tertiary)]">
            This request has no captured OpenAPI documentation.
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
