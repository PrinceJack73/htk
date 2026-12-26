import { describe, expect, it } from 'vitest';
import {
  addRequestToCollection,
  collectionToDocument,
  findRequest,
  makeNewRequest,
  parseCollection,
  requestAutoHeaders,
  resolveRequestStrings,
  updateRequest,
  validateRequestForSend,
} from './api-model';
import {
  buildSocketIoConnectParams,
  formatSocketIoEventForCopy,
  makeSocketIoEvent,
  parseSocketIoEventArgs,
  socketIoEventPreview,
  socketIoEventSummary,
} from './api/socketio';
import {
  buildMqttConnectParams,
  buildMqttPublishParams,
  buildMqttSubscribeParams,
  buildMqttUnsubscribeParams,
  formatMqttEventForCopy,
  makeMqttMessage,
  makeMqttSubscription,
  mqttBinaryPreview,
  mqttEventPreview,
  mqttRouteLabel,
  summarizeMqttSubacks,
  summarizeMqttUnsubacks,
} from './api/mqtt';
import {
  encodePostmanCollection,
  exportPostmanCollection,
  importPostmanCollection,
} from './api/importers/postman';
import {
  encodeRequestlyCollection,
  importRequestly,
} from './api/importers/requestly';
import postmanFixture from './__fixtures__/postman-socketio-mqtt.json';
import requestlyFixture from './__fixtures__/requestly-socketio-mqtt.json';

function baseCollection(id = 'col_proto') {
  return parseCollection({
    id,
    name: 'Protocols',
    document: JSON.stringify({ version: 3, id, name: 'Protocols', items: [] }),
    updatedAtUnixMs: 0,
  });
}

function collectionWithProtocols() {
  let collection = baseCollection();
  const sioAdded = addRequestToCollection(
    collection,
    'Socket.IO chat',
    false,
    null,
    false,
    false,
    true,
  );
  collection = sioAdded.collection;
  const sioRequest = sioAdded.request;
  const savedEvent = makeSocketIoEvent(
    'Join room',
    'join',
    '["general"]',
    '/chat',
    true,
  );
  collection = updateRequest(collection, sioRequest.id, (current) => ({
    ...current,
    url: 'http://{{host}}:3000',
    headers: [{ key: 'Authorization', value: 'Bearer {{token}}', enabled: true }],
    body: {
      ...current.body,
      socketioVersion: 'v3',
      socketioNamespaces: '/, /chat',
      socketioAuth: '{"token":"{{token}}"}',
      socketioEventNamespace: '/chat',
      socketioEventName: 'message',
      socketioEventArgs: '["hello", {"n": {{count}}}]',
      socketioEvents: [savedEvent],
    },
    settings: { ...current.settings, timeoutMs: 12345, verifyTls: false },
  }));

  const mqttAdded = addRequestToCollection(
    collection,
    'MQTT sensors',
    false,
    null,
    false,
    false,
    false,
    true,
  );
  collection = mqttAdded.collection;
  const mqttRequest = mqttAdded.request;
  collection = updateRequest(collection, mqttRequest.id, (current) => ({
    ...current,
    url: 'mqtts://{{host}}:8883',
    headers: [{ key: 'X-Client', value: '{{client}}', enabled: true }],
    body: {
      ...current.body,
      mqttClientId: 'htk-{{client}}',
      mqttUsername: '{{user}}',
      mqttPassword: '{{password}}',
      mqttKeepalive: 45,
      mqttCleanSession: false,
      mqttSubscriptions: [
        {
          id: 'sub1',
          topic: 'sensors/+/{{room}}',
          qos: 1,
          enabled: true,
        },
        { id: 'sub2', topic: 'ignored/#', qos: 2, enabled: false },
      ],
      mqttPublishTopic: 'cmd/{{room}}',
      mqttPublishPayload: '{"on":true,"token":"{{token}}"}',
      mqttPublishQos: 2,
      mqttPublishRetain: true,
    },
    settings: { ...current.settings, timeoutMs: 4321, verifyTls: false },
  }));

  return {
    collection,
    sioRequestId: sioRequest.id,
    mqttRequestId: mqttRequest.id,
    savedEvent,
  };
}

describe('Socket.IO and MQTT request model', () => {
  it('creates protocol requests with defaults and guards HTTP send/runner', () => {
    const sio = makeNewRequest('Socket', { socketio: true });
    expect(sio.body.mode).toBe('socketio');
    expect(sio.body.socketioVersion).toBe('v4');
    expect(sio.body.socketioNamespaces).toBe('/');
    expect(sio.body.socketioEventArgs).toBe('[]');
    expect(sio.body.socketioEvents).toEqual([]);
    expect(validateRequestForSend(sio)).toMatch(/Socket\.IO request workspace/i);
    expect(requestAutoHeaders(sio)).toEqual([]);

    const mqtt = makeNewRequest('Broker', { mqtt: true });
    expect(mqtt.body.mode).toBe('mqtt');
    expect(mqtt.body.mqttKeepalive).toBe(60);
    expect(mqtt.body.mqttCleanSession).toBe(true);
    expect(mqtt.body.mqttSubscriptions).toEqual([]);
    expect(mqtt.body.mqttPublishQos).toBe(0);
    expect(validateRequestForSend(mqtt)).toMatch(/MQTT request workspace/i);
    expect(requestAutoHeaders(mqtt)).toEqual([]);
  });

  it('persists Socket.IO and MQTT fields and round-trips snake_case documents', () => {
    const { collection, sioRequestId, mqttRequestId, savedEvent } =
      collectionWithProtocols();
    const sio = findRequest(collection, sioRequestId)!;
    const mqtt = findRequest(collection, mqttRequestId)!;
    expect(sio.body.socketioVersion).toBe('v3');
    expect(sio.body.socketioNamespaces).toBe('/, /chat');
    expect(sio.body.socketioEvents).toHaveLength(1);
    expect(sio.body.socketioEvents[0]).toEqual(savedEvent);
    expect(mqtt.body.mqttSubscriptions).toHaveLength(2);
    expect(mqtt.body.mqttPublishQos).toBe(2);
    expect(mqtt.body.mqttCleanSession).toBe(false);

    const document = collectionToDocument(collection);
    const raw = JSON.parse(document.document);
    expect(raw.items[0].body).toMatchObject({
      mode: 'socketio',
      socketio_version: 'v3',
      socketio_namespaces: '/, /chat',
      socketio_auth: '{"token":"{{token}}"}',
      socketio_event_namespace: '/chat',
      socketio_event_name: 'message',
      socketio_event_args: '["hello", {"n": {{count}}}]',
    });
    expect(raw.items[0].body.socketio_events[0]).toMatchObject({
      event: 'join',
      args: '["general"]',
      namespace: '/chat',
      ack: true,
    });
    expect(raw.items[1].body).toMatchObject({
      mode: 'mqtt',
      mqtt_client_id: 'htk-{{client}}',
      mqtt_username: '{{user}}',
      mqtt_password: '{{password}}',
      mqtt_keepalive: 45,
      mqtt_clean_session: false,
      mqtt_publish_topic: 'cmd/{{room}}',
      mqtt_publish_qos: 2,
      mqtt_publish_retain: true,
    });
    expect(raw.items[1].body.mqtt_subscriptions[0]).toMatchObject({
      topic: 'sensors/+/{{room}}',
      qos: 1,
      enabled: true,
    });

    const reloaded = parseCollection(document);
    const sioReloaded = findRequest(reloaded, sioRequestId)!;
    const mqttReloaded = findRequest(reloaded, mqttRequestId)!;
    expect(sioReloaded.body).toEqual(sio.body);
    expect(sioReloaded.settings).toMatchObject({ timeoutMs: 12345, verifyTls: false });
    expect(mqttReloaded.body).toEqual(mqtt.body);
    expect(mqttReloaded.settings).toMatchObject({ timeoutMs: 4321, verifyTls: false });
  });

  it('parses legacy camelCase, shorthand events and subscriptions', () => {
    const collection = parseCollection({
      id: 'col_legacy_proto',
      name: 'Legacy',
      document: JSON.stringify({
        version: 3,
        items: [
          {
            type: 'request',
            id: 'sio1',
            name: 'Socket.IO',
            url: 'http://localhost:3000',
            body: {
              mode: 'socketio',
              socketioVersion: 'eio3',
              socketioNamespaces: ['/', '/n'],
              socketioAuth: { token: 'x' },
              socketioEvents: ['tick', { event: 'ping', args: [1, 2], ack: true }],
            },
          },
          {
            type: 'request',
            id: 'mqtt1',
            name: 'MQTT',
            url: 'mqtt://localhost:1883',
            body: {
              mode: 'mqtt',
              mqttClientId: 'client',
              mqttKeepalive: 999999,
              mqttSubscriptions: ['a/#', { topic: 'b/+', qos: 7 }],
              mqttPublishQos: 1,
            },
          },
        ],
      }),
      updatedAtUnixMs: 0,
    });
    const sio = findRequest(collection, 'sio1')!;
    expect(sio.body.socketioVersion).toBe('v2');
    expect(sio.body.socketioNamespaces).toBe('/, /n');
    expect(sio.body.socketioAuth).toBe('{"token":"x"}');
    expect(sio.body.socketioEvents).toHaveLength(2);
    expect(sio.body.socketioEvents[0]).toMatchObject({
      event: 'tick',
      args: '[]',
      namespace: '/',
      ack: false,
    });
    expect(sio.body.socketioEvents[1]).toMatchObject({
      event: 'ping',
      args: '[1,2]',
      ack: true,
    });
    const mqtt = findRequest(collection, 'mqtt1')!;
    expect(mqtt.body.mqttKeepalive).toBe(65535);
    expect(mqtt.body.mqttSubscriptions).toEqual([
      { id: expect.any(String), topic: 'a/#', qos: 0, enabled: true },
      { id: expect.any(String), topic: 'b/+', qos: 0, enabled: true },
    ]);
    expect(mqtt.body.mqttPublishQos).toBe(1);
  });

  it('resolves collection variables in protocol fields and builds transport params', () => {
    const { collection, sioRequestId, mqttRequestId } = collectionWithProtocols();
    const sio = findRequest(collection, sioRequestId)!;
    const mqtt = findRequest(collection, mqttRequestId)!;
    const values: Record<string, string> = {
      host: 'realtime.test',
      token: 'secret',
      count: '3',
      client: 'device1',
      user: 'alice',
      password: 'pw',
      room: 'kitchen',
    };
    const resolve = (value: string) =>
      value.replace(/\{\{([^}]+)\}\}/g, (match, key: string) => values[key] ?? match);

    const resolvedSio = resolveRequestStrings(sio, resolve);
    expect(resolvedSio.url).toBe('http://realtime.test:3000');
    expect(resolvedSio.headers[0].value).toBe('Bearer secret');
    expect(resolvedSio.body.socketioAuth).toBe('{"token":"secret"}');
    expect(resolvedSio.body.socketioEventArgs).toBe('["hello", {"n": 3}]');
    expect(resolvedSio.body.socketioEvents[0].args).toBe('["general"]');

    const sioBuilt = buildSocketIoConnectParams(resolvedSio, resolve);
    expect(sioBuilt.error).toBeNull();
    expect(sioBuilt.params).toMatchObject({
      url: 'http://realtime.test:3000',
      version: 'v3',
      namespaces: ['/', '/chat'],
      auth: '{"token":"secret"}',
      timeoutMs: 12345,
      verifyTls: false,
      headers: [{ name: 'Authorization', value: 'Bearer secret' }],
    });

    const resolvedMqtt = resolveRequestStrings(mqtt, resolve);
    expect(resolvedMqtt.url).toBe('mqtts://realtime.test:8883');
    expect(resolvedMqtt.body.mqttClientId).toBe('htk-device1');
    expect(resolvedMqtt.body.mqttUsername).toBe('alice');
    expect(resolvedMqtt.body.mqttPassword).toBe('pw');
    expect(resolvedMqtt.body.mqttSubscriptions[0].topic).toBe('sensors/+/kitchen');
    expect(resolvedMqtt.body.mqttPublishTopic).toBe('cmd/kitchen');
    expect(resolvedMqtt.body.mqttPublishPayload).toBe(
      '{"on":true,"token":"secret"}',
    );
    const mqttBuilt = buildMqttConnectParams(resolvedMqtt, resolve);
    expect(mqttBuilt.error).toBeNull();
    expect(mqttBuilt.params).toMatchObject({
      url: 'mqtts://realtime.test:8883',
      clientId: 'htk-device1',
      username: 'alice',
      password: 'pw',
      keepalive: 45,
      cleanSession: false,
      timeoutMs: 4321,
      verifyTls: false,
      headers: [{ name: 'X-Client', value: 'device1' }],
    });
    const subBuilt = buildMqttSubscribeParams(resolvedMqtt, 'conn-1', resolve);
    expect(subBuilt.error).toBeNull();
    expect(subBuilt.params).toEqual({
      connectionId: 'conn-1',
      subscriptions: [{ topic: 'sensors/+/kitchen', qos: 1 }],
    });
    const pubBuilt = buildMqttPublishParams(resolvedMqtt, 'conn-1', resolve);
    expect(pubBuilt.error).toBeNull();
    expect(pubBuilt.params).toEqual({
      connectionId: 'conn-1',
      topic: 'cmd/kitchen',
      payload: '{"on":true,"token":"secret"}',
      qos: 2,
      retain: true,
    });
  });

  it('persists, resolves and import/exports Socket.IO transport and reconnect settings', () => {
    const added = addRequestToCollection(
      baseCollection('col_sio_settings'),
      'Settings test',
      false,
      null,
      false,
      false,
      true,
    );
    let collection = updateRequest(
      added.collection,
      added.request.id,
      (current) => ({
        ...current,
        url: 'http://{{host}}:3000',
        body: {
          ...current.body,
          socketioTransport: 'polling',
          socketioReconnect: true,
          socketioReconnectMaxAttempts: 7,
        },
      }),
    );
    const request = findRequest(collection, added.request.id)!;
    expect(request.body).toMatchObject({
      socketioTransport: 'polling',
      socketioReconnect: true,
      socketioReconnectMaxAttempts: 7,
    });
    const document = collectionToDocument(collection);
    const raw = JSON.parse(document.document);
    expect(raw.items[0].body).toMatchObject({
      socketio_transport: 'polling',
      socketio_reconnect: true,
      socketio_reconnect_max_attempts: 7,
    });
    const reloaded = parseCollection(document);
    expect(findRequest(reloaded, added.request.id)!.body).toEqual(request.body);

    const resolved = resolveRequestStrings(request, (value) =>
      value.replace('{{host}}', 'socket.test'),
    );
    const built = buildSocketIoConnectParams(resolved, (value) =>
      value.replace('{{host}}', 'socket.test'),
    );
    expect(built.error).toBeNull();
    expect(built.params).toMatchObject({
      transport: 'polling',
      reconnect: true,
      reconnectMaxAttempts: 7,
    });

    const legacy = parseCollection({
      id: 'col_sio_legacy_settings',
      name: 'Legacy',
      document: JSON.stringify({
        version: 3,
        items: [
          {
            type: 'request',
            id: 'sio_settings',
            name: 'Socket',
            url: 'http://localhost:3000',
            body: {
              mode: 'socketio',
              socketioTransport: 'ws',
              socketioReconnect: 1,
              socketioReconnectMaxAttempts: 999,
            },
          },
        ],
      }),
      updatedAtUnixMs: 0,
    });
    const legacyRequest = findRequest(legacy, 'sio_settings')!;
    expect(legacyRequest.body.socketioTransport).toBe('websocket');
    expect(legacyRequest.body.socketioReconnect).toBe(true);
    expect(legacyRequest.body.socketioReconnectMaxAttempts).toBe(100);

    const postman = exportPostmanCollection(collection);
    expect((postman as any).item[0].request._htk_socketio).toMatchObject({
      transport: 'polling',
      reconnect: true,
      reconnectMaxAttempts: 7,
    });
    const postmanImport = importPostmanCollection(encodePostmanCollection(collection));
    const postmanRequest = postmanImport.collection.items[0];
    if (postmanRequest.kind !== 'request') throw new Error('expected request');
    expect(postmanRequest.body).toMatchObject({
      socketioTransport: 'polling',
      socketioReconnect: true,
      socketioReconnectMaxAttempts: 7,
    });

    const warnings: string[] = [];
    const encoded = encodeRequestlyCollection(collection, warnings);
    const requestlyDoc = JSON.parse(encoded);
    const record = requestlyDoc.records.find(
      (entry: any) => entry.type === 'api' && entry.data?.type === 'socketio',
    );
    expect(record.data.request).toMatchObject({
      transport: 'polling',
      reconnect: true,
      reconnectMaxAttempts: 7,
    });
    const reimported = importRequestly(encoded);
    const requestlyRequest = reimported.collections[0].items[0];
    if (requestlyRequest.kind !== 'request') throw new Error('expected request');
    expect(requestlyRequest.body).toMatchObject({
      socketioTransport: 'polling',
      socketioReconnect: true,
      socketioReconnectMaxAttempts: 7,
    });
  });

  it('validates protocol inputs and formats transcript helpers', () => {
    const sio = makeNewRequest('Bad socket', { socketio: true, url: 'ftp://x' });
    expect(buildSocketIoConnectParams(sio, (value) => value).error).toMatch(/scheme/i);
    const badAuth = makeNewRequest('Bad auth', { socketio: true, url: 'http://x' });
    badAuth.body.socketioAuth = '[]';
    expect(buildSocketIoConnectParams(badAuth, (value) => value).error).toMatch(
      /object/i,
    );
    badAuth.body.socketioAuth = '{bad';
    expect(buildSocketIoConnectParams(badAuth, (value) => value).error).toMatch(
      /json/i,
    );
    expect(parseSocketIoEventArgs('')).toMatchObject({ args: [], error: null });
    expect(parseSocketIoEventArgs('{"a":1}').error).toMatch(/array/i);
    expect(parseSocketIoEventArgs('{bad').error).toMatch(/json/i);
    expect(parseSocketIoEventArgs('["a", 1]')).toMatchObject({
      args: ['a', 1],
      argsJson: '["a",1]',
      error: null,
    });

    const mqtt = makeNewRequest('Bad broker', { mqtt: true, url: 'http://x' });
    expect(buildMqttConnectParams(mqtt, (value) => value).error).toMatch(/scheme/i);
    mqtt.url = 'mqtt://x';
    mqtt.body.mqttPassword = 'pw';
    expect(buildMqttConnectParams(mqtt, (value) => value).error).toMatch(
      /password requires a username/i,
    );
    mqtt.body.mqttUsername = 'u';
    mqtt.body.mqttKeepalive = -1;
    expect(buildMqttConnectParams(mqtt, (value) => value).error).toMatch(/keepalive/i);
    mqtt.body.mqttKeepalive = 60;
    mqtt.body.mqttSubscriptions = [
      makeMqttSubscription('bad/#/topic'),
    ];
    expect(buildMqttSubscribeParams(mqtt, 'c', (value) => value).error).toMatch(
      /final/i,
    );
    mqtt.body.mqttPublishTopic = 'bad/+/topic';
    expect(buildMqttPublishParams(mqtt, 'c', (value) => value).error).toMatch(
      /wildcards/i,
    );

    const event = makeSocketIoEvent('', 'join', '', '/', false);
    expect(socketIoEventSummary(event)).toContain('/ · join([])');
    expect(
      socketIoEventPreview({
        connectionId: 'c',
        kind: 'ack',
        timestampMs: 0,
        ackId: 2,
        argsJson: '["ok"]',
      }),
    ).toBe('#2 ["ok"]');
    expect(
      formatSocketIoEventForCopy({
        connectionId: 'c',
        kind: 'event',
        timestampMs: Date.UTC(2026, 0, 1),
        direction: 'in',
        namespace: '/chat',
        event: 'message',
        argsJson: '["hi"]',
      }),
    ).toContain('[2026-01-01T00:00:00.000Z] ← event /chat message["hi"]');
    expect(
      mqttEventPreview({
        connectionId: 'c',
        kind: 'message',
        timestampMs: 0,
        direction: 'in',
        topic: 'a/b',
        qos: 1,
        retain: true,
        payload: 'hello',
      }),
    ).toBe('a/b QoS 1 retain hello');
    expect(
      formatMqttEventForCopy({
        connectionId: 'c',
        kind: 'sent',
        timestampMs: Date.UTC(2026, 0, 1),
        direction: 'out',
        topic: 'cmd',
        qos: 2,
        packetId: 4,
        payload: 'on',
      }),
    ).toContain('[2026-01-01T00:00:00.000Z] → sent cmd qos=2 id=4 on');
    expect(
      summarizeMqttSubacks([
        { topic: 'a/#', qos: 1, granted: true, code: 1 },
        { topic: 'b/#', qos: 0, granted: false, code: 0x80 },
      ]),
    ).toContain('Subscribed to a/# (QoS 1) · Rejected: b/#');
  });
});

describe('Postman Socket.IO and MQTT import/export', () => {
  it('imports Socket.IO and MQTT requests from the fixture', () => {
    const imported = importPostmanCollection(JSON.stringify(postmanFixture));
    expect(imported.warnings).toEqual([]);
    expect(imported.collection.items).toHaveLength(2);
    const sio = imported.collection.items[0];
    const mqtt = imported.collection.items[1];
    if (sio.kind !== 'request' || mqtt.kind !== 'request') {
      throw new Error('expected imported requests');
    }
    expect(sio.body.mode).toBe('socketio');
    expect(sio.url).toBe('http://localhost:3000/socket.io');
    expect(sio.headers.map((header) => header.key)).toEqual([
      'X-Trace',
      'Authorization',
    ]);
    expect(sio.body).toMatchObject({
      socketioVersion: 'v4',
      socketioNamespaces: '/, /chat',
      socketioAuth: '{"token":"{{token}}"}',
      socketioEventNamespace: '/chat',
      socketioEventName: 'message',
      socketioEventArgs: '["hello"]',
    });
    expect(sio.body.socketioEvents[0]).toMatchObject({
      id: 'sioe_fixture',
      event: 'join',
      args: '["general"]',
      namespace: '/chat',
      ack: true,
    });
    expect(sio.settings).toMatchObject({ timeoutMs: 5000, verifyTls: false });

    expect(mqtt.body.mode).toBe('mqtt');
    expect(mqtt.url).toBe('mqtt://broker.local:1883');
    expect(mqtt.body).toMatchObject({
      mqttClientId: 'htk-{{client}}',
      mqttUsername: 'sensor-user',
      mqttPassword: 'sensor-pass',
      mqttKeepalive: 30,
      mqttCleanSession: false,
      mqttPublishTopic: 'cmd/device',
      mqttPublishPayload: '{"on":true}',
      mqttPublishQos: 2,
      mqttPublishRetain: true,
    });
    expect(mqtt.body.mqttSubscriptions).toHaveLength(2);
    expect(mqtt.body.mqttSubscriptions[0]).toMatchObject({
      topic: 'sensors/#',
      qos: 1,
      enabled: true,
    });
    expect(mqtt.body.mqttSubscriptions[1].enabled).toBe(false);
    expect(mqtt.settings).toMatchObject({ timeoutMs: 4000, verifyTls: false });
  });

  it('exports and reimports Socket.IO and MQTT requests', () => {
    const { collection } = collectionWithProtocols();
    const exported = exportPostmanCollection(collection);
    const items = exported.item as any[];
    const sioExport = items[0];
    const mqttExport = items[1];
    expect(sioExport.request.protocol).toBe('socketio');
    expect(sioExport.request._htk_socketio).toMatchObject({
      version: 'v3',
      namespaces: '/, /chat',
      auth: '{"token":"{{token}}"}',
      eventName: 'message',
    });
    expect(sioExport.request._htk_socketio.events[0]).toMatchObject({
      event: 'join',
      args: '["general"]',
      ack: true,
    });
    expect(mqttExport.request.protocol).toBe('mqtt');
    expect(mqttExport.request._htk_mqtt).toMatchObject({
      clientId: 'htk-{{client}}',
      keepalive: 45,
      cleanSession: false,
      publishTopic: 'cmd/{{room}}',
      publishQos: 2,
      publishRetain: true,
    });

    const reimported = importPostmanCollection(encodePostmanCollection(collection));
    const sio = reimported.collection.items[0];
    const mqtt = reimported.collection.items[1];
    if (sio.kind !== 'request' || mqtt.kind !== 'request') {
      throw new Error('expected reimported requests');
    }
    expect(sio.body.socketioVersion).toBe('v3');
    expect(sio.body.socketioNamespaces).toBe('/, /chat');
    expect(sio.body.socketioAuth).toBe('{"token":"{{token}}"}');
    expect(sio.body.socketioEventArgs).toBe('["hello", {"n": {{count}}}]');
    expect(sio.body.socketioEvents[0]).toMatchObject({
      event: 'join',
      args: '["general"]',
      namespace: '/chat',
      ack: true,
    });
    expect(sio.settings).toMatchObject({ timeoutMs: 12345, verifyTls: false });
    expect(mqtt.body.mqttClientId).toBe('htk-{{client}}');
    expect(mqtt.body.mqttUsername).toBe('{{user}}');
    expect(mqtt.body.mqttPassword).toBe('{{password}}');
    expect(mqtt.body.mqttSubscriptions).toHaveLength(2);
    expect(mqtt.body.mqttSubscriptions[0]).toMatchObject({
      topic: 'sensors/+/{{room}}',
      qos: 1,
      enabled: true,
    });
    expect(mqtt.body.mqttPublishPayload).toBe('{"on":true,"token":"{{token}}"}');
    expect(mqtt.settings).toMatchObject({ timeoutMs: 4321, verifyTls: false });
  });
});

describe('Requestly Socket.IO and MQTT import/export', () => {
  it('imports Socket.IO and MQTT requests from the fixture', () => {
    const imported = importRequestly(JSON.stringify(requestlyFixture));
    expect(imported.warnings).toEqual([]);
    expect(imported.collections).toHaveLength(1);
    const items = imported.collections[0].items;
    expect(items).toHaveLength(2);
    const sio = items[0];
    const mqtt = items[1];
    if (sio.kind !== 'request' || mqtt.kind !== 'request') {
      throw new Error('expected imported requests');
    }
    expect(sio.body.mode).toBe('socketio');
    expect(sio.url).toBe('https://socket.test?env=prod');
    expect(sio.headers.map((header) => header.key)).toEqual(['X-Trace']);
    expect(sio.body).toMatchObject({
      socketioVersion: 'v3',
      socketioNamespaces: '/, /admin',
      socketioAuth: '{"token":"{{token}}"}',
      socketioEventNamespace: '/admin',
      socketioEventName: 'refresh',
      socketioEventArgs: '[1]',
    });
    expect(sio.body.socketioEvents[0]).toMatchObject({
      id: 'evt_1',
      event: 'refresh',
      args: '[1]',
      namespace: '/admin',
    });
    expect(mqtt.body.mode).toBe('mqtt');
    expect(mqtt.url).toBe('mqtt://broker.test:1883');
    expect(mqtt.headers.map((header) => header.key)).toEqual(['X-Client']);
    expect(mqtt.body).toMatchObject({
      mqttClientId: 'cid-{{client}}',
      mqttUsername: 'u',
      mqttPassword: 'p',
      mqttKeepalive: 30,
      mqttCleanSession: false,
      mqttPublishTopic: 'commands/reset',
      mqttPublishPayload: 'now',
      mqttPublishQos: 2,
      mqttPublishRetain: false,
    });
    expect(mqtt.body.mqttSubscriptions).toEqual([
      { id: expect.any(String), topic: 'telemetry/#', qos: 1, enabled: true },
      { id: expect.any(String), topic: 'muted/#', qos: 2, enabled: false },
    ]);
    expect(mqtt.settings).toMatchObject({ timeoutMs: 4000, verifyTls: false });
  });

  it('exports and reimports Socket.IO and MQTT requests', () => {
    const { collection, sioRequestId, mqttRequestId } = collectionWithProtocols();
    const warnings: string[] = [];
    const encoded = encodeRequestlyCollection(collection, warnings);
    expect(warnings).toEqual([]);
    const document = JSON.parse(encoded);
    const apiRecords = document.records.filter((record: any) => record.type === 'api');
    const sioRecord = apiRecords.find((record: any) => record.data.type === 'socketio');
    const mqttRecord = apiRecords.find((record: any) => record.data.type === 'mqtt');
    expect(sioRecord.data.request).toMatchObject({
      version: 'v3',
      namespaces: ['/', '/chat'],
      authPayload: '{"token":"{{token}}"}',
      eventName: 'message',
      eventArgs: '["hello", {"n": {{count}}}]',
    });
    expect(sioRecord.data.request.events[0]).toMatchObject({
      event: 'join',
      args: '["general"]',
      namespace: '/chat',
      ack: true,
    });
    expect(mqttRecord.data.request).toMatchObject({
      clientId: 'htk-{{client}}',
      keepalive: 45,
      cleanSession: false,
      publish: {
        topic: 'cmd/{{room}}',
        payload: '{"on":true,"token":"{{token}}"}',
        qos: 2,
        retain: true,
      },
    });

    const reimported = importRequestly(encoded);
    const importedSio = reimported.collections[0].items[0];
    const importedMqtt = reimported.collections[0].items[1];
    if (importedSio.kind !== 'request' || importedMqtt.kind !== 'request') {
      throw new Error('expected imported requests');
    }
    expect(importedSio.body.socketioVersion).toBe('v3');
    expect(importedSio.body.socketioNamespaces).toBe('/, /chat');
    expect(importedSio.body.socketioAuth).toBe('{"token":"{{token}}"}');
    expect(importedSio.body.socketioEvents[0]).toMatchObject({
      event: 'join',
      args: '["general"]',
      namespace: '/chat',
      ack: true,
    });
    expect(importedMqtt.body.mqttClientId).toBe('htk-{{client}}');
    expect(importedMqtt.body.mqttSubscriptions).toHaveLength(2);
    expect(importedMqtt.body.mqttSubscriptions[0]).toMatchObject({
      topic: 'sensors/+/{{room}}',
      qos: 1,
      enabled: true,
    });
    expect(importedMqtt.body.mqttPublishTopic).toBe('cmd/{{room}}');
    expect(importedMqtt.body.mqttPublishQos).toBe(2);
    expect(importedMqtt.body.mqttPublishRetain).toBe(true);
  });
});


function collectionWithMqtt5Fields() {
  let collection = baseCollection('col_mqtt5');
  const added = addRequestToCollection(
    collection,
    'MQTT 5 advanced',
    false,
    null,
    false,
    false,
    false,
    true,
  );
  collection = added.collection;
  const request = added.request;
  collection = updateRequest(collection, request.id, (current) => ({
    ...current,
    url: 'mqtts://{{host}}:8883',
    body: {
      ...current.body,
      mqttClientId: 'client-{{id}}',
      mqttProtocolVersion: 5,
      mqttAuthenticationMethod: 'SCRAM-SHA-256',
      mqttAuthenticationData: '{{authData}}',
      mqttCleanSession: false,
      mqttSessionExpiryInterval: 3600,
      mqttReceiveMaximum: 12,
      mqttMaximumPacketSize: 1048576,
      mqttTopicAliasMaximum: 8,
      mqttWillEnabled: true,
      mqttWillTopic: 'clients/{{id}}/status',
      mqttWillPayload: 'offline-{{id}}',
      mqttWillPayloadEncoding: 'text',
      mqttWillQos: 1,
      mqttWillRetain: true,
      mqttWillDelayInterval: 5,
      mqttWillMessageExpiryInterval: 60,
      mqttWillContentType: 'text/plain',
      mqttWillResponseTopic: 'will/{{id}}/reply',
      mqttWillCorrelationData: 'will-{{id}}',
      mqttWillUserProperties: [
        { key: 'env', value: '{{env}}', enabled: true },
        { key: 'ignored', value: 'x', enabled: false },
      ],
      mqttSubscriptions: [
        { id: 's1', topic: 'sensors/+/{{id}}', qos: 1, enabled: true },
        { id: 's2', topic: 'ignored/#', qos: 2, enabled: false },
      ],
      mqttPublishTopic: 'cmd/{{id}}',
      mqttPublishPayload: 'AQIDBA==',
      mqttPublishPayloadEncoding: 'base64',
      mqttPublishQos: 2,
      mqttPublishRetain: true,
      mqttPublishContentType: 'application/octet-stream',
      mqttPublishResponseTopic: 'reply/{{id}}',
      mqttPublishCorrelationData: 'corr-{{id}}',
      mqttPublishMessageExpiryInterval: 120,
      mqttPublishTopicAlias: 3,
      mqttPublishPayloadFormatIndicator: true,
      mqttPublishUserProperties: [
        { key: 'trace', value: '{{trace}}', enabled: true },
      ],
      mqttMessages: [
        makeMqttMessage('Binary preset', {
          topic: 'cmd/{{id}}',
          payload: 'AQIDBA==',
          payloadEncoding: 'base64',
          qos: 1,
          retain: true,
        }),
      ],
    },
    settings: { ...current.settings, timeoutMs: 2500 },
  }));
  return { collection, requestId: request.id };
}

describe('MQTT 5, will, binary payload and unsubscribe model support', () => {
  it('persists, resolves and builds MQTT 5 connect, will, publish and unsubscribe params', () => {
    const { collection, requestId } = collectionWithMqtt5Fields();
    const request = findRequest(collection, requestId)!;
    expect(request.body).toMatchObject({
      mqttProtocolVersion: 5,
      mqttAuthenticationMethod: 'SCRAM-SHA-256',
      mqttAuthenticationData: '{{authData}}',
      mqttSessionExpiryInterval: 3600,
      mqttReceiveMaximum: 12,
      mqttMaximumPacketSize: 1048576,
      mqttTopicAliasMaximum: 8,
      mqttWillEnabled: true,
      mqttWillPayloadEncoding: 'text',
      mqttPublishPayloadEncoding: 'base64',
      mqttPublishPayloadFormatIndicator: true,
      mqttPublishMessageExpiryInterval: 120,
      mqttPublishTopicAlias: 3,
    });

    const document = collectionToDocument(collection);
    const raw = JSON.parse(document.document);
    expect(raw.items[0].body).toMatchObject({
      mqtt_protocol_version: 5,
      mqtt_authentication_method: 'SCRAM-SHA-256',
      mqtt_authentication_data: '{{authData}}',
      mqtt_session_expiry_interval: 3600,
      mqtt_receive_maximum: 12,
      mqtt_maximum_packet_size: 1048576,
      mqtt_topic_alias_maximum: 8,
      mqtt_will_enabled: true,
      mqtt_will_topic: 'clients/{{id}}/status',
      mqtt_will_payload_encoding: 'text',
      mqtt_will_delay_interval: 5,
      mqtt_will_message_expiry_interval: 60,
      mqtt_will_content_type: 'text/plain',
      mqtt_will_response_topic: 'will/{{id}}/reply',
      mqtt_will_correlation_data: 'will-{{id}}',
      mqtt_publish_payload_encoding: 'base64',
      mqtt_publish_content_type: 'application/octet-stream',
      mqtt_publish_response_topic: 'reply/{{id}}',
      mqtt_publish_correlation_data: 'corr-{{id}}',
      mqtt_publish_message_expiry_interval: 120,
      mqtt_publish_topic_alias: 3,
      mqtt_publish_payload_format_indicator: true,
    });
    expect(raw.items[0].body.mqtt_messages[0]).toMatchObject({
      name: 'Binary preset',
      topic: 'cmd/{{id}}',
      payload: 'AQIDBA==',
      payload_encoding: 'base64',
      qos: 1,
      retain: true,
    });
    const reloaded = parseCollection(document);
    expect(findRequest(reloaded, requestId)!.body).toEqual(request.body);

    const values: Record<string, string> = {
      host: 'mqtt.example',
      id: '42',
      env: 'prod',
      trace: 't-1',
      authData: 'Y2hhbGxlbmdl',
    };
    const resolve = (value: string) =>
      value.replace(/\{\{([^}]+)\}\}/g, (match, key: string) => values[key] ?? match);
    const resolved = resolveRequestStrings(request, resolve);
    expect(resolved.body.mqttAuthenticationMethod).toBe('SCRAM-SHA-256');
    expect(resolved.body.mqttAuthenticationData).toBe('Y2hhbGxlbmdl');
    expect(resolved.body.mqttWillTopic).toBe('clients/42/status');
    expect(resolved.body.mqttWillPayload).toBe('offline-42');
    expect(resolved.body.mqttWillResponseTopic).toBe('will/42/reply');
    expect(resolved.body.mqttPublishPayload).toBe('AQIDBA==');
    expect(resolved.body.mqttPublishResponseTopic).toBe('reply/42');
    expect(resolved.body.mqttPublishUserProperties[0].value).toBe('t-1');
    expect(resolved.body.mqttMessages[0].topic).toBe('cmd/42');

    const connect = buildMqttConnectParams(resolved, resolve);
    expect(connect.error).toBeNull();
    expect(connect.params).toMatchObject({
      url: 'mqtts://mqtt.example:8883',
      protocolVersion: 5,
      authenticationMethod: 'SCRAM-SHA-256',
      authenticationData: 'Y2hhbGxlbmdl',
      cleanSession: false,
      sessionExpiryInterval: 3600,
      receiveMaximum: 12,
      maximumPacketSize: 1048576,
      topicAliasMaximum: 8,
      will: {
        topic: 'clients/42/status',
        payload: 'offline-42',
        payloadEncoding: 'text',
        qos: 1,
        retain: true,
        properties: {
          willDelayInterval: 5,
          messageExpiryInterval: 60,
          contentType: 'text/plain',
          responseTopic: 'will/42/reply',
          correlationData: 'will-42',
          userProperties: [{ key: 'env', value: 'prod' }],
        },
      },
    });

    const publish = buildMqttPublishParams(resolved, 'conn-1', resolve);
    expect(publish.error).toBeNull();
    expect(publish.params).toEqual({
      connectionId: 'conn-1',
      topic: 'cmd/42',
      payload: 'AQIDBA==',
      payloadEncoding: 'base64',
      qos: 2,
      retain: true,
      payloadFormatIndicator: 1,
      messageExpiryInterval: 120,
      contentType: 'application/octet-stream',
      responseTopic: 'reply/42',
      correlationData: 'corr-42',
      topicAlias: 3,
      userProperties: [{ key: 'trace', value: 't-1' }],
    });

    const unsubscribeAll = buildMqttUnsubscribeParams(
      resolved,
      'conn-1',
      undefined,
      resolve,
    );
    expect(unsubscribeAll.error).toBeNull();
    expect(unsubscribeAll.params).toEqual({
      connectionId: 'conn-1',
      topics: ['sensors/+/42'],
    });
    const unsubscribeExplicit = buildMqttUnsubscribeParams(
      resolved,
      'conn-1',
      ['bad/#/topic'],
      resolve,
    );
    expect(unsubscribeExplicit.params).toBeNull();
    expect(unsubscribeExplicit.error).toMatch(/final/i);

    const v4Request = makeNewRequest('MQTT 3.1.1', { mqtt: true });
    expect(v4Request.body).toMatchObject({
      mqttProtocolVersion: 4,
      mqttSessionExpiryInterval: 0,
      mqttReceiveMaximum: 65535,
      mqttWillEnabled: false,
      mqttPublishPayloadEncoding: 'text',
      mqttMessages: [],
    });
    const v4Publish = buildMqttPublishParams(
      { ...v4Request, body: { ...v4Request.body, mqttPublishTopic: 'a/b' } },
      'c',
      resolve,
    );
    expect(v4Publish.params).toEqual({
      connectionId: 'c',
      topic: 'a/b',
      payload: '',
      qos: 0,
      retain: false,
    });
  });

  it('validates will and binary payload inputs and formats binary previews', () => {
    const { collection, requestId } = collectionWithMqtt5Fields();
    const request = findRequest(collection, requestId)!;
    const resolve = (value: string) =>
      value.replace('{{authData}}', 'Y2hhbGxlbmdl');

    const badBase64 = {
      ...request,
      body: { ...request.body, mqttPublishPayload: 'not base64!' },
    };
    expect(buildMqttPublishParams(badBase64, 'c', resolve).error).toMatch(/base64/i);
    const badHexWill = {
      ...request,
      body: {
        ...request.body,
        mqttWillEnabled: true,
        mqttWillPayload: 'abc',
        mqttWillPayloadEncoding: 'hex' as const,
      },
    };
    expect(buildMqttConnectParams(badHexWill, resolve).error).toMatch(/hex/i);
    const missingWillTopic = {
      ...request,
      body: {
        ...request.body,
        mqttWillEnabled: true,
        mqttWillTopic: '',
      },
    };
    expect(buildMqttConnectParams(missingWillTopic, resolve).error).toMatch(/will topic/i);

    const preview = mqttBinaryPreview('AQIDBA==', 2);
    expect(preview).toEqual({
      size: 4,
      base64: 'AQI=',
      hex: '0102',
      truncated: true,
    });
    expect(mqttBinaryPreview('AQIDBA==', 0)).toMatchObject({
      size: 4,
      base64: '',
      hex: '',
      truncated: true,
    });
    expect(mqttBinaryPreview('AQIDBA==', 64)).toMatchObject({
      base64: 'AQIDBA==',
      hex: '01020304',
      truncated: false,
    });

    const preset = makeMqttMessage('  Replay  ', {
      payload: '00ff',
      payloadEncoding: 'hex',
      qos: 2,
    });
    expect(preset).toMatchObject({
      name: 'Replay',
      payload: '00ff',
      payloadEncoding: 'hex',
      qos: 2,
      retain: false,
      topic: '',
    });

    expect(
      summarizeMqttUnsubacks([
        { topic: 'a/#', success: true, code: 0 },
        { topic: 'b/#', success: false, code: 0x87, reason: 'Not authorized' },
      ]),
    ).toBe('Unsubscribed from a/# · Failed: b/# (Not authorized)');
    expect(
      mqttRouteLabel({
        route: 'proxy',
        proxyHost: '127.0.0.1',
        proxyPort: 8080,
      }),
    ).toBe('daemon proxy 127.0.0.1:8080');
    expect(mqttRouteLabel({ route: 'direct' })).toBe('direct');
  });

  it('round-trips MQTT 5 fields through Postman and Requestly import/export', () => {
    const { collection, requestId } = collectionWithMqtt5Fields();
    const request = findRequest(collection, requestId)!;

    const postman = exportPostmanCollection(collection) as any;
    expect(postman.item[0].request._htk_mqtt).toMatchObject({
      protocolVersion: 5,
      authenticationMethod: 'SCRAM-SHA-256',
      authenticationData: '{{authData}}',
      sessionExpiryInterval: 3600,
      receiveMaximum: 12,
      maximumPacketSize: 1048576,
      topicAliasMaximum: 8,
      will: {
        enabled: true,
        topic: 'clients/{{id}}/status',
        payload: 'offline-{{id}}',
        payloadEncoding: 'text',
        qos: 1,
        retain: true,
        delayInterval: 5,
        messageExpiryInterval: 60,
        contentType: 'text/plain',
        responseTopic: 'will/{{id}}/reply',
        correlationData: 'will-{{id}}',
      },
      publishPayloadEncoding: 'base64',
      publishContentType: 'application/octet-stream',
      publishResponseTopic: 'reply/{{id}}',
      publishCorrelationData: 'corr-{{id}}',
      publishMessageExpiryInterval: 120,
      publishTopicAlias: 3,
      publishPayloadFormatIndicator: true,
    });
    const reimportedPostman = importPostmanCollection(
      encodePostmanCollection(collection),
    );
    const pm = reimportedPostman.collection.items[0];
    if (pm.kind !== 'request') throw new Error('expected MQTT request');
    expect(pm.body).toEqual(request.body);

    const encodedRequestly = encodeRequestlyCollection(collection, []);
    const requestlyRecord = JSON.parse(encodedRequestly).records.find(
      (record: any) => record.type === 'api' && record.data.type === 'mqtt',
    );
    expect(requestlyRecord.data.request).toMatchObject({
      protocolVersion: 5,
      authenticationMethod: 'SCRAM-SHA-256',
      authenticationData: '{{authData}}',
      sessionExpiryInterval: 3600,
      will: {
        enabled: true,
        topic: 'clients/{{id}}/status',
        payloadEncoding: 'text',
        delayInterval: 5,
        messageExpiryInterval: 60,
      },
      messages: [
        {
          name: 'Binary preset',
          payload: 'AQIDBA==',
          payloadEncoding: 'base64',
          qos: 1,
          retain: true,
        },
      ],
      publish: {
        payloadEncoding: 'base64',
        contentType: 'application/octet-stream',
        responseTopic: 'reply/{{id}}',
        correlationData: 'corr-{{id}}',
        messageExpiryInterval: 120,
        topicAlias: 3,
        payloadFormatIndicator: true,
      },
    });
    const reimportedRequestly = importRequestly(encodedRequestly);
    const rl = reimportedRequestly.collections[0].items[0];
    if (rl.kind !== 'request') throw new Error('expected MQTT request');
    expect(rl.body).toEqual(request.body);
  });

  it('validates MQTT enhanced authentication fields when building connect parameters', () => {
    const { collection, requestId } = collectionWithMqtt5Fields();
    const request = findRequest(collection, requestId)!;
    const resolve = (value: string) =>
      value.replace('{{authData}}', 'Y2hhbGxlbmdl');
    expect(buildMqttConnectParams(request, resolve).error).toBeNull();

    const v4 = {
      ...request,
      body: { ...request.body, mqttProtocolVersion: 4 as const },
    };
    expect(buildMqttConnectParams(v4, resolve).error).toMatch(/requires MQTT 5/i);

    const noMethod = {
      ...request,
      body: { ...request.body, mqttAuthenticationMethod: '' },
    };
    expect(buildMqttConnectParams(noMethod, resolve).error).toMatch(
      /requires an authentication method/i,
    );

    const badData = {
      ...request,
      body: { ...request.body, mqttAuthenticationData: '***' },
    };
    expect(buildMqttConnectParams(badData, resolve).error).toMatch(/invalid base64/i);

    const blankMethod = {
      ...request,
      body: { ...request.body, mqttAuthenticationMethod: '   ', mqttAuthenticationData: '' },
    };
    expect(buildMqttConnectParams(blankMethod, resolve).error).toBeNull();
  });
});
