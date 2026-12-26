import type {
  MqttConnectParams,
  MqttEventRow,
  MqttPublishParams,
  MqttSubackRow,
  MqttSubscribeParams,
} from '@shared/contract';
import {
  parseMqttBrokerUrl,
  validateMqttBrokerUrl,
  validateMqttTopicFilter,
  validateMqttTopicName,
  type MqttQos,
} from '@shared/mqtt-protocol';
import {
  newId,
  type MqttSubscriptionModel,
  type RequestModel,
} from '../api-model';

export { parseMqttBrokerUrl, validateMqttBrokerUrl };

export interface MqttConnectBuild {
  params: MqttConnectParams | null;
  error: string | null;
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
  const headers = request.headers
    .filter((header) => header.enabled && header.key.trim() !== '')
    .map((header) => ({
      name: resolve(header.key).trim(),
      value: resolve(header.value),
    }))
    .filter((header) => header.name !== '');
  return {
    error: null,
    params: {
      url,
      ...(headers.length ? { headers } : {}),
      ...(clientId ? { clientId } : {}),
      ...(username.length > 0 ? { username } : {}),
      ...(password.length > 0 ? { password } : {}),
      keepalive: keepaliveRaw,
      cleanSession: request.body.mqttCleanSession,
      timeoutMs: request.settings.timeoutMs,
      verifyTls: request.settings.verifyTls,
    },
  };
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
  const qos = request.body.mqttPublishQos;
  if (qos !== 0 && qos !== 1 && qos !== 2) {
    return { params: null, error: 'Publish QoS must be 0, 1 or 2.' };
  }
  return {
    error: null,
    params: {
      connectionId,
      topic,
      payload,
      qos: qos as MqttQos,
      retain: request.body.mqttPublishRetain,
    },
  };
}

export function makeMqttSubscription(topic = ''): MqttSubscriptionModel {
  return {
    id: newId('mqtts'),
    topic,
    qos: 0,
    enabled: true,
  };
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
      return 'publish';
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
    const payload = (row.payload ?? '').replace(/\s+/g, ' ').trim();
    const compact = payload.length > 120 ? `${payload.slice(0, 120)}…` : payload;
    return `${row.topic ?? ''} ${qos}${retain} ${compact}`.trim();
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
  if (row.packetId != null) meta.push(`id=${row.packetId}`);
  const payload =
    row.kind === 'message' || row.kind === 'sent'
      ? row.payload ?? ''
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
    parts.push(`Rejected: ${failed.map((row) => row.topic).join(', ')}`);
  }
  return parts.join(' · ');
}
