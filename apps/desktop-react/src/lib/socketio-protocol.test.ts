import { describe, expect, it } from 'vitest';
import {
  buildSocketIoEndpoint,
  encodeEngineIoPing,
  encodeEngineIoPong,
  encodeSocketIoAck,
  encodeSocketIoConnect,
  encodeSocketIoDisconnect,
  encodeSocketIoEvent,
  normalizeSocketIoVersion,
  parseEngineIoHandshake,
  parseSocketIoAuth,
  parseSocketIoNamespaces,
  parseSocketIoPacket,
  splitEngineIoPacketText,
  validateSocketIoUrl,
} from '@shared/socketio-protocol';

describe('Socket.IO / Engine.IO protocol helpers', () => {
  it('normalizes server URLs to WebSocket Engine.IO endpoints', () => {
    expect(validateSocketIoUrl('http://localhost:3000')).toBeNull();
    expect(validateSocketIoUrl('wss://socket.test/custom?token=abc')).toBeNull();
    expect(validateSocketIoUrl('')).toMatch(/enter/i);
    expect(validateSocketIoUrl('ftp://socket.test')).toMatch(/scheme/i);
    expect(validateSocketIoUrl('not-a-url')).toMatch(/invalid/i);

    expect(buildSocketIoEndpoint('http://localhost:3000', 'v4')).toBe(
      'ws://localhost:3000/socket.io/?EIO=4&transport=websocket',
    );
    expect(buildSocketIoEndpoint('https://socket.test/app?x=1', 'v2')).toBe(
      'wss://socket.test/app/?x=1&EIO=3&transport=websocket',
    );
    expect(buildSocketIoEndpoint('ws://host/socket.io?sid=old', 'v3')).toBe(
      'ws://host/socket.io/?EIO=4&transport=websocket',
    );
    expect(normalizeSocketIoVersion('v2')).toBe('v2');
    expect(normalizeSocketIoVersion('eio3')).toBe('v2');
    expect(normalizeSocketIoVersion('v3')).toBe('v3');
    expect(normalizeSocketIoVersion('anything')).toBe('v4');
  });

  it('parses namespaces and auth payloads safely', () => {
    expect(parseSocketIoNamespaces('/, /chat\n/chat, admin')).toEqual([
      '/',
      '/chat',
      '/admin',
    ]);
    expect(parseSocketIoNamespaces('')).toEqual(['/']);
    expect(parseSocketIoAuth('{"token":"abc"}')).toEqual({
      auth: { token: 'abc' },
      error: null,
    });
    expect(parseSocketIoAuth('').auth).toBeNull();
    expect(parseSocketIoAuth('[]').error).toMatch(/object/i);
    expect(parseSocketIoAuth('{bad').error).toMatch(/valid json/i);
  });

  it('parses Engine.IO handshakes and rejects malformed ones', () => {
    expect(
      parseEngineIoHandshake(
        '0{"sid":"abc","upgrades":["websocket"],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}',
      ),
    ).toEqual({
      sid: 'abc',
      upgrades: ['websocket'],
      pingInterval: 25000,
      pingTimeout: 20000,
      maxPayload: 1000000,
    });
    expect(() => parseEngineIoHandshake('{"sid":"abc"}')).toThrow(/OPEN/i);
    expect(() => parseEngineIoHandshake('0{bad')).toThrow(/json/i);
    expect(() => parseEngineIoHandshake('0{"pingInterval":1}')).toThrow(/session id/i);
    expect(() =>
      parseEngineIoHandshake('0{"sid":"a","pingInterval":"x","pingTimeout":1}'),
    ).toThrow(/pingInterval/i);
  });

  it('encodes and parses Socket.IO packets with namespaces, events and acks', () => {
    expect(encodeSocketIoConnect('/')).toBe('40');
    expect(encodeSocketIoConnect('/chat', { token: 't' })).toBe(
      '40/chat,{"token":"t"}',
    );
    expect(parseSocketIoPacket('40{"sid":"s1"}')).toEqual({
      kind: 'connect',
      namespace: '/',
      auth: { sid: 's1' },
    });
    expect(parseSocketIoPacket('40/admin,{"sid":"s2"}')).toEqual({
      kind: 'connect',
      namespace: '/admin',
      auth: { sid: 's2' },
    });

    const eventPacket = encodeSocketIoEvent('/chat', 'message', ['hi', { n: 1 }], 7);
    expect(eventPacket).toBe('42/chat,7["message","hi",{"n":1}]');
    expect(parseSocketIoPacket(eventPacket)).toEqual({
      kind: 'event',
      namespace: '/chat',
      ackId: 7,
      event: 'message',
      args: ['hi', { n: 1 }],
    });

    const ackPacket = encodeSocketIoAck('/chat', 7, ['ok']);
    expect(ackPacket).toBe('43/chat,7["ok"]');
    expect(parseSocketIoPacket(ackPacket)).toEqual({
      kind: 'ack',
      namespace: '/chat',
      ackId: 7,
      args: ['ok'],
    });

    expect(encodeSocketIoDisconnect('/chat')).toBe('41/chat,');
    expect(parseSocketIoPacket('41/chat,')).toEqual({
      kind: 'disconnect',
      namespace: '/chat',
    });
    expect(parseSocketIoPacket('44/chat,{"message":"not allowed"}')).toMatchObject({
      kind: 'connect_error',
      namespace: '/chat',
      message: 'not allowed',
    });
    expect(parseSocketIoPacket('451-/chat,3')).toEqual({
      kind: 'binary_event',
      namespace: '/chat',
      ackId: 3,
    });
  });

  it('parses Engine.IO control packets and rejects invalid Socket.IO payloads', () => {
    expect(encodeEngineIoPing()).toBe('2');
    expect(encodeEngineIoPong()).toBe('3');
    expect(parseSocketIoPacket('2')).toEqual({ kind: 'engine', engineType: 2 });
    expect(parseSocketIoPacket('3')).toEqual({ kind: 'engine', engineType: 3 });
    expect(splitEngineIoPacketText('42["a"]\x1e43["b"]')).toEqual([
      '42["a"]',
      '43["b"]',
    ]);
    expect(() => parseSocketIoPacket('')).toThrow(/empty/i);
    expect(() => parseSocketIoPacket('9')).toThrow(/engine\.io/i);
    expect(() => parseSocketIoPacket('42{bad')).toThrow(/json/i);
    expect(() => parseSocketIoPacket('42{"not":"array"}')).toThrow(/array/i);
    expect(() => parseSocketIoPacket('43["no id"]')).toThrow(/ack id/i);
    expect(() => parseSocketIoPacket('42/admin["missing comma"]')).toThrow(/comma/i);
    expect(() => encodeSocketIoEvent('/', '', [])).toThrow(/name/i);
  });
});
