import type { ApiWorkspace } from '@/lib/use-api';
import {
  authIsConfigured,
  type ApiAuthModel,
} from '@/lib/api-model';
import { cn } from '@/lib/utils';
import { Input, Label, Select, Toggle } from './ui';

const AUTH_OPTIONS = [
  { value: 'inherit', label: 'Inherit from collection' },
  { value: 'session', label: 'Collection session' },
  { value: 'none', label: 'None' },
  { value: 'basic', label: 'Basic' },
  { value: 'bearer', label: 'Bearer' },
  { value: 'apikey', label: 'API key' },
  { value: 'oauth2', label: 'OAuth 2.0' },
  { value: 'digest', label: 'Digest' },
];

function Field({
  label,
  value,
  onChange,
  placeholder,
  password,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  password?: boolean;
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
    </label>
  );
}

function AuthFields({
  auth,
  onChange,
}: {
  auth: ApiAuthModel;
  onChange: (patch: Partial<ApiAuthModel>) => void;
}) {
  const update = (patch: Partial<ApiAuthModel>) => onChange(patch);
  if (auth.type === 'inherit' || auth.type === 'none') return null;
  if (auth.type === 'session') {
    return (
      <div className="text-[11.5px] leading-[1.45] text-[var(--htk-text-secondary)]">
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
  if (auth.type === 'digest') {
    return (
      <div className="max-w-[560px] space-y-3">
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
        </div>
        <div className="text-[11px] text-[var(--htk-text-tertiary)]">
          Digest credentials are passed to the request engine, which completes the challenge
          handshake.
        </div>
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
        <div className="text-[11px] text-[var(--htk-text-tertiary)]">
          Sent as <span className="font-mono">Authorization: Bearer …</span>.
        </div>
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
  // oauth2
  return (
    <div className="max-w-[620px] space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <Field
          label="Token URL"
          value={auth.oauthTokenUrl}
          onChange={(oauthTokenUrl) => update({ oauthTokenUrl })}
          placeholder="https://auth.example.com/oauth/token"
        />
        <div>
          <Label className="mb-1 block">Grant</Label>
          <Select
            value={auth.oauthGrant}
            onChange={(value) =>
              update({ oauthGrant: value as ApiAuthModel['oauthGrant'] })
            }
            options={[
              { value: 'clientCredentials', label: 'Client credentials' },
              { value: 'password', label: 'Password' },
              { value: 'refreshToken', label: 'Refresh token' },
            ]}
            className="h-7 w-full"
          />
        </div>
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
        />
        <Field
          label="Scope"
          value={auth.oauthScope}
          onChange={(oauthScope) => update({ oauthScope })}
          placeholder="read write"
        />
        {auth.oauthGrant === 'password' ? (
          <>
            <div />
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
          <>
            <div className="col-span-2">
              <Field
                label="Refresh token"
                value={auth.oauthRefreshToken}
                onChange={(oauthRefreshToken) => update({ oauthRefreshToken })}
                password
              />
            </div>
          </>
        ) : null}
      </div>
      <div className="space-y-1 font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
        {auth.oauthLastRefreshAt ? (
          <div>Last refreshed: {new Date(auth.oauthLastRefreshAt).toLocaleString()}</div>
        ) : null}
        {auth.oauthAccessTokenExpiresAt ? (
          <div>
            Access token expires:{' '}
            {new Date(auth.oauthAccessTokenExpiresAt).toLocaleString()}
          </div>
        ) : null}
        <div>
          The access token is exchanged when sending and kept in memory only; refresh-token
          rotation is written back to this auth document.
        </div>
      </div>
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
            className="h-8 min-w-[200px]"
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
        <div className="max-w-[640px] space-y-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
          <div className="text-[11.5px] text-[var(--htk-text-secondary)]">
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
                className="h-8 min-w-[200px]"
              />
            </label>
          </div>
          <AuthFields auth={collection.auth} onChange={updateCollectionAuth} />
        </div>
      ) : (
        <AuthFields auth={auth} onChange={updateRequestAuth} />
      )}
      <div className="text-[11px] text-[var(--htk-text-tertiary)]">
        Secrets stay local; variable references like {'{{token}}'} are resolved from the request,
        environment, collection and globals scopes when sending.
      </div>
    </div>
  );
}
