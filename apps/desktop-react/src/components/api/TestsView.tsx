import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Plus,
  Trash2,
  XCircle,
} from 'lucide-react';
import { newId } from '@/lib/api-model';
import {
  API_ASSERTION_OPERATOR_LABELS,
  API_ASSERTION_TYPES,
  API_ASSERTION_TYPE_LABELS,
  assertionDisplayName,
  assertionOperators,
  apiExtractionErrors,
  buildResponseTimeAssertion,
  buildStatusAssertion,
  type ApiAssertionModel,
  type ApiAssertionOperator,
  type ApiAssertionType,
  type ApiExtractionModel,
  type ApiExtractionResult,
  type ApiExtractionSource,
  type ApiTestResult,
} from '@/lib/api/assertions';
import { cn } from '@/lib/utils';
import { Button, IconButton, Input, Label, Select } from './ui';
import { Switch } from '@/components/motion/switch';

function SummaryChip({
  passed,
  failed,
  hasResults,
}: {
  passed: number;
  failed: number;
  hasResults: boolean;
}) {
  if (!hasResults) {
    return (
      <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
        no results yet
      </span>
    );
  }
  return (
    <span
      className="rounded border px-1.5 py-0.5 font-mono text-[10px]"
      style={{
        color: failed > 0 ? 'var(--htk-danger)' : 'var(--htk-signal)',
        borderColor:
          failed > 0
            ? 'color-mix(in srgb, var(--htk-danger) 35%, transparent)'
            : 'color-mix(in srgb, var(--htk-signal) 35%, transparent)',
        backgroundColor:
          failed > 0
            ? 'color-mix(in srgb, var(--htk-danger) 10%, transparent)'
            : 'color-mix(in srgb, var(--htk-signal) 10%, transparent)',
      }}
    >
      {passed} passed · {failed} failed
    </span>
  );
}

function defaultExpected(type: ApiAssertionType): string {
  if (type === 'status') return '200';
  if (type === 'duration') return '1000';
  if (type === 'contentType') return 'application/json';
  return '';
}

function AssertionRow({
  index,
  assertion,
  result,
  enabled,
  onChange,
  onRemove,
}: {
  index: number;
  assertion: ApiAssertionModel;
  result: ApiTestResult | undefined;
  enabled: boolean;
  onChange: (next: ApiAssertionModel) => void;
  onRemove: () => void;
}) {
  const operators = assertionOperators(assertion.type);
  const targetVisible =
    assertion.type === 'header' ||
    (assertion.type === 'body' &&
      ['jsonPathExists', 'jsonPathEquals', 'jsonPathContains'].includes(
        assertion.operator,
      )) ||
    (assertion.type === 'status' && assertion.operator === 'inRange');
  const expectedVisible = ![
    'exists',
    'inRange',
    'jsonPathExists',
    'equalsJson',
  ].includes(assertion.operator) || assertion.type === 'body' && assertion.operator === 'equalsJson';
  const expectedLabel =
    assertion.type === 'duration'
      ? 'milliseconds'
      : assertion.type === 'status'
        ? assertion.operator === 'oneOf'
          ? 'codes, e.g. 200, 201 or [200,201]'
          : 'status code'
        : assertion.type === 'header'
          ? 'header value'
          : assertion.type === 'contentType'
            ? 'substring'
            : assertion.operator === 'jsonPathEquals' || assertion.operator === 'jsonPathContains'
              ? 'expected JSON/text'
              : assertion.operator === 'equalsJson'
                ? 'expected JSON'
                : 'text';
  const targetLabel =
    assertion.type === 'header'
      ? 'header name'
      : assertion.type === 'status'
        ? 'range/class'
        : 'JSON path';
  const resultColor = result
    ? result.passed
      ? 'var(--htk-signal)'
      : 'var(--htk-danger)'
    : 'var(--htk-text-tertiary)';

  return (
    <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Switch
          size="sm"
          checked={assertion.enabled}
          disabled={!enabled}
          onCheckedChange={(checked) => onChange({ ...assertion, enabled: checked })}
          ariaLabel={`Enable assertion ${index + 1}`}
        />
        <span className="w-5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          #{index + 1}
        </span>
        <Input
          value={assertion.name}
          onChange={(name) => onChange({ ...assertion, name })}
          placeholder={assertionDisplayName(assertion)}
          mono={false}
          disabled={!enabled}
          className="min-w-[140px] flex-1 border-transparent bg-transparent px-1.5 focus:border-[var(--htk-border-strong)] focus:bg-[var(--htk-canvas)]"
        />
        {result ? (
          <span
            className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px]"
            style={{
              color: resultColor,
              borderColor: `color-mix(in srgb, ${resultColor} 35%, transparent)`,
              backgroundColor: `color-mix(in srgb, ${resultColor} 10%, transparent)`,
            }}
          >
            {result.passed ? <CheckCircle2 size={10} /> : <XCircle size={10} />}
            {result.passed ? 'PASS' : 'FAIL'}
          </span>
        ) : null}
        <IconButton label="Remove assertion" danger disabled={!enabled} onClick={onRemove}>
          <Trash2 size={12} />
        </IconButton>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div>
          <Label>Check</Label>
          <Select
            value={assertion.type}
            disabled={!enabled}
            onChange={(value) => {
              const type = value as ApiAssertionType;
              const operator = assertionOperators(type)[0];
              onChange({
                ...assertion,
                type,
                operator,
                target: type === 'status' && operator === 'inRange' ? '2xx' : '',
                expected: defaultExpected(type),
              });
            }}
            options={API_ASSERTION_TYPES.map((type) => ({
              value: type,
              label: API_ASSERTION_TYPE_LABELS[type],
            }))}
            className="mt-1 w-full"
          />
        </div>
        <div>
          <Label>Operator</Label>
          <Select
            value={assertion.operator}
            disabled={!enabled}
            onChange={(value) =>
              onChange({ ...assertion, operator: value as ApiAssertionOperator })
            }
            options={operators.map((operator) => ({
              value: operator,
              label: API_ASSERTION_OPERATOR_LABELS[operator],
            }))}
            className="mt-1 w-full"
          />
        </div>
        {targetVisible ? (
          <div>
            <Label>{targetLabel}</Label>
            <Input
              value={assertion.target}
              onChange={(target) => onChange({ ...assertion, target })}
              placeholder={
                assertion.type === 'status'
                  ? '2xx or 200-299'
                  : assertion.type === 'header'
                    ? 'Content-Type'
                    : 'data.items[0].id'
              }
              disabled={!enabled}
              className="mt-1"
            />
          </div>
        ) : (
          <div className="hidden sm:block" />
        )}
        {expectedVisible ? (
          <div>
            <Label>{expectedLabel}</Label>
            <Input
              value={assertion.expected}
              onChange={(expected) => onChange({ ...assertion, expected })}
              placeholder={expectedLabel}
              disabled={!enabled}
              className="mt-1"
            />
          </div>
        ) : null}
      </div>
      {result ? (
        <div className="mt-2 space-y-0.5 border-t border-[var(--htk-hairline)] pt-1.5 font-mono text-[11px]">
          <div className="text-[var(--htk-text-secondary)]">
            expected: {result.expected || '—'}
          </div>
          <div className="break-all text-[var(--htk-text-secondary)]">
            actual: {result.actual || '—'}
          </div>
          {!result.passed && result.description ? (
            <div className="text-[var(--htk-danger)]">{result.description}</div>
          ) : null}
        </div>
      ) : null}

    </div>
  );
}

function ExtractionRow({
  index,
  extraction,
  error,
  result,
  enabled,
  canMoveUp,
  canMoveDown,
  onChange,
  onRemove,
  onMoveUp,
  onMoveDown,
}: {
  index: number;
  extraction: ApiExtractionModel;
  error: string | undefined;
  result: ApiExtractionResult | undefined;
  enabled: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onChange: (next: ApiExtractionModel) => void;
  onRemove: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
}) {
  const resultColor = result
    ? result.failed
      ? 'var(--htk-danger)'
      : 'var(--htk-signal)'
    : 'var(--htk-text-tertiary)';
  const successfully = result ? !result.failed : false;
  return (
    <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5">
      <div className="grid grid-cols-[1fr_120px_1fr_auto] items-start gap-2">
        <div>
          <Label>Variable name</Label>
          <Input
            value={extraction.name}
            onChange={(name) => onChange({ ...extraction, name })}
            placeholder="accessToken"
            disabled={!enabled}
            className={cn('mt-1', error && 'border-[var(--htk-danger)]')}
          />
        </div>
        <div>
          <Label>Source</Label>
          <Select
            value={extraction.source}
            disabled={!enabled}
            onChange={(value) =>
              onChange({ ...extraction, source: value as ApiExtractionSource })
            }
            options={[
              { value: 'json', label: 'JSON path' },
              { value: 'header', label: 'Header' },
              { value: 'status', label: 'Status' },
            ]}
            className="mt-1 w-full"
          />
        </div>
        <div>
          <Label>{extraction.source === 'header' ? 'Header name' : extraction.source === 'status' ? '—' : 'JSON path'}</Label>
          <Input
            value={extraction.path}
            onChange={(path) => onChange({ ...extraction, path })}
            placeholder={extraction.source === 'json' ? 'data.accessToken' : extraction.source === 'header' ? 'x-session-token' : ''}
            disabled={!enabled || extraction.source === 'status'}
            className="mt-1"
          />
        </div>
        <div className="flex items-center gap-0.5 pt-5">
          <IconButton
            label="Move up"
            disabled={!enabled || !canMoveUp}
            onClick={onMoveUp}
          >
            <ArrowUp size={12} />
          </IconButton>
          <IconButton
            label="Move down"
            disabled={!enabled || !canMoveDown}
            onClick={onMoveDown}
          >
            <ArrowDown size={12} />
          </IconButton>
          <IconButton label="Remove extraction" danger disabled={!enabled} onClick={onRemove}>
            <Trash2 size={12} />
          </IconButton>
        </div>
      </div>
      {error ? (
        <div className="mt-1.5 text-[11px] text-[var(--htk-danger)]">{error}</div>
      ) : null}
      {result ? (
        <div
          className="mt-2 rounded border px-2 py-1 font-mono text-[11px]"
          style={{
            color: resultColor,
            borderColor: `color-mix(in srgb, ${resultColor} 30%, transparent)`,
            backgroundColor: `color-mix(in srgb, ${resultColor} 8%, transparent)`,
          }}
        >
          {successfully ? '✓ ' : '✗ '}
          {`{{${result.name}}} = ${result.display}`}
        </div>
      ) : null}
    </div>
  );
}

export function TestsView({
  assertions,
  onChanged,
  results,
  enabled = true,
  extractions = [],
  onExtractionsChanged,
  extractionResults,
}: {
  assertions: ApiAssertionModel[];
  onChanged: (assertions: ApiAssertionModel[]) => void;
  results?: ApiTestResult[];
  enabled?: boolean;
  extractions?: ApiExtractionModel[];
  onExtractionsChanged?: (extractions: ApiExtractionModel[]) => void;
  extractionResults?: ApiExtractionResult[];
}) {
  const passed = results?.filter((result) => result.passed).length ?? 0;
  const failed = results?.filter((result) => result.failed).length ?? 0;
  const hasResults = !!results && results.length > 0;
  const resultById: Record<string, ApiTestResult> = {};
  for (const result of results ?? []) {
    if (result.assertionId) resultById[result.assertionId] = result;
  }
  const extractionErrors = apiExtractionErrors(extractions);
  const extractionResultByName: Record<string, ApiExtractionResult> = {};
  for (const result of extractionResults ?? []) {
    extractionResultByName[result.name] = result;
  }
  const extractPassed =
    extractionResults?.filter((result) => !result.failed).length ?? 0;
  const extractFailed =
    extractionResults?.filter((result) => result.failed).length ?? 0;
  const hasExtractResults = !!extractionResults && extractionResults.length > 0;
  const scriptResults = (results ?? []).filter((result) =>
    result.assertionId.startsWith('script:'),
  );

  const addAssertion = () => {
    const assertion = buildStatusAssertion(200);
    onChanged([...assertions, assertion]);
  };

  return (
    <div className="space-y-4 p-3">
      <div className="flex items-center gap-2">
        <Label>Assertions</Label>
        <SummaryChip passed={passed} failed={failed} hasResults={hasResults} />
        <div className="flex-1" />
        <Button
          size="sm"
          variant="outline"
          disabled={!enabled}
          onClick={addAssertion}
          title="Add a declarative response check"
        >
          <Plus size={12} /> Add assertion
        </Button>
      </div>
      {assertions.length === 0 ? (
        <div className="rounded-md border border-dashed border-[var(--htk-hairline)] px-3 py-6 text-center text-[12px] text-[var(--htk-text-tertiary)]">
          No assertions yet. Add status, response time, header, body or content-type checks.
        </div>
      ) : (
        <div className="space-y-2">
          {assertions.map((assertion, index) => (
            <AssertionRow
              key={assertion.id}
              index={index}
              assertion={assertion}
              result={assertion.enabled ? resultById[assertion.id] : undefined}
              enabled={enabled}
              onChange={(next) =>
                onChanged(assertions.map((item, i) => (i === index ? next : item)))
              }
              onRemove={() =>
                onChanged(assertions.filter((_, i) => i !== index))
              }
            />
          ))}
        </div>
      )}

      {onExtractionsChanged ? (
        <div className="space-y-2 border-t border-[var(--htk-hairline)] pt-4">
          <div className="flex items-center gap-2">
            <Label>Extract</Label>
            <SummaryChip
              passed={extractPassed}
              failed={extractFailed}
              hasResults={hasExtractResults}
            />
            <div className="flex-1" />
            <Button
              size="sm"
              variant="outline"
              disabled={!enabled}
              onClick={() =>
                onExtractionsChanged([
                  ...extractions,
                  { id: newId('ext'), name: '', source: 'json', path: '' },
                ])
              }
              title="Read a value from the response for later requests"
            >
              <Plus size={12} /> Add extraction
            </Button>
          </div>
          <div className="text-[11px] text-[var(--htk-text-tertiary)]">
            After a successful send each value becomes {'{{name}}'} for later requests in the
            same runner iteration. Values are never written back to the collection.
          </div>
          {extractions.length === 0 ? (
            <div className="rounded-md border border-dashed border-[var(--htk-hairline)] px-3 py-5 text-center text-[12px] text-[var(--htk-text-tertiary)]">
              No extraction rules yet.
            </div>
          ) : (
            extractions.map((extraction, index) => (
              <ExtractionRow
                key={extraction.id}
                index={index}
                extraction={extraction}
                error={extractionErrors[index]}
                result={extractionResultByName[extraction.name.trim()]}
                enabled={enabled}
                canMoveUp={index > 0}
                canMoveDown={index < extractions.length - 1}
                onChange={(next) =>
                  onExtractionsChanged(
                    extractions.map((item, i) => (i === index ? next : item)),
                  )
                }
                onRemove={() =>
                  onExtractionsChanged(extractions.filter((_, i) => i !== index))
                }
                onMoveUp={
                  index === 0
                    ? undefined
                    : () => {
                        const copy = [...extractions];
                        const [row] = copy.splice(index, 1);
                        copy.splice(index - 1, 0, row);
                        onExtractionsChanged(copy);
                      }
                }
                onMoveDown={
                  index === extractions.length - 1
                    ? undefined
                    : () => {
                        const copy = [...extractions];
                        const [row] = copy.splice(index, 1);
                        copy.splice(index + 1, 0, row);
                        onExtractionsChanged(copy);
                      }
                }
              />
            ))
          )}
        </div>
      ) : null}
      {scriptResults.length > 0 ? (
        <div className="space-y-2 border-t border-[var(--htk-hairline)] pt-4">
          <div className="flex items-center gap-2">
            <Label>Script tests</Label>
            <SummaryChip
              passed={scriptResults.filter((result) => result.passed).length}
              failed={scriptResults.filter((result) => result.failed).length}
              hasResults
            />
          </div>
          <div className="space-y-1.5">
            {scriptResults.map((result) => (
              <div
                key={result.assertionId}
                className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2.5 py-2"
              >
                <div className="flex items-center gap-2">
                  <span
                    className="min-w-0 flex-1 truncate text-[12px] text-[var(--htk-text-primary)]"
                    title={result.name}
                  >
                    {result.name}
                  </span>
                  {result.depth && result.depth > 0 ? (
                    <span className="shrink-0 rounded border border-[var(--htk-hairline)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--htk-text-tertiary)]">
                      {result.requestName ?? 'nested'} #{result.requestId ?? ''} · depth{' '}
                      {result.depth}
                    </span>
                  ) : null}
                  <span
                    className="shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9px] font-medium"
                    style={{
                      color: result.passed ? 'var(--htk-signal)' : 'var(--htk-danger)',
                      borderColor: result.passed
                        ? 'color-mix(in srgb, var(--htk-signal) 35%, transparent)'
                        : 'color-mix(in srgb, var(--htk-danger) 35%, transparent)',
                    }}
                  >
                    {result.passed ? 'PASS' : 'FAIL'}
                  </span>
                </div>
                {!result.passed ? (
                  <div className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] text-[var(--htk-danger)]">
                    {result.description || result.name}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
