import { useMemo, useState } from 'react';
import { Lightbulb, Send, Sparkles } from 'lucide-react';
import {
  diagnoseExchange,
  explainExchange,
  redactUrl,
  type ExchangeExplanation,
  type ExchangeLike,
} from '@/lib/share';
import {
  AiAssistSettingsStore,
  aiAssistEndpoint,
  buildAiAssistPrompt,
  bridgeSecrets,
  bridgeStorage,
  describeError,
  validateAiAssistSettings,
} from '@/lib/stores';
import { base64ToUtf8, utf8ToBase64 } from '@/lib/team-bundle';
import {
  CopyButton,
  DialogButton,
  DialogSection,
  DialogShell,
  StatusLine,
} from './DialogShell';
import { cn } from '@/lib/utils';

export interface ExchangeExplainerDialogProps {
  open?: boolean;
  exchange: ExchangeLike;
  onClose: () => void;
  /** Show the optional model-assist section (defaults to true). */
  enableAi?: boolean;
  /** Injectable store for tests / previews. */
  aiStore?: AiAssistSettingsStore;
}

export function ExchangeExplainerDialog({
  open = true,
  exchange,
  onClose,
  enableAi = true,
  aiStore,
}: ExchangeExplainerDialogProps) {
  const explanation = useMemo(() => explainExchange(exchange), [exchange]);
  const findings = useMemo(() => diagnoseExchange(exchange), [exchange]);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiPreview, setAiPreview] = useState(false);
  const [aiHost, setAiHost] = useState<string | null>(null);
  const [aiModel, setAiModel] = useState('');
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiResponse, setAiResponse] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiConfig, setAiConfig] = useState<{
    baseUrl: string;
    model: string;
    apiKey: string;
  } | null>(null);

  const prepareAi = async () => {
    if (aiLoading) return;
    setAiLoading(true);
    setAiError(null);
    setAiResponse(null);
    setAiPreview(false);
    try {
      const store =
        aiStore ?? new AiAssistSettingsStore(bridgeStorage(), bridgeSecrets());
      const settings = await store.load();
      const key = await store.readKey();
      if (!settings.enabled) {
        setAiError('Enable AI assist in Settings before asking the model.');
        return;
      }
      const problem = validateAiAssistSettings(settings);
      if (problem) {
        setAiError(problem);
        return;
      }
      if (!key || !key.trim()) {
        setAiError('Save an API key in Settings before asking the model.');
        return;
      }
      let host = settings.baseUrl;
      try {
        host = new URL(aiAssistEndpoint(settings.baseUrl)).host;
      } catch {
        // Keep the raw base URL.
      }
      setAiConfig({ baseUrl: settings.baseUrl, model: settings.model, apiKey: key });
      setAiHost(host);
      setAiModel(settings.model);
      setAiPrompt(buildAiAssistPrompt(explanation.toPromptText()));
      setAiPreview(true);
    } catch (error) {
      setAiError(`Could not load AI settings: ${describeError(error)}`);
    } finally {
      setAiLoading(false);
    }
  };

  const sendAi = async () => {
    if (!aiConfig || aiBusy) return;
    setAiBusy(true);
    setAiError(null);
    setAiResponse(null);
    try {
      const http = window.htk?.http;
      if (!http?.request) throw new Error('HTTP requests are unavailable.');
      const body = JSON.stringify({
        model: aiConfig.model,
        messages: [
          {
            role: 'system',
            content:
              'You are a concise API debugging assistant. Use only the supplied local explanation. Reply with: likely cause in 1-2 sentences, then 3-5 concrete next checks, then one small test or mock idea. Do not invent secrets, request bodies or header values that are not present.',
          },
          { role: 'user', content: aiPrompt },
        ],
        temperature: 0.2,
        max_tokens: 500,
      });
      const response = await http.request({
        url: aiAssistEndpoint(aiConfig.baseUrl),
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aiConfig.apiKey}`,
        },
        bodyBase64: utf8ToBase64(body),
        timeoutMs: 30000,
      });
      if (response.error) {
        throw new Error(`Could not reach the model provider: ${response.error}`);
      }
      const text = base64ToUtf8(response.bodyBase64 ?? '');
      if (response.status < 200 || response.status >= 300) {
        let detail = '';
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          const err = parsed.error as Record<string, unknown> | undefined;
          detail =
            typeof err?.message === 'string'
              ? err.message
              : typeof parsed.message === 'string'
                ? parsed.message
                : '';
        } catch {
          detail = text;
        }
        detail = detail.replace(/\s+/g, ' ').trim().slice(0, 240);
        if (response.status === 401 || response.status === 403) {
          throw new Error(
            `The model provider rejected the API key (HTTP ${response.status})${detail ? `: ${detail}` : '.'}`,
          );
        }
        if (response.status === 429) {
          throw new Error(
            `The model provider rate-limited the request (HTTP 429)${detail ? `: ${detail}` : '.'}`,
          );
        }
        throw new Error(
          `The model provider returned HTTP ${response.status}${detail ? `: ${detail}` : '.'}`,
        );
      }
      let completion: string | null = null;
      try {
        const decoded = JSON.parse(text) as Record<string, unknown>;
        const choices = Array.isArray(decoded.choices) ? decoded.choices : [];
        const first = choices[0] as Record<string, unknown> | undefined;
        const message = first?.message as Record<string, unknown> | undefined;
        if (typeof message?.content === 'string' && message.content.trim()) {
          completion = message.content.trim();
        }
      } catch {
        completion = null;
      }
      if (!completion) {
        throw new Error('The model provider returned an unexpected response.');
      }
      setAiResponse(completion);
      setAiPreview(false);
    } catch (error) {
      setAiError(describeError(error));
    } finally {
      setAiBusy(false);
    }
  };

  return (
    <DialogShell
      open={open}
      title="Explain exchange"
      subtitle={explanation.headline}
      icon={<Lightbulb size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[840px]"
      footer={
        <>
          <CopyButton text={explanation.toPlainText()} label="Copy explanation" />
          <span className="ml-auto text-[11px] text-[var(--htk-text-tertiary)]">
            Generated locally from status, headers, timing and diagnosis rules.
          </span>
        </>
      }
    >
      <div className="space-y-3">
        <DialogSection
          title="Summary"
          description={
            <span className="inline-flex items-center gap-1">
              <span className="rounded bg-[color-mix(in_srgb,var(--htk-info)_14%,transparent)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--htk-info)]">
                Local · no data leaves this machine
              </span>
            </span>
          }
        >
          <div className="space-y-2">
            <div className="font-display text-[15px] font-semibold text-[var(--htk-text-primary)]">
              {explanation.headline}
            </div>
            <p className="text-[12px] leading-5 text-[var(--htk-text-secondary)]">
              {explanation.summary}
            </p>
            <div>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Likely cause
              </div>
              <p className="text-[12px] leading-5 text-[var(--htk-text-primary)]">
                {explanation.likelyCause}
              </p>
            </div>
          </div>
        </DialogSection>

        <div className="grid gap-3 lg:grid-cols-2">
          <DialogSection title="Evidence">
            <dl className="space-y-1.5">
              {explanation.evidence.map((item) => (
                <div key={item.label} className="grid grid-cols-[118px_1fr] gap-2">
                  <dt className="text-[10px] uppercase tracking-[0.3px] text-[var(--htk-text-tertiary)]">
                    {item.label}
                  </dt>
                  <dd className="htk-data break-all text-[11px] text-[var(--htk-text-primary)]">
                    {item.value}
                  </dd>
                </div>
              ))}
            </dl>
          </DialogSection>

          <DialogSection title="Next checks">
            <ol className="space-y-1.5">
              {explanation.nextSteps.map((step, index) => (
                <li key={step} className="flex gap-2 text-[12px] leading-5 text-[var(--htk-text-secondary)]">
                  <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--htk-raised)] font-mono text-[9px] text-[var(--htk-text-primary)]">
                    {index + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
          </DialogSection>
        </div>

        {findings.length > 0 ? (
          <DialogSection title={`Diagnostics (${findings.length})`}>
            <div className="space-y-2">
              {findings.map((finding) => (
                <div key={`${finding.title}-${finding.detail}`} className="flex gap-2">
                  <span
                    className={cn(
                      'mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full',
                      finding.severity === 'error'
                        ? 'bg-[var(--htk-danger)]'
                        : finding.severity === 'warning'
                          ? 'bg-[var(--htk-warn)]'
                          : 'bg-[var(--htk-info)]',
                    )}
                  />
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                      {finding.title}
                    </div>
                    <div className="text-[11px] leading-5 text-[var(--htk-text-secondary)]">
                      {finding.detail}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </DialogSection>
        ) : null}

        {enableAi ? (
          <DialogSection
            title={
              <span className="inline-flex items-center gap-1.5">
                <Sparkles size={12} className="text-[var(--htk-warn)]" />
                Optional model assist
              </span>
            }
            description="Only the redacted explanation above is sent, after a preview and explicit Send. Request/response bodies and header values are never included."
          >
            <div className="flex items-center gap-2">
              <DialogButton
                onClick={() => void prepareAi()}
                disabled={aiLoading || aiBusy}
              >
                <Send size={12} />
                {aiLoading ? 'Loading…' : 'Ask model'}
              </DialogButton>
              <span className="text-[11px] text-[var(--htk-text-tertiary)]">
                Provider is configured in Settings → AI assist.
              </span>
            </div>
            {aiError ? (
              <div className="mt-2">
                <StatusLine tone="danger">{aiError}</StatusLine>
              </div>
            ) : null}
            {aiPreview ? (
              <div className="mt-2 rounded-md border border-[color-mix(in_srgb,var(--htk-warn)_45%,transparent)] bg-[var(--htk-raised)] p-2.5">
                <div className="text-[12px] font-medium text-[var(--htk-warn)]">
                  Send to {aiHost}
                  {aiModel ? ` · ${aiModel}` : ''}
                </div>
                <pre className="htk-data mt-1.5 max-h-[200px] overflow-auto whitespace-pre-wrap rounded border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[11px] text-[var(--htk-text-secondary)]">
                  {aiPrompt}
                </pre>
                <div className="mt-2 flex gap-2">
                  <DialogButton variant="signal" onClick={() => void sendAi()} disabled={aiBusy}>
                    <Send size={12} />
                    {aiBusy ? 'Sending…' : 'Send to model'}
                  </DialogButton>
                  <DialogButton
                    variant="quiet"
                    disabled={aiBusy}
                    onClick={() => setAiPreview(false)}
                  >
                    Cancel
                  </DialogButton>
                </div>
              </div>
            ) : null}
            {aiResponse ? (
              <div className="mt-2 rounded-md border border-[color-mix(in_srgb,var(--htk-signal)_45%,transparent)] bg-[var(--htk-raised)] p-2.5">
                <div className="flex items-center gap-2">
                  <span className="text-[12px] font-medium text-[var(--htk-signal)]">
                    Model reply · {aiHost}
                  </span>
                  <span className="ml-auto">
                    <CopyButton text={aiResponse} label="Copy reply" variant="quiet" />
                  </span>
                </div>
                <div className="mt-1.5 whitespace-pre-wrap text-[12px] leading-5 text-[var(--htk-text-primary)]">
                  {aiResponse}
                </div>
                <div className="mt-1.5 text-[11px] text-[var(--htk-text-tertiary)]">
                  Provider output can be wrong. Verify against the captured
                  exchange before acting.
                </div>
              </div>
            ) : null}
          </DialogSection>
        ) : null}

        <div className="grid gap-1 text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
          <div>Request: {redactUrl(exchange.url ?? '').value}</div>
          <div>
            Generated locally from the captured status, headers, timing and
            diagnosis rules. This is not an audit or a security verdict.
          </div>
        </div>
      </div>
    </DialogShell>
  );
}

export type { ExchangeExplanation };
