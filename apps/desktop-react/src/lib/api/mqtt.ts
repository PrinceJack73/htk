import type {
  MqttConnectParams,
  MqttConnectResult,
  MqttEventRow,
  MqttPayloadEncoding,
  MqttPublishParams,
  MqttSubackRow,
  MqttSubscribeParams,
  MqttUnsubackRow,
  MqttUnsubscribeParams,
  MqttUserProperty,
} from '@shared/contract';
import {
  decodeMqttPayloadInput,
  mqttBase64ToBytes,
  mqttBytesToBase64,
  mqttBytesToHex,
  mqttReasonName,
  parseMqttBrokerUrl,
  validateMqttBrokerUrl,
  validateMqttTopicFilter,
  validateMqttTopicName,
  type MqttQos,
} from '@shared/mqtt-protocol';
import {
  newId,
  type KeyValue,
  type MqttMessageModel,
  type MqttSubscriptionModel,
  type RequestModel,
} from '../api-model';

export { decodeMqttPayloadInput, parseMqttBrokerUrl, validateMqttBrokerUrl };

export interface MqttConnectBuild {
  params: MqttConnectParams | null;
  error: string | null;
}

function validateUint(
  value: number,
  label: string,
  min: number,
  max: number,
): string | null {
  if (!Number.isInteger(value) || value < min || value > max) {
    return `${label} must be a whole number between ${min} and ${max}.`;
  }
  return null;
}

function userPropertiesFromRows(rows: KeyValue[]): MqttUserProperty[] {
  return rows
    .filter((row) => row.enabled && row.key.trim() !== '')
    .map((row) => ({ key: row.key.trim(), value: row.value }));
}

export function buildMqttConnectParams(
  request: RequestModel,
  resolve: (value: string) => string,
): MqttConnectBuild {
  const url = resolve(request.url).trim();
  const urlError = validateMqttBrokerUrl(url);
  if (urlError) return { params: null, error: urlError };
  const clientId = resolve(request.body.mqttClientId).trim();
  const username = resolve(request.body.mqttUsername);
  const password = resolve(request.body.mqttPassword);
  if (password.length > 0 && username.length === 0) {
    return {
      params: null,
      error: 'MQTT password requires a username.',
    };
  }
  const keepaliveRaw = Number(request.body.mqttKeepalive);
  if (
    !Number.isFinite(keepaliveRaw) ||
    !Number.isInteger(keepaliveRaw) ||
    keepaliveRaw < 0 ||
    keepaliveRaw > 65535
  ) {
    return {
      params: null,
      error: 'MQTT keepalive must be a whole number between 0 and 65535 seconds.',
    };
  }
  const protocolVersion =
    request.body.mqttProtocolVersion === 5 ? 5 : 4;
  const authenticationMethod = resolve(
    request.body.mqttAuthenticationMethod,
  ).trim();
  const authenticationData = resolve(
    request.body.mqttAuthenticationData,
  ).trim();
  if (
    protocolVersion !== 5 &&
    (authenticationMethod.length > 0 || authenticationData.length > 0)
  ) {
    return {
      params: null,
      error: 'MQTT enhanced authentication requires MQTT 5.0 (protocol level 5).',
    };
  }
  if (authenticationData.length > 0 && authenticationMethod.length === 0) {
    return {
      params: null,
      error: 'MQTT authentication data requires an authentication method.',
    };
  }
  if (authenticationMethod.includes('\u0000')) {
    return {
      params: null,
      error: 'MQTT authentication method cannot contain a null character.',
    };
  }
  if (authenticationData.length > 0) {
    try {
      const bytes = mqttBase64ToBytes(authenticationData);
      if (bytes.length > 0xffff) {
        return {
          params: null,
          error: 'MQTT authentication data exceeds 65535 bytes.',
        };
      }
    } catch (error) {
      return {
        params: null,
        error: `MQTT authentication data is invalid base64: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  if (protocolVersion === 5) {
    const sessionExpiry = Number(request.body.mqttSessionExpiryInterval);
    const sessionExpiryError = validateUint(
      sessionExpiry,
      'MQTT session expiry interval',
      0,
      0xffff_ffff,
    );
    if (sessionExpiryError) return { params: null, error: sessionExpiryError };
    const receiveMaximum = Number(request.body.mqttReceiveMaximum);
    const receiveError = validateUint(
      receiveMaximum,
      'MQTT receive maximum',
      1,
      65535,
    );
    if (receiveError) return { params: null, error: receiveError };
    const maximumPacketSize = Number(request.body.mqttMaximumPacketSize);
    const maxPacketError = validateUint(
      maximumPacketSize,
      'MQTT maximum packet size',
      0,
      0xffff_ffff,
    );
    if (maxPacketError) return { params: null, error: maxPacketError };
    const topicAliasMaximum = Number(request.body.mqttTopicAliasMaximum);
    const aliasError = validateUint(
      topicAliasMaximum,
      'MQTT topic alias maximum',
      0,
      65535,
    );
    if (aliasError) return { params: null, error: aliasError };
  }
  let will: MqttConnectParams['will'];
  if (request.body.mqttWillEnabled) {
    const topic = resolve(request.body.mqttWillTopic).trim();
    if (!topic) {
      return { params: null, error: 'Enter a will topic.' };
    }
    try {
      validateMqttTopicName(topic);
    } catch (error) {
      return {
        params: null,
        error: `Will topic: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const payload = resolve(request.body.mqttWillPayload);
    const payloadEncoding: MqttPayloadEncoding =
      request.body.mqttWillPayloadEncoding === 'base64' ||
      request.body.mqttWillPayloadEncoding === 'hex'
        ? request.body.mqttWillPayloadEncoding
        : 'text';
    try {
      decodeMqttPayloadInput(payload, payloadEncoding);
    } catch (error) {
      return {
        params: null,
        error: `Will payload: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const willQos = request.body.mqttWillQos;
    if (willQos !== 0 && willQos !== 1 && willQos !== 2) {
      return { params: null, error: 'Will QoS must be 0, 1 or 2.' };
    }
    const properties: NonNullable<MqttConnectParams['will']>['properties'] = {};
    if (protocolVersion === 5) {
      const delay = Number(request.body.mqttWillDelayInterval);
      const delayError = validateUint(
        delay,
        'Will delay interval',
        0,
        0xffff_ffff,
      );
      if (delayError) return { params: null, error: delayError };
      const expiry = Number(request.body.mqttWillMessageExpiryInterval);
      const expiryError = validateUint(
        expiry,
        'Will message expiry interval',
        0,
        0xffff_ffff,
      );
      if (expiryError) return { params: null, error: expiryError };
      if (delay > 0) properties.willDelayInterval = delay;
      if (expiry > 0) properties.messageExpiryInterval = expiry;
      const contentType = resolve(request.body.mqttWillContentType);
      if (contentType) properties.contentType = contentType;
      const responseTopic = resolve(request.body.mqttWillResponseTopic).trim();
      if (responseTopic) {
        try {
          validateMqttTopicName(responseTopic);
        } catch (error) {
          return {
            params: null,
            error: `Will response topic: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        properties.responseTopic = responseTopic;
      }
      const correlationData = resolve(request.body.mqttWillCorrelationData);
      if (correlationData) properties.correlationData = correlationData;
      const userProperties = userPropertiesFromRows(
        request.body.mqttWillUserProperties,
      );
      if (userProperties.length > 0) properties.userProperties = userProperties;
    }
    will = {
      topic,
      payload,
      payloadEncoding,
      qos: willQos as MqttQos,
      retain: request.body.mqttWillRetain,
      ...(Object.keys(properties).length > 0 ? { properties } : {}),
    };
  }
  const headers = request.headers
    .filter((header) => header.enabled && header.key.trim() !== '')
    .map((header) => ({
      name: resolve(header.key).trim(),
      value: resolve(header.value),
    }))
    .filter((header) => header.name !== '');
  const params: MqttConnectParams = {
    url,
    ...(headers.length ? { headers } : {}),
    ...(clientId ? { clientId } : {}),
    ...(username.length > 0 ? { username } : {}),
    ...(password.length > 0 ? { password } : {}),
    ...(authenticationMethod.length > 0
      ? { authenticationMethod }
      : {}),
    ...(authenticationData.length > 0 ? { authenticationData } : {}),
    keepalive: keepaliveRaw,
    protocolVersion,
    cleanSession: request.body.mqttCleanSession,
    ...(protocolVersion === 5
      ? {
          sessionExpiryInterval: request.body.mqttSessionExpiryInterval,
          receiveMaximum: request.body.mqttReceiveMaximum,
          ...(request.body.mqttMaximumPacketSize > 0
            ? { maximumPacketSize: request.body.mqttMaximumPacketSize }
            : {}),
          ...(request.body.mqttTopicAliasMaximum > 0
            ? { topicAliasMaximum: request.body.mqttTopicAliasMaximum }
            : {}),
        }
      : {}),
    ...(will ? { will } : {}),
    timeoutMs: request.settings.timeoutMs,
    verifyTls: request.settings.verifyTls,
  };
  return { error: null, params };
}

export interface MqttSubscribeBuild {
  params: MqttSubscribeParams | null;
  error: string | null;
}

export function buildMqttSubscribeParams(
  request: RequestModel,
  connectionId: string,
  resolve: (value: string) => string,
): MqttSubscribeBuild {
  const subscriptions: MqttSubscribeParams['subscriptions'] = [];
  for (const subscription of request.body.mqttSubscriptions) {
    if (!subscription.enabled) continue;
    const topic = resolve(subscription.topic).trim();
    if (!topic) continue;
    try {
      validateMqttTopicFilter(topic);
    } catch (error) {
      return {
        params: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    subscriptions.push({ topic, qos: subscription.qos });
  }
  if (subscriptions.length === 0) {
    return {
      params: null,
      error: 'Add at least one enabled subscription topic with a valid filter.',
    };
  }
  return {
    error: null,
    params: { connectionId, subscriptions },
  };
}

export interface MqttUnsubscribeBuild {
  params: MqttUnsubscribeParams | null;
  error: string | null;
}

export function buildMqttUnsubscribeParams(
  request: RequestModel | null,
  connectionId: string,
  topics: string[] | undefined,
  resolve: (value: string) => string,
): MqttUnsubscribeBuild {
  const rawTopics =
    topics && topics.length > 0
      ? topics
      : (request?.body.mqttSubscriptions ?? [])
          .filter((subscription) => subscription.enabled)
          .map((subscription) => subscription.topic);
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTopics) {
    const topic = resolve(String(raw ?? '')).trim();
    if (!topic) continue;
    try {
      validateMqttTopicFilter(topic);
    } catch (error) {
      return {
        params: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (seen.has(topic)) continue;
    seen.add(topic);
    resolved.push(topic);
  }
  if (resolved.length === 0) {
    return {
      params: null,
      error: 'Add at least one enabled subscription topic to unsubscribe from.',
    };
  }
  return { error: null, params: { connectionId, topics: resolved } };
}

export interface MqttPublishBuild {
  params: MqttPublishParams | null;
  error: string | null;
}

export function buildMqttPublishParams(
  request: RequestModel,
  connectionId: string,
  resolve: (value: string) => string,
): MqttPublishBuild {
  const topic = resolve(request.body.mqttPublishTopic).trim();
  if (!topic) return { params: null, error: 'Enter a publish topic.' };
  try {
    validateMqttTopicName(topic);
  } catch (error) {
    return {
      params: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const payload = resolve(request.body.mqttPublishPayload);
  const payloadEncoding: MqttPayloadEncoding =
    request.body.mqttPublishPayloadEncoding === 'base64' ||
    request.body.mqttPublishPayloadEncoding === 'hex'
      ? request.body.mqttPublishPayloadEncoding
      : 'text';
  try {
    decodeMqttPayloadInput(payload, payloadEncoding);
  } catch (error) {
    return {
      params: null,
      error:
        error instanceof Error
          ? `Publish payload: ${error.message}`
          : String(error),
    };
  }
  const qos = request.body.mqttPublishQos;
  if (qos !== 0 && qos !== 1 && qos !== 2) {
    return { params: null, error: 'Publish QoS must be 0, 1 or 2.' };
  }
  const params: MqttPublishParams = {
    connectionId,
    topic,
    payload,
    ...(payloadEncoding !== 'text' ? { payloadEncoding } : {}),
    qos: qos as MqttQos,
    retain: request.body.mqttPublishRetain,
  };
  if (request.body.mqttProtocolVersion === 5) {
    if (request.body.mqttPublishPayloadFormatIndicator) {
      params.payloadFormatIndicator = 1;
    }
    const expiry = Number(request.body.mqttPublishMessageExpiryInterval);
    const expiryError = validateUint(
      expiry,
      'Publish message expiry interval',
      0,
      0xffff_ffff,
    );
    if (expiryError) return { params: null, error: expiryError };
    if (expiry > 0) params.messageExpiryInterval = expiry;
    const contentType = resolve(request.body.mqttPublishContentType);
    if (contentType) params.contentType = contentType;
    const responseTopic = resolve(request.body.mqttPublishResponseTopic).trim();
    if (responseTopic) {
      try {
        validateMqttTopicName(responseTopic);
      } catch (error) {
        return {
          params: null,
          error: `Response topic: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      params.responseTopic = responseTopic;
    }
    const correlationData = resolve(request.body.mqttPublishCorrelationData);
    if (correlationData) params.correlationData = correlationData;
    const topicAlias = Number(request.body.mqttPublishTopicAlias);
    const aliasError = validateUint(
      topicAlias,
      'Publish topic alias',
      0,
      65535,
    );
    if (aliasError) return { params: null, error: aliasError };
    if (topicAlias > 0) params.topicAlias = topicAlias;
    const userProperties = userPropertiesFromRows(
      request.body.mqttPublishUserProperties,
    );
    if (userProperties.length > 0) params.userProperties = userProperties;
  }
  return { error: null, params };
}

export function makeMqttSubscription(topic = ''): MqttSubscriptionModel {
  return {
    id: newId('mqtts'),
    topic,
    qos: 0,
    enabled: true,
  };
}

export function makeMqttMessage(
  name = 'Saved message',
  init?: Partial<Omit<MqttMessageModel, 'id'>>,
): MqttMessageModel {
  return {
    id: newId('mqttm'),
    name: name.trim() || 'Saved message',
    topic: init?.topic ?? '',
    payload: init?.payload ?? '',
    payloadEncoding: init?.payloadEncoding ?? 'text',
    qos: init?.qos ?? 0,
    retain: init?.retain ?? false,
  };
}

export interface MqttBinaryPreview {
  size: number;
  base64: string;
  hex: string;
  truncated: boolean;
}

/** Build bounded base64/hex previews from raw base64 bytes for safe display. */
export function mqttBinaryPreview(
  payloadBase64: string,
  maxBytes = 2048,
): MqttBinaryPreview {
  let bytes: Uint8Array;
  try {
    bytes = mqttBase64ToBytes(payloadBase64);
  } catch {
    bytes = new TextEncoder().encode(String(payloadBase64 ?? ''));
  }
  const limit = Math.max(0, Math.floor(maxBytes));
  const slice = bytes.length > limit ? bytes.subarray(0, limit) : bytes;
  return {
    size: bytes.length,
    base64: mqttBytesToBase64(slice),
    hex: mqttBytesToHex(slice),
    truncated: bytes.length > limit,
  };
}

export function mqttRouteLabel(
  result: Pick<
    MqttConnectResult,
    'route' | 'proxyHost' | 'proxyPort' | 'fallbackReason'
  >,
): string {
  if (result.route === 'proxy') {
    const host = result.proxyHost || '127.0.0.1';
    return result.proxyPort
      ? `daemon proxy ${host}:${result.proxyPort}`
      : `daemon proxy ${host}`;
  }
  return 'direct';
}

export function mqttEventDirectionLabel(
  row: Pick<MqttEventRow, 'kind' | 'direction'>,
): string {
  if (row.kind === 'connect' || row.kind === 'close' || row.kind === 'error') {
    return 'system';
  }
  return row.direction === 'out' ? 'sent' : 'received';
}

export function mqttEventKindLabel(row: Pick<MqttEventRow, 'kind'>): string {
  switch (row.kind) {
    case 'message':
      return 'message';
    case 'sent':
      return 'sent';
    case 'control':
      return 'control';
    case 'connect':
      return 'connect';
    case 'close':
      return 'close';
    case 'error':
      return 'error';
  }
}

export function mqttEventPreview(row: MqttEventRow): string {
  if (row.kind === 'error') return row.error || 'MQTT error';
  if (row.kind === 'close') {
    return `Closed${row.code ? ` (${row.code})` : ''}${row.reason ? `: ${row.reason}` : ''}`;
  }
  if (row.kind === 'message' || row.kind === 'sent') {
    const qos = row.qos != null ? `QoS ${row.qos}` : '';
    const retain = row.retain ? ' retain' : '';
    const dup = row.dup ? ' DUP' : '';
    const payload =
      row.payloadFormat === 'binary'
        ? `[binary ${row.size ?? 0} bytes]`
        : (row.payload ?? '').replace(/\s+/g, ' ').trim();
    const compact = payload.length > 120 ? `${payload.slice(0, 120)}…` : payload;
    const props = row.propertiesText ? ` ${row.propertiesText}` : '';
    return `${row.topic ?? ''} ${qos}${retain}${dup} ${compact}${props}`.trim();
  }
  return row.text || row.reason || '';
}

export function formatMqttEventForCopy(row: MqttEventRow): string {
  const time = new Date(row.timestampMs).toISOString();
  const arrow =
    row.kind === 'error' || row.kind === 'close' || row.kind === 'connect'
      ? '•'
      : row.direction === 'out'
        ? '→'
        : '←';
  const meta: string[] = [];
  if (row.topic) meta.push(row.topic);
  if (row.qos != null && (row.kind === 'message' || row.kind === 'sent')) {
    meta.push(`qos=${row.qos}`);
  }
  if (row.retain) meta.push('retain');
  if (row.dup) meta.push('dup');
  if (row.packetId != null) meta.push(`id=${row.packetId}`);
  if (row.replayed) meta.push('replayed');
  if (row.propertiesText) meta.push(row.propertiesText);
  const payload =
    row.kind === 'message' || row.kind === 'sent'
      ? row.payloadFormat === 'binary' && row.payloadBase64
        ? `base64:${row.payloadBase64}`
        : row.payload ?? ''
      : row.kind === 'error'
        ? row.error ?? ''
        : row.kind === 'close'
          ? `${row.code ?? ''} ${row.reason ?? ''}`.trim()
          : row.text ?? row.reason ?? '';
  return `[${time}] ${arrow} ${row.kind}${meta.length ? ` ${meta.join(' ')}` : ''}${payload ? ` ${payload}` : ''}`;
}

export function summarizeMqttSubacks(rows: MqttSubackRow[]): string {
  const granted = rows.filter((row) => row.granted);
  const failed = rows.filter((row) => !row.granted);
  const parts: string[] = [];
  if (granted.length > 0) {
    parts.push(
      `Subscribed to ${granted
        .map((row) => `${row.topic} (QoS ${row.qos})`)
        .join(', ')}`,
    );
  }
  if (failed.length > 0) {
    parts.push(
      `Rejected: ${failed
        .map((row) => `${row.topic}${row.reason ? ` (${row.reason})` : ''}`)
        .join(', ')}`,
    );
  }
  return parts.join(' · ');
}

export function summarizeMqttUnsubacks(
  rows: MqttUnsubackRow[],
  topicCount = rows.length,
): string {
  const success = rows.filter((row) => row.success);
  const failed = rows.filter((row) => !row.success);
  const parts: string[] = [];
  if (success.length > 0 || failed.length === 0) {
    parts.push(`Unsubscribed from ${success.map((row) => row.topic).join(', ') || `${topicCount} topic(s)`}`);
  }
  if (failed.length > 0) {
    parts.push(
      `Failed: ${failed
        .map((row) =>
          row.reason
            ? `${row.topic} (${row.reason})`
            : `${row.topic} (${mqttReasonName(row.code) || row.code})`,
        )
        .join(', ')}`,
    );
  }
  return parts.join(' · ');
}
