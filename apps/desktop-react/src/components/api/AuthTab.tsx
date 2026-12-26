import { useEffect, useMemo, useRef, useState } from 'react';
import type { ApiWorkspace } from '@/lib/use-api';
import { analyzeOAuthCallbackUrl } from '@shared/oauth-callback';
import { KeyValueEditor } from '@/components/htk/KeyValueEditor';
import {
  authIsConfigured,
  type ApiAuthModel,
} from '@/lib/api-model';
import {
  buildOAuth2AuthorizationRequest,
  createOAuthFlowId,
  formatOAuthError,
  isBareOAuth2CodeInput,
  OAUTH2_MANUAL_CALLBACK_COPY,
  oauth2TokenExpiryStatus,
  parseOAuth2ManualCallback,
  type OAuth2AuthorizationRequest,
  type OAuth2ManualCallbackResult,
} from '@/lib/api/oauth';
import { cn } from '@/lib/utils';
import { Button, Input, Label, Notice, Select, TextArea, Toggle } from './ui';

const AUTH_OPTIONS = [
  { value: 'inherit', label: 'Inherit from collection' },
  { value: 'none', label: 'None' },
  { value: 'session', label: 'Collection session' },
  { value: 'basic', label: 'Basic' },
  { value: 'bearer', label: 'Bearer token' },
  { value: 'jwtBearer', label: 'JWT Bearer' },
  { value: 'apikey', label: 'API key' },
  { value: 'oauth2', label: 'OAuth 2.0' },
  { value: 'oauth1', label: 'OAuth 1.0' },
  { value: 'digest', label: 'Digest' },
  { value: 'ntlm', label: 'NTLM' },
  { value: 'hawk', label: 'Hawk' },
  { value: 'awsSignature', label: 'AWS Signature v4' },
  { value: 'akamaiEdgeGrid', label: 'Akamai EdgeGrid' },
  { value: 'asap', label: 'ASAP (Atlassian)' },
  { value: 'custom', label: 'Custom header' },
];

function Field({
  label,
  value,
  onChange,
  placeholder,
  password,
  hint,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  password?: boolean;
  hint?: string;
}) {
  return (
    <label className="block">
      <Label className="mb-1 block">{label}</Label>
      <Input
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        type={password ? 'password' : 'text'}
      />
      {hint ? (
        <span className="mt-1 block text-[10px] leading-[1.35] text-[var(--htk-text-tertiary)]">
          {hint}
        </span>
      ) : null}
    </label>
  );
}

function JsonField({
  label,
  value,
  onChange,
  rows = 5,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  placeholder?: string;
}) {
  return (
    <label className="block">
      <Label className="mb-1 block">{label}</Label>
      <TextArea value={value} onChange={onChange} rows={rows} placeholder={placeholder} />
    </label>
  );
}

function SelectField({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <label className="block">
      <Label className="mb-1 block">{label}</Label>
      <Select value={value} onChange={onChange} options={options} className="h-7 w-full" />
    </label>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-[11px] leading-[1.45] text-[var(--htk-text-tertiary)]">
      {children}
    </div>
  );
}

const OAUTH2_GRANTS: { value: ApiAuthModel['oauthGrant']; label: string }[] = [
  { value: 'clientCredentials', label: 'Client credentials' },
  { value: 'authorizationCode', label: 'Authorization code' },
  { value: 'authorizationCodePkce', label: 'Authorization code (PKCE)' },
  { value: 'implicit', label: 'Implicit' },
  { value: 'password', label: 'Password credentials' },
  { value: 'refreshToken', label: 'Refresh token' },
  { value: 'manual', label: 'Manual token' },
];

const JWT_ALGORITHMS = [
  'HS256',
  'HS384',
  'HS512',
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'ES512',
  'PS256',
  'PS384',
  'PS512',
].map((value) => ({ value, label: value }));

type OAuthAuthorizeStatus = 'idle' | 'authorizing' | 'success' | 'cancelled' | 'error';

interface OAuthAuthorizeState {
  status: OAuthAuthorizeStatus;
  message: string;
  flowId: string | null;
}

const OAuth2Fields = ({
  auth,
  update,
  workspace,
  owner,
}: {
  auth: ApiAuthModel;
  update: (patch: Partial<ApiAuthModel>) => void;
  workspace: ApiWorkspace;
  owner: 'request' | 'collection';
}) => {
  const [authorizationUrl, setAuthorizationUrl] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [authorizeState, setAuthorizeState] = useState<OAuthAuthorizeState>({
    status: 'idle',
    message: '',
    flowId: null,
  });
  const [now, setNow] = useState(() => new Date());
  const activeFlowRef = useRef<string | null>(null);
  const manualResolverRef = useRef<{
    resolve: (input: OAuth2ManualCallbackResult) => void;
    reject: (error: Error) => void;
  } | null>(null);
  const [manualCallback, setManualCallback] = useState<{
    authorization: OAuth2AuthorizationRequest;
    flowId: string;
    input: string;
    error: string | null;
    bareCodeConfirmed: boolean;
  } | null>(null);
  const cancelOAuth2 = workspace.cancelOAuth2;

  const interactive =
    auth.oauthGrant === 'authorizationCode' ||
    auth.oauthGrant === 'authorizationCodePkce' ||
    auth.oauthGrant === 'implicit';
  const needsTokenUrl = auth.oauthGrant !== 'implicit' && auth.oauthGrant !== 'manual';
  const callbackAnalysis = useMemo(
    () => analyzeOAuthCallbackUrl(auth.oauthCallbackUrl),
    [auth.oauthCallbackUrl],
  );
  const customTokenParams = auth.oauthCustomTokenParams ?? [];
  const customTokenHeaders = auth.oauthCustomTokenHeaders ?? [];
  const enabledTokenParamNames = customTokenParams
    .filter((row) => row.enabled && row.key.trim())
    .map((row) => row.key.trim());
  const enabledTokenHeaderNames = customTokenHeaders
    .filter((row) => row.enabled && row.key.trim())
    .map((row) => row.key.trim());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(
    () => () => {
      const flowId = activeFlowRef.current;
      activeFlowRef.current = null;
      if (flowId) void cancelOAuth2(flowId);
      const pendingManual = manualResolverRef.current;
      manualResolverRef.current = null;
      pendingManual?.reject(new Error('Authorization cancelled.'));
    },
    [cancelOAuth2],
  );

  const tokenExpiry = useMemo(
    () => oauth2TokenExpiryStatus(auth.oauthAccessTokenExpiresAt, now),
    [auth.oauthAccessTokenExpiresAt, now],
  );
  const derivedExpired = tokenExpiry.state === 'expired';

  const generateAuthorizationUrl = async () => {
    setUrlError(null);
    try {
      const request = await buildOAuth2AuthorizationRequest(auth);
      setAuthorizationUrl(request.url);
    } catch (error) {
      setAuthorizationUrl('');
      setUrlError(formatOAuthError(error));
    }
  };

  const authorize = async () => {
    const flowId = createOAuthFlowId();
    activeFlowRef.current = flowId;
    const waitingMessage =
      callbackAnalysis.kind === 'loopback'
        ? `Opening the system browser and waiting for the OAuth callback on ${callbackAnalysis.redirectUri}…`
        : callbackAnalysis.kind === 'custom-scheme'
          ? `Opening the system browser and waiting for the ${callbackAnalysis.scheme}:// callback…`
          : callbackAnalysis.kind === 'manual'
            ? 'Opening the system browser and waiting for the redirected URL to be pasted…'
            : 'Opening the system browser and waiting for the OAuth callback on localhost…';
    setAuthorizeState({
      status: 'authorizing',
      message: waitingMessage,
      flowId,
    });
    try {
      const token = await workspace.authorizeOAuth2(owner, auth, {
        flowId,
        manualCallback: async ({ authorization, flowId: manualFlowId }) => {
          setManualCallback({
            authorization,
            flowId: manualFlowId,
            input: '',
            error: null,
            bareCodeConfirmed: false,
          });
          setAuthorizeState((current) => ({
            ...current,
            status: 'authorizing',
            message:
              'Paste the redirected callback URL (including the state parameter) below to finish authorization.',
            flowId,
          }));
          return await new Promise<OAuth2ManualCallbackResult>((resolve, reject) => {
            manualResolverRef.current = {
              resolve: (value) => {
                manualResolverRef.current = null;
                resolve(value);
              },
              reject: (error) => {
                manualResolverRef.current = null;
                reject(error);
              },
            };
          });
        },
      });
      if (activeFlowRef.current === flowId) activeFlowRef.current = null;
      setManualCallback(null);
      setAuthorizeState({
        status: 'success',
        message: token.expiresAt
          ? `Authorization succeeded. Access token acquired (expires ${token.expiresAt.toLocaleString()}).`
          : 'Authorization succeeded. Access token acquired.',
        flowId: null,
      });
      setNow(new Date());
    } catch (error) {
      if (activeFlowRef.current === flowId) activeFlowRef.current = null;
      manualResolverRef.current = null;
      setManualCallback(null);
      const message = formatOAuthError(error);
      const cancelled =
        /cancel/i.test(message) ||
        (error instanceof Error && error.name === 'OAuthLoopbackError' && /cancel/i.test(error.message));
      setAuthorizeState({
        status: cancelled ? 'cancelled' : 'error',
        message,
        flowId: null,
      });
    }
  };

  const cancelAuthorize = () => {
    const pendingManual = manualResolverRef.current;
    if (pendingManual) {
      manualResolverRef.current = null;
      setManualCallback(null);
      setAuthorizeState((current) => ({
        ...current,
        message: 'Cancelling authorization…',
      }));
      const flowId = activeFlowRef.current ?? authorizeState.flowId;
      if (flowId) void cancelOAuth2(flowId);
      pendingManual.reject(new Error('Authorization cancelled.'));
      return;
    }
    const flowId = activeFlowRef.current ?? authorizeState.flowId;
    if (!flowId) return;
    setAuthorizeState((current) => ({
      ...current,
      message: 'Cancelling authorization…',
    }));
    void cancelOAuth2(flowId);
  };

  const manualInputRaw = manualCallback?.input.trim() ?? '';
  const manualResponseType: 'code' | 'token' =
    manualCallback?.authorization.grant === 'implicit' ? 'token' : 'code';
  const manualBareCode =
    manualResponseType === 'code' && isBareOAuth2CodeInput(manualInputRaw);
  const manualNeedsBareCodeConfirmation = Boolean(
    manualCallback &&
      manualBareCode &&
      manualCallback.authorization.state.trim(),
  );
  const manualCanSubmit = Boolean(
    manualCallback &&
      manualInputRaw &&
      (!manualNeedsBareCodeConfirmation ||
        manualCallback.bareCodeConfirmed),
  );

  const submitManualCallback = () => {
    const current = manualCallback;
    const pending = manualResolverRef.current;
    if (!current || !pending) return;
    const input = current.input.trim();
    const bareCodeConfirmation =
      manualNeedsBareCodeConfirmation && current.bareCodeConfirmed
        ? {
            flowId: current.flowId,
            state: current.authorization.state,
            code: input,
          }
        : undefined;
    try {
      parseOAuth2ManualCallback(input, {
        expectedState: current.authorization.state,
        responseType: manualResponseType,
        redirectUri: current.authorization.redirectUri,
        flowId: current.flowId,
        bareCodeConfirmation,
      });
    } catch (error) {
      setManualCallback((existing) =>
        existing ? { ...existing, error: formatOAuthError(error) } : existing,
      );
      return;
    }
    manualResolverRef.current = null;
    setManualCallback(null);
    setAuthorizeState((state) =>
      state.status === 'authorizing'
        ? { ...state, message: 'Completing authorization and requesting tokens…' }
        : state,
    );
    pending.resolve(
      bareCodeConfirmation ? { input, bareCodeConfirmation } : input,
    );
  };

  const refreshAccessToken = async () => {
    setAuthorizeState({
      status: 'authorizing',
      message: 'Refreshing the access token…',
      flowId: null,
    });
    try {
      const token = await workspace.refreshOAuth2(owner, auth);
      setAuthorizeState({
        status: 'success',
        message: token.expiresAt
          ? `Access token refreshed (expires ${token.expiresAt.toLocaleString()}).`
          : 'Access token refreshed.',
        flowId: null,
      });
      setNow(new Date());
    } catch (error) {
      setAuthorizeState({
        status: 'error',
        message: formatOAuthError(error),
        flowId: null,
      });
    }
  };

  const authorizing = authorizeState.status === 'authorizing';
  const statusLabel =
    authorizeState.status === 'authorizing'
      ? authorizeState.flowId
        ? 'Authorizing'
        : 'Refreshing'
      : authorizeState.status === 'success'
        ? derivedExpired
          ? 'Expired'
          : 'Success'
        : authorizeState.status === 'cancelled'
          ? 'Cancelled'
          : authorizeState.status === 'error'
            ? 'Error'
            : derivedExpired
              ? 'Expired'
              : '';
  const statusText =
    authorizeState.status === 'authorizing'
      ? authorizeState.message
      : authorizeState.status === 'success'
        ? derivedExpired
          ? 'The access token has expired. Authorize again or refresh to obtain a new token.'
          : authorizeState.message
        : authorizeState.status === 'cancelled'
          ? authorizeState.message || 'Authorization cancelled.'
          : authorizeState.status === 'error'
            ? `Authorization failed: ${authorizeState.message}`
            : derivedExpired
              ? `The access token ${tokenExpiry.label.toLowerCase()}. Authorize again or refresh to obtain a new token.`
              : '';
  const statusTone =
    authorizeState.status === 'error'
      ? 'danger'
      : authorizeState.status === 'cancelled' || derivedExpired
        ? 'warn'
        : authorizeState.status === 'success'
          ? 'signal'
          : 'info';
  const showStatus = authorizeState.status !== 'idle' || derivedExpired;
  const authorizeLabel = authorizing
    ? authorizeState.flowId
      ? 'Authorizing…'
      : 'Working…'
    : authorizeState.status === 'cancelled' || authorizeState.status === 'error'
      ? 'Retry authorization'
      : authorizeState.status === 'success' || derivedExpired
        ? 'Authorize again'
        : 'Authorize';
  const callbackHint =
    callbackAnalysis.kind === 'default-loopback'
      ? 'Optional. Leave blank to bind a temporary random localhost loopback port.'
      : callbackAnalysis.kind === 'loopback'
        ? `Binds this exact host, port and path. The port must be free.`
        : callbackAnalysis.kind === 'custom-scheme'
          ? `Registers ${callbackAnalysis.scheme}:// and waits for the OS deep-link callback.`
          : callbackAnalysis.kind === 'manual'
            ? 'Not receivable by a local server. Authorize keeps this exact redirect_uri and asks you to paste the redirected URL.'
            : callbackAnalysis.kind === 'invalid'
              ? callbackAnalysis.reason
              : '';
  const resolvedCallbackDisplay =
    callbackAnalysis.kind === 'default-loopback'
      ? 'http://127.0.0.1:<random port>/callback'
      : callbackAnalysis.redirectUri;

  return (
    <div className="max-w-[720px] space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <SelectField
          label="Grant type"
          value={auth.oauthGrant}
          onChange={(value) => update({ oauthGrant: value as ApiAuthModel['oauthGrant'] })}
          options={OAUTH2_GRANTS}
        />
        <SelectField
          label="Token selection"
          value={auth.oauthTokenType}
          onChange={(value) =>
            update({ oauthTokenType: value === 'idToken' ? 'idToken' : 'accessToken' })
          }
          options={[
            { value: 'accessToken', label: 'Access token' },
            { value: 'idToken', label: 'ID token' },
          ]}
        />
        {interactive ? (
          <>
            <Field
              label="Auth URL"
              value={auth.oauthAuthorizationUrl}
              onChange={(oauthAuthorizationUrl) => update({ oauthAuthorizationUrl })}
              placeholder="https://provider.example.com/oauth/authorize"
            />
            <Field
              label="Callback URL"
              value={auth.oauthCallbackUrl}
              onChange={(oauthCallbackUrl) => update({ oauthCallbackUrl })}
              placeholder="http://localhost:8080/callback, myapp://callback, or https://app.example/callback"
              hint={callbackHint}
            />
          </>
        ) : null}
        {needsTokenUrl ? (
          <Field
            label="Token URL"
            value={auth.oauthTokenUrl}
            onChange={(oauthTokenUrl) => update({ oauthTokenUrl })}
            placeholder="https://auth.example.com/oauth/token"
          />
        ) : null}
        <Field
          label="Client ID"
          value={auth.oauthClientId}
          onChange={(oauthClientId) => update({ oauthClientId })}
        />
        <Field
          label="Client secret"
          value={auth.oauthClientSecret}
          onChange={(oauthClientSecret) => update({ oauthClientSecret })}
          password
          hint={auth.oauthGrant === 'authorizationCodePkce' ? 'Optional for public PKCE clients.' : undefined}
        />
        <Field
          label="Scope"
          value={auth.oauthScope}
          onChange={(oauthScope) => update({ oauthScope })}
          placeholder="read write"
        />
        {interactive ? (
          <>
            <Field
              label="State"
              value={auth.oauthState}
              onChange={(oauthState) => update({ oauthState })}
              placeholder="Optional CSRF state (generated when blank)"
            />
            {auth.oauthGrant === 'authorizationCodePkce' ? (
              <SelectField
                label="PKCE challenge method"
                value={auth.oauthCodeChallengeMethod}
                onChange={(value) =>
                  update({ oauthCodeChallengeMethod: value === 'plain' ? 'plain' : 'S256' })
                }
                options={[
                  { value: 'S256', label: 'SHA-256 (S256)' },
                  { value: 'plain', label: 'Plain' },
                ]}
              />
            ) : null}
          </>
        ) : null}
        {auth.oauthGrant === 'password' ? (
          <>
            <Field
              label="Username"
              value={auth.username}
              onChange={(username) => update({ username })}
            />
            <Field
              label="Password"
              value={auth.password}
              onChange={(password) => update({ password })}
              password
            />
          </>
        ) : null}
        {auth.oauthGrant === 'refreshToken' ? (
          <div className="col-span-2">
            <Field
              label="Refresh token"
              value={auth.oauthRefreshToken}
              onChange={(oauthRefreshToken) => update({ oauthRefreshToken })}
              password
            />
          </div>
        ) : null}
        <Field
          label="Header prefix"
          value={auth.oauthHeaderPrefix}
          onChange={(oauthHeaderPrefix) => update({ oauthHeaderPrefix })}
          placeholder="Bearer (clear for no prefix)"
        />
        {auth.oauthGrant === 'manual' || interactive ? (
          <div className="col-span-2">
            <Field
              label={interactive ? 'Access token (manual fallback)' : 'Access token'}
              value={auth.token}
              onChange={(token) => update({ token })}
              password
              placeholder="Paste an access token obtained from the provider"
              hint={
                interactive
                  ? 'Optional manual fallback: paste a token obtained elsewhere. It is used instead of the browser-authorized token and attached with the header prefix above.'
                  : undefined
              }
            />
          </div>
        ) : null}
      </div>

      {interactive ? (
        <div className="space-y-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="font-medium uppercase tracking-[0.3px] text-[var(--htk-text-tertiary)]">
              Resolved redirect URI
            </span>
            <span
              className={cn(
                'break-all font-mono',
                callbackAnalysis.kind === 'invalid'
                  ? 'text-[var(--htk-danger)]'
                  : 'text-[var(--htk-text-primary)]',
              )}
            >
              {resolvedCallbackDisplay || '(none)'}
            </span>
          </div>
          {callbackAnalysis.kind === 'invalid' ? (
            <Notice tone="danger">{callbackAnalysis.reason}</Notice>
          ) : null}
        </div>
      ) : null}

      {interactive && manualCallback ? (
        <div className="space-y-2 rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-surface)] p-3">
          <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
            {OAUTH2_MANUAL_CALLBACK_COPY.title}
          </div>
          <Hint>
            {OAUTH2_MANUAL_CALLBACK_COPY.instructions.replace(
              'below.',
              `below (redirect URI: ${manualCallback.authorization.redirectUri}).`,
            )}
          </Hint>
          <Hint>{OAUTH2_MANUAL_CALLBACK_COPY.copyFullUrlHint}</Hint>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              onClick={() =>
                void window.htk.app
                  .openExternal(manualCallback.authorization.url)
                  .catch(() => undefined)
              }
            >
              {OAUTH2_MANUAL_CALLBACK_COPY.openInBrowser}
            </Button>
            <Button
              size="sm"
              onClick={() =>
                void navigator.clipboard
                  .writeText(manualCallback.authorization.url)
                  .catch(() => undefined)
              }
            >
              {OAUTH2_MANUAL_CALLBACK_COPY.copyAuthorizationUrl}
            </Button>
          </div>
          <TextArea
            value={manualCallback.input}
            onChange={(input) =>
              setManualCallback((current) =>
                current
                  ? { ...current, input, error: null, bareCodeConfirmed: false }
                  : current,
              )
            }
            rows={3}
            placeholder={`${manualCallback.authorization.redirectUri}?code=...&state=...`}
            className="text-[11px]"
          />
          {manualNeedsBareCodeConfirmation ? (
            <div className="space-y-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-bg)] p-2.5">
              <div className="text-[11px] font-medium text-[var(--htk-text-primary)]">
                {OAUTH2_MANUAL_CALLBACK_COPY.bareCodeTitle}
              </div>
              <Hint>{OAUTH2_MANUAL_CALLBACK_COPY.bareCodeWarning}</Hint>
              <div className="break-all font-mono text-[10px] text-[var(--htk-text-secondary)]">
                {OAUTH2_MANUAL_CALLBACK_COPY.bareCodeStateLabel}:{' '}
                {manualCallback.authorization.state}
              </div>
              <label className="flex items-start gap-2 text-[11px] text-[var(--htk-text-primary)]">
                <input
                  type="checkbox"
                  checked={manualCallback.bareCodeConfirmed}
                  onChange={(event) =>
                    setManualCallback((current) =>
                      current
                        ? {
                            ...current,
                            bareCodeConfirmed: event.target.checked,
                            error: null,
                          }
                        : current,
                    )
                  }
                  className="mt-0.5 accent-[var(--htk-signal)]"
                />
                <span>
                  <span className="font-medium">
                    {OAUTH2_MANUAL_CALLBACK_COPY.bareCodeCheckbox}
                  </span>{' '}
                  —{' '}
                  {OAUTH2_MANUAL_CALLBACK_COPY.bareCodeBindState(
                    manualCallback.authorization.state,
                  )}
                </span>
              </label>
            </div>
          ) : null}
          {manualCallback.error ? <Notice tone="danger">{manualCallback.error}</Notice> : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="signal"
              onClick={submitManualCallback}
              disabled={!manualCanSubmit}
            >
              {manualNeedsBareCodeConfirmation
                ? OAUTH2_MANUAL_CALLBACK_COPY.bareCodeSubmit
                : OAUTH2_MANUAL_CALLBACK_COPY.complete}
            </Button>
            <Button size="sm" variant="danger" onClick={cancelAuthorize}>
              {OAUTH2_MANUAL_CALLBACK_COPY.cancel}
            </Button>
          </div>
        </div>
      ) : null}

      {interactive ? (
        <div className="space-y-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="signal"
              onClick={() => void authorize()}
              disabled={authorizing}
            >
              {authorizeLabel}
            </Button>
            {authorizing && authorizeState.flowId ? (
              <Button size="sm" variant="danger" onClick={cancelAuthorize}>
                Cancel
              </Button>
            ) : null}
            {auth.oauthRefreshToken.trim() && auth.oauthGrant !== 'implicit' ? (
              <Button
                size="sm"
                onClick={() => void refreshAccessToken()}
                disabled={authorizing}
              >
                Refresh token
              </Button>
            ) : null}
          </div>
          {showStatus ? (
            <Notice tone={statusTone}>
              {statusLabel ? (
                <span className="font-medium uppercase tracking-[0.3px]">{statusLabel}: </span>
              ) : null}
              {statusText}
            </Notice>
          ) : null}
          {tokenExpiry.state !== 'none' ? (
            <div className="text-[11px] text-[var(--htk-text-secondary)]">
              Access token status: {tokenExpiry.label}
              {tokenExpiry.expiresAt
                ? ` (${tokenExpiry.expiresAt.toLocaleString()})`
                : ''}
            </div>
          ) : null}
          <Hint>
            Authorize honors the exact Callback URL above: loopback URLs bind that exact host, port
            and path; custom URI schemes wait for an OS deep-link callback; https/non-loopback URLs
            use the manual paste callback flow. It validates the returned state, and exchanges the
            authorization code (including PKCE when selected). The access token is cached in memory
            and stored via the encrypted secret store; only refresh/expiry metadata is written to
            the collection.
          </Hint>
        </div>
      ) : null}

      {needsTokenUrl ? (
        <div className="space-y-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
          <div>
            <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
              Custom token request parameters
            </div>
            <Hint>
              Extra <span className="font-mono">application/x-www-form-urlencoded</span> fields
              merged into every token request (authorization code/PKCE exchange, client
              credentials, password and refresh). Custom values override built-in fields with the
              same name.
            </Hint>
          </div>
          <KeyValueEditor
            rows={customTokenParams}
            onChange={(rows) => update({ oauthCustomTokenParams: rows })}
            keyPlaceholder="parameter"
            valuePlaceholder="value"
            addLabel="Add token parameter"
          />
          <div>
            <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
              Custom token request headers
            </div>
            <Hint>
              Extra HTTP headers sent with token endpoint requests (for example a tenant or
              resource header).
            </Hint>
          </div>
          <KeyValueEditor
            rows={customTokenHeaders}
            onChange={(rows) => update({ oauthCustomTokenHeaders: rows })}
            keyPlaceholder="Header-Name"
            valuePlaceholder="value"
            addLabel="Add token header"
          />
          {enabledTokenParamNames.length > 0 || enabledTokenHeaderNames.length > 0 ? (
            <div className="text-[11px] text-[var(--htk-text-secondary)]">
              Sent on token requests:{' '}
              <span className="font-mono">
                {[
                  ...enabledTokenParamNames,
                  ...enabledTokenHeaderNames.map((name) => `${name} (header)`),
                ].join(', ')}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {interactive ? (
        <div className="space-y-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => void generateAuthorizationUrl()}>
              Generate authorization URL
            </Button>
            {authorizationUrl ? (
              <>
                <Button
                  size="sm"
                  onClick={() =>
                    void window.htk.app.openExternal(authorizationUrl).catch(() => undefined)
                  }
                >
                  Open in browser
                </Button>
                <Button
                  size="sm"
                  onClick={() => void navigator.clipboard.writeText(authorizationUrl).catch(() => undefined)}
                >
                  Copy URL
                </Button>
              </>
            ) : null}
          </div>
          {urlError ? <Notice tone="danger">{urlError}</Notice> : null}
          {authorizationUrl ? (
            <TextArea
              value={authorizationUrl}
              onChange={setAuthorizationUrl}
              rows={3}
              className="text-[10px]"
            />
          ) : null}
          <Hint>
            Manual fallback: generate a URL using the exact configured callback URL, complete
            consent in the browser, then either use the manual callback flow above or paste the
            returned token into the access token field.
          </Hint>
        </div>
      ) : null}

      <div className="space-y-1 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
        {auth.oauthLastRefreshAt ? (
          <div>Last refreshed: {new Date(auth.oauthLastRefreshAt).toLocaleString()}</div>
        ) : null}
        {auth.oauthAccessTokenExpiresAt ? (
          <div>
            Access token expires: {new Date(auth.oauthAccessTokenExpiresAt).toLocaleString()}
          </div>
        ) : null}
        <div>
          The access token is exchanged/cached when authorizing or sending and kept in memory
          plus the encrypted secret store; refresh-token rotation and expiry metadata are written
          back to this auth document.
        </div>
      </div>
    </div>
  );
};

function AuthFields({
  auth,
  onChange,
  workspace,
  owner,
}: {
  auth: ApiAuthModel;
  onChange: (patch: Partial<ApiAuthModel>) => void;
  workspace: ApiWorkspace;
  owner: 'request' | 'collection';
}) {
  const update = (patch: Partial<ApiAuthModel>) => onChange(patch);

  if (auth.type === 'inherit' || auth.type === 'none') return null;
  if (auth.type === 'session') {
    return (
      <div className="max-w-[640px] text-[12px] leading-[1.45] text-[var(--htk-text-secondary)]">
        Uses the active collection session token for requests to its allowed origins. The session
        panel below the request lets you apply a token detected from a response or clear the
        active session.
      </div>
    );
  }
  if (auth.type === 'basic') {
    return (
      <div className="grid max-w-[560px] grid-cols-2 gap-3">
        <Field
          label="Username"
          value={auth.username}
          onChange={(username) => update({ username })}
        />
        <Field
          label="Password"
          value={auth.password}
          onChange={(password) => update({ password })}
          password
        />
      </div>
    );
  }
  if (auth.type === 'bearer') {
    return (
      <div className="max-w-[560px] space-y-2">
        <Field
          label="Token"
          value={auth.token}
          onChange={(token) => update({ token })}
          placeholder="Bearer token (a leading Bearer prefix is stripped)"
        />
        <Hint>
          Sent as <span className="font-mono">Authorization: Bearer …</span>.
        </Hint>
      </div>
    );
  }
  if (auth.type === 'apikey') {
    return (
      <div className="max-w-[560px] space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="Key"
            value={auth.apiKeyName}
            onChange={(apiKeyName) => update({ apiKeyName })}
            placeholder="X-Api-Key"
          />
          <Field
            label="Value"
            value={auth.apiKeyValue}
            onChange={(apiKeyValue) => update({ apiKeyValue })}
            password
          />
        </div>
        <div className="flex items-center gap-4">
          <Toggle
            checked={auth.apiKeyInHeader}
            onChange={(apiKeyInHeader) => update({ apiKeyInHeader })}
            label="Send in header"
          />
          <span className="text-[11px] text-[var(--htk-text-tertiary)]">
            {auth.apiKeyInHeader ? 'Added as a request header' : 'Appended as a query parameter'}
          </span>
        </div>
      </div>
    );
  }
  if (auth.type === 'jwtBearer') {
    const secretIsHmac = auth.jwtAlgorithm.startsWith('HS');
    return (
      <div className="max-w-[720px] space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <SelectField
            label="Algorithm"
            value={auth.jwtAlgorithm}
            onChange={(jwtAlgorithm) => update({ jwtAlgorithm })}
            options={JWT_ALGORITHMS}
          />
          <SelectField
            label="Add JWT to"
            value={auth.jwtAddTo}
            onChange={(value) => update({ jwtAddTo: value === 'query' ? 'query' : 'header' })}
            options={[
              { value: 'header', label: 'Header' },
              { value: 'query', label: 'Query param' },
            ]}
          />
          {auth.jwtAddTo === 'header' ? (
            <>
              <Field
                label="Header name"
                value={auth.jwtHeaderName}
                onChange={(jwtHeaderName) => update({ jwtHeaderName })}
                placeholder="Authorization"
              />
              <Field
                label="Prefix"
                value={auth.jwtPrefix}
                onChange={(jwtPrefix) => update({ jwtPrefix })}
                placeholder="Bearer (clear for bare token)"
              />
            </>
          ) : (
            <Field
              label="Query parameter"
              value={auth.jwtQueryParam}
              onChange={(jwtQueryParam) => update({ jwtQueryParam })}
              placeholder="token"
            />
          )}
          <div className="col-span-2">
            {secretIsHmac ? (
              <>
                <Field
                  label="Secret"
                  value={auth.jwtSecret}
                  onChange={(jwtSecret) => update({ jwtSecret })}
                  password
                  placeholder="Shared secret"
                />
                <div className="mt-2">
                  <Toggle
                    checked={auth.jwtSecretBase64}
                    onChange={(jwtSecretBase64) => update({ jwtSecretBase64 })}
                    label="Secret is base64-encoded"
                  />
                </div>
              </>
            ) : (
              <JsonField
                label="Private key (PKCS#8 PEM or JWK)"
                value={auth.jwtSecret}
                onChange={(jwtSecret) => update({ jwtSecret })}
                rows={4}
                placeholder={'-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'}
              />
            )}
          </div>
        </div>
        <JsonField
          label="Payload (JSON)"
          value={auth.jwtPayload}
          onChange={(jwtPayload) => update({ jwtPayload })}
          rows={6}
          placeholder='{\n  "sub": "user-123",\n  "exp": "{{expiresIn:15m}}"\n}'
        />
        <JsonField
          label="JWT headers (JSON)"
          value={auth.jwtHeaders}
          onChange={(jwtHeaders) => update({ jwtHeaders })}
          rows={3}
          placeholder='{"kid": "key-1"}'
        />
        <Hint>
          Top-level <span className="font-mono">iat</span> is filled in when missing;
          <span className="font-mono"> {'{{expiresIn:<n><s|m|h|d>}}'} </span> is replaced relative to
          the send time. A new token is signed for every send.
        </Hint>
      </div>
    );
  }
  if (auth.type === 'oauth2') {
    return <OAuth2Fields auth={auth} update={update} workspace={workspace} owner={owner} />;
  }
  if (auth.type === 'digest') {
    return (
      <div className="max-w-[640px] space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="Username"
            value={auth.username}
            onChange={(username) => update({ username })}
          />
          <Field
            label="Password"
            value={auth.password}
            onChange={(password) => update({ password })}
            password
          />
          <SelectField
            label="Algorithm"
            value={auth.digestAlgorithm}
            onChange={(digestAlgorithm) => update({ digestAlgorithm })}
            options={[
              { value: 'MD5', label: 'MD5' },
              { value: 'MD5-sess', label: 'MD5-sess' },
              { value: 'SHA-256', label: 'SHA-256' },
              { value: 'SHA-256-sess', label: 'SHA-256-sess' },
              { value: 'SHA-512-256', label: 'SHA-512-256' },
              { value: 'SHA-512-256-sess', label: 'SHA-512-256-sess' },
            ]}
          />
          <SelectField
            label="QOP"
            value={auth.digestQop}
            onChange={(digestQop) => update({ digestQop: digestQop === 'auth-int' ? 'auth-int' : 'auth' })}
            options={[
              { value: 'auth', label: 'auth' },
              { value: 'auth-int', label: 'auth-int (signs the body)' },
            ]}
          />
        </div>
        <Toggle
          checked={auth.digestDisableRetry}
          onChange={(digestDisableRetry) => update({ digestDisableRetry })}
          label="Disable retry (return the first 401 so you can inspect the challenge)"
        />
        <Hint>
          The request engine answers the server&apos;s <span className="font-mono">401</span>{' '}
          challenge and replays the request. The challenge&apos;s algorithm and QOP win when the
          server advertises them.
        </Hint>
      </div>
    );
  }
  if (auth.type === 'ntlm') {
    return (
      <div className="max-w-[640px] space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="Username"
            value={auth.username}
            onChange={(username) => update({ username })}
            placeholder="jdoe or DOMAIN\jdoe"
          />
          <Field
            label="Password"
            value={auth.password}
            onChange={(password) => update({ password })}
            password
          />
          <Field
            label="Domain"
            value={auth.ntlmDomain}
            onChange={(ntlmDomain) => update({ ntlmDomain })}
            placeholder="CORP"
          />
          <Field
            label="Workstation"
            value={auth.ntlmWorkstation}
            onChange={(ntlmWorkstation) => update({ ntlmWorkstation })}
            placeholder="Optional client name"
          />
        </div>
        <Hint>
          Completes the NTLMv2 three-message handshake over a single HTTP/1.1 connection. If the
          username is written as <span className="font-mono">DOMAIN\user</span>, leave the domain
          blank.
        </Hint>
      </div>
    );
  }
  if (auth.type === 'oauth1') {
    const rsa = auth.oauth1SignatureMethod.startsWith('RSA-');
    return (
      <div className="max-w-[720px] space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="Consumer key"
            value={auth.oauth1ConsumerKey}
            onChange={(oauth1ConsumerKey) => update({ oauth1ConsumerKey })}
          />
          <Field
            label="Consumer secret"
            value={auth.oauth1ConsumerSecret}
            onChange={(oauth1ConsumerSecret) => update({ oauth1ConsumerSecret })}
            password
          />
          <Field
            label="Access token"
            value={auth.oauth1Token}
            onChange={(oauth1Token) => update({ oauth1Token })}
          />
          <Field
            label="Token secret"
            value={auth.oauth1TokenSecret}
            onChange={(oauth1TokenSecret) => update({ oauth1TokenSecret })}
            password
          />
          <SelectField
            label="Signature method"
            value={auth.oauth1SignatureMethod}
            onChange={(oauth1SignatureMethod) => update({ oauth1SignatureMethod })}
            options={[
              'HMAC-SHA1',
              'HMAC-SHA256',
              'HMAC-SHA512',
              'PLAINTEXT',
              'RSA-SHA1',
              'RSA-SHA256',
              'RSA-SHA512',
            ].map((value) => ({ value, label: value }))}
          />
          <SelectField
            label="Add params to"
            value={auth.oauth1AddTo}
            onChange={(value) => update({ oauth1AddTo: value === 'body' ? 'body' : 'header' })}
            options={[
              { value: 'header', label: 'Authorization header' },
              { value: 'body', label: 'Request body (form-urlencoded)' },
            ]}
          />
          <Field
            label="Realm"
            value={auth.oauth1Realm}
            onChange={(oauth1Realm) => update({ oauth1Realm })}
            placeholder="Optional"
          />
        </div>
        {rsa ? (
          <JsonField
            label="RSA private key (PKCS#8 or PKCS#1 PEM)"
            value={auth.oauth1PrivateKey}
            onChange={(oauth1PrivateKey) => update({ oauth1PrivateKey })}
            rows={4}
            placeholder={'-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'}
          />
        ) : null}
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <Toggle
            checked={auth.oauth1IncludeBodyHash}
            onChange={(oauth1IncludeBodyHash) => update({ oauth1IncludeBodyHash })}
            label="Include body hash"
          />
          <Toggle
            checked={auth.oauth1AddEmptyParams}
            onChange={(oauth1AddEmptyParams) => update({ oauth1AddEmptyParams })}
            label="Sign empty parameters"
          />
          <Toggle
            checked={auth.oauth1EncodeHeader}
            onChange={(oauth1EncodeHeader) => update({ oauth1EncodeHeader })}
            label="Double-encode header parameters"
          />
        </div>
        <Hint>
          Nonce, timestamp, version and signature are generated for every send. Use body placement
          only with form-urlencoded POST/PUT/PATCH bodies.
        </Hint>
      </div>
    );
  }
  if (auth.type === 'hawk') {
    return (
      <div className="max-w-[720px] space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="Hawk auth ID"
            value={auth.hawkAuthId}
            onChange={(hawkAuthId) => update({ hawkAuthId })}
          />
          <Field
            label="Hawk auth key"
            value={auth.hawkAuthKey}
            onChange={(hawkAuthKey) => update({ hawkAuthKey })}
            password
          />
          <SelectField
            label="Algorithm"
            value={auth.hawkAlgorithm}
            onChange={(hawkAlgorithm) => update({ hawkAlgorithm })}
            options={[
              { value: 'sha256', label: 'SHA-256' },
              { value: 'sha1', label: 'SHA-1' },
            ]}
          />
          <Field
            label="User label"
            value={auth.hawkUser}
            onChange={(hawkUser) => update({ hawkUser })}
            placeholder="Local reference only"
          />
          <Field
            label="Nonce"
            value={auth.hawkNonce}
            onChange={(hawkNonce) => update({ hawkNonce })}
            placeholder="Generated per request"
          />
          <Field
            label="Timestamp"
            value={auth.hawkTimestamp}
            onChange={(hawkTimestamp) => update({ hawkTimestamp })}
            placeholder="Unix seconds; generated per request"
          />
          <Field
            label="ext"
            value={auth.hawkExt}
            onChange={(hawkExt) => update({ hawkExt })}
            placeholder="Optional application data"
          />
          <Field
            label="app"
            value={auth.hawkApp}
            onChange={(hawkApp) => update({ hawkApp })}
            placeholder="Optional Oz application ID"
          />
          <Field
            label="dlg"
            value={auth.hawkDlg}
            onChange={(hawkDlg) => update({ hawkDlg })}
            placeholder="Delegated-by app (requires app)"
          />
        </div>
        <Toggle
          checked={auth.hawkIncludePayloadHash}
          onChange={(hawkIncludePayloadHash) => update({ hawkIncludePayloadHash })}
          label="Include payload hash"
        />
        <Hint>
          Generates <span className="font-mono">Authorization: Hawk …</span> with a fresh nonce and
          MAC over method, path, host, port, ext and optionally the body.
        </Hint>
      </div>
    );
  }
  if (auth.type === 'awsSignature') {
    return (
      <div className="max-w-[720px] space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="Access key ID"
            value={auth.awsAccessKey}
            onChange={(awsAccessKey) => update({ awsAccessKey })}
            placeholder="AKIA… or leave blank for profile/env"
          />
          <Field
            label="Secret access key"
            value={auth.awsSecretKey}
            onChange={(awsSecretKey) => update({ awsSecretKey })}
            password
          />
          <Field
            label="Session token"
            value={auth.awsSessionToken}
            onChange={(awsSessionToken) => update({ awsSessionToken })}
            password
            placeholder="Optional (STS / temporary credentials)"
          />
          <Field
            label="Profile name"
            value={auth.awsProfile}
            onChange={(awsProfile) => update({ awsProfile })}
            placeholder="~/.aws/credentials profile"
          />
          <Field
            label="Region"
            value={auth.awsRegion}
            onChange={(awsRegion) => update({ awsRegion })}
            placeholder="us-east-1"
          />
          <Field
            label="Service"
            value={auth.awsService}
            onChange={(awsService) => update({ awsService })}
            placeholder="execute-api"
          />
          <SelectField
            label="Attachment"
            value={auth.awsAttachment}
            onChange={(value) =>
              update({ awsAttachment: value === 'presigned' ? 'presigned' : 'header' })
            }
            options={[
              { value: 'header', label: 'Live request (Authorization header)' },
              { value: 'presigned', label: 'Presigned URL (query string)' },
            ]}
          />
          {auth.awsAttachment === 'presigned' ? (
            <Field
              label="Expiry (seconds)"
              value={auth.awsExpiry}
              onChange={(awsExpiry) => update({ awsExpiry })}
              placeholder="3600"
            />
          ) : null}
        </div>
        <Hint>
          Signs with AWS Signature Version 4. Form fields take precedence; environment variables
          and the named credentials profile can supply credentials when the fields are empty.
          Presigned mode signs the URL and attaches the query parameters instead of an
          Authorization header.
        </Hint>
      </div>
    );
  }
  if (auth.type === 'akamaiEdgeGrid') {
    return (
      <div className="max-w-[720px] space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="Client token"
            value={auth.edgeGridClientToken}
            onChange={(edgeGridClientToken) => update({ edgeGridClientToken })}
          />
          <Field
            label="Access token"
            value={auth.edgeGridAccessToken}
            onChange={(edgeGridAccessToken) => update({ edgeGridAccessToken })}
          />
          <Field
            label="Client secret"
            value={auth.edgeGridClientSecret}
            onChange={(edgeGridClientSecret) => update({ edgeGridClientSecret })}
            password
          />
          <Field
            label="Header prefix"
            value={auth.edgeGridHeaderPrefix}
            onChange={(edgeGridHeaderPrefix) => update({ edgeGridHeaderPrefix })}
            placeholder="EG1-HMAC-SHA256"
          />
          <Field
            label="Timestamp"
            value={auth.edgeGridTimestamp}
            onChange={(edgeGridTimestamp) => update({ edgeGridTimestamp })}
            placeholder="Generated when blank"
          />
          <Field
            label="Nonce"
            value={auth.edgeGridNonce}
            onChange={(edgeGridNonce) => update({ edgeGridNonce })}
            placeholder="Generated when blank"
          />
        </div>
        <Hint>
          Generates the <span className="font-mono">EG1-HMAC-SHA256</span> Authorization header
          from the content hash and canonical request.
        </Hint>
      </div>
    );
  }
  if (auth.type === 'asap') {
    return (
      <div className="max-w-[720px] space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <SelectField
            label="Algorithm"
            value={auth.asapAlgorithm}
            onChange={(asapAlgorithm) => update({ asapAlgorithm })}
            options={['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512'].map(
              (value) => ({ value, label: value }),
            )}
          />
          <Field
            label="Expiry (seconds)"
            value={auth.asapExpiry}
            onChange={(asapExpiry) => update({ asapExpiry })}
            placeholder="3600"
          />
          <Field
            label="Issuer"
            value={auth.asapIssuer}
            onChange={(asapIssuer) => update({ asapIssuer })}
          />
          <Field
            label="Audience"
            value={auth.asapAudience}
            onChange={(asapAudience) => update({ asapAudience })}
            placeholder="Resource server identifier"
          />
          <Field
            label="Key ID"
            value={auth.asapKeyId}
            onChange={(asapKeyId) => update({ asapKeyId })}
          />
          <Field
            label="Subject"
            value={auth.asapSubject}
            onChange={(asapSubject) => update({ asapSubject })}
            placeholder="Optional (defaults to issuer)"
          />
        </div>
        <JsonField
          label="Private key (PKCS#8 PEM, JWK or base64 DER)"
          value={auth.asapPrivateKey}
          onChange={(asapPrivateKey) => update({ asapPrivateKey })}
          rows={4}
          placeholder={'-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'}
        />
        <JsonField
          label="Additional claims (JSON)"
          value={auth.asapAdditionalClaims}
          onChange={(asapAdditionalClaims) => update({ asapAdditionalClaims })}
          rows={3}
          placeholder='{"custom": "claim"}'
        />
        <Hint>
          Signs a short-lived ASAP JWT with <span className="font-mono">iss</span>,{' '}
          <span className="font-mono">aud</span>, <span className="font-mono">iat</span>,{' '}
          <span className="font-mono">exp</span> and <span className="font-mono">jti</span> claims
          and sends it as <span className="font-mono">Authorization: Bearer …</span>.
        </Hint>
      </div>
    );
  }
  // custom
  return (
    <div className="max-w-[640px] space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <Field
          label="Header name"
          value={auth.customHeaderName}
          onChange={(customHeaderName) => update({ customHeaderName })}
          placeholder="Authorization"
        />
        <Field
          label="Header value"
          value={auth.customHeaderValue}
          onChange={(customHeaderValue) => update({ customHeaderValue })}
          placeholder="Token abc123"
        />
      </div>
      <Hint>
        Sends a raw header exactly as configured (variables such as{' '}
        <span className="font-mono">{'{{token}}'}</span> are resolved first). Useful for vendor
        schemes like <span className="font-mono">Token</span>,{' '}
        <span className="font-mono">ApiKey</span>, <span className="font-mono">AWS4-HMAC</span> or
        WSSE headers.
      </Hint>
    </div>
  );
}

export function AuthTab({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;
  if (!request || !collection) return null;
  const auth = request.auth;
  const updateRequestAuth = (patch: Partial<ApiAuthModel>) =>
    workspace.updateSelectedRequest((current) => ({
      ...current,
      auth: { ...current.auth, ...patch },
    }));
  const updateCollectionAuth = (patch: Partial<ApiAuthModel>) =>
    workspace.updateSelectedCollection((current) => ({
      ...current,
      auth: { ...current.auth, ...patch },
    }));
  const effective =
    auth.type === 'inherit' && collection.auth.type !== 'inherit'
      ? collection.auth
      : auth;

  return (
    <div className="space-y-4 p-3">
      <div className="flex max-w-[560px] flex-wrap items-center gap-3">
        <label className="block">
          <Label className="mb-1 block">Request auth</Label>
          <Select
            value={auth.type}
            onChange={(value) => updateRequestAuth({ type: value })}
            options={AUTH_OPTIONS}
            className="h-8 min-w-[220px]"
          />
        </label>
        <div className="pt-4">
          <span
            className={cn(
              'rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase',
              authIsConfigured(effective)
                ? 'border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                : 'border-[var(--htk-hairline)] text-[var(--htk-text-tertiary)]',
            )}
          >
            {authIsConfigured(effective) ? 'configured' : 'not configured'}
          </span>
        </div>
      </div>

      {auth.type === 'inherit' ? (
        <div className="max-w-[760px] space-y-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
          <div className="text-[12px] text-[var(--htk-text-secondary)]">
            This request inherits the collection-level auth
            {collection.auth.type === 'inherit'
              ? ' (the collection itself inherits nothing).'
              : `: ${collection.auth.type}.`}
          </div>
          <div className="flex items-center gap-3">
            <label className="block">
              <Label className="mb-1 block">Collection auth</Label>
              <Select
                value={collection.auth.type}
                onChange={(value) => updateCollectionAuth({ type: value })}
                options={AUTH_OPTIONS}
                className="h-8 min-w-[220px]"
              />
            </label>
          </div>
          <AuthFields
            auth={collection.auth}
            onChange={updateCollectionAuth}
            workspace={workspace}
            owner="collection"
          />
        </div>
      ) : (
        <AuthFields auth={auth} onChange={updateRequestAuth} workspace={workspace} owner="request" />
      )}
      <div className="text-[11px] text-[var(--htk-text-tertiary)]">
        Secrets stay local; variable references like {'{{token}}'} are resolved from the request,
        environment, collection and globals scopes when sending. Signed schemes generate fresh
        tokens/signatures on every send.
      </div>
    </div>
  );
}
