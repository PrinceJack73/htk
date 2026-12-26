import type {
  Header,
  SocketIoTransport,
  SocketIoVersion,
} from '../shared/contract';
import {
  SOCKETIO_DEFAULT_MAX_PACKET_BYTES,
  buildSocketIoEndpoint,
  decodeEngineIoPollingPayload,
  encodeEngineIoPollingPayload,
  parseEngineIoHandshake,
  type EngineIoHandshake,
  type EngineIoPayloadPacket,
} from '../shared/socketio-protocol';
import {
  describeError,
  headerListValue,
  sendRawHttpRequest,
  type ProxyRouteConfig,
  type RawHttpResponse,
} from './proxy-route';

export interface EngineIoOutgoingPacket {
  kind: 'text' | 'binary';
  text?: string;
  data?: Uint8Array;
}

export interface EngineIoTransport {
  readonly kind: SocketIoTransport;
  sendPackets(packets: EngineIoOutgoingPacket[]): Promise<{ exchangeId?: string }>;
  close(): void;
  /** Stop issuing new long-polls and resolve once the in-flight poll pauses. */
  pauseForUpgrade?(graceMs: number): Promise<void>;
}

export interface EngineIoTransportCallbacks {
  onHandshake(
    handshake: EngineIoHandshake,
    responseHeaders: Header[],
    exchangeId?: string,
  ): void;
  onText(text: string, exchangeId?: string): void;
  onBinary(data: Uint8Array, exchangeId?: string): void;
  onError(error: Error): void;
  onExchangeId?(exchangeId: string): void;
}

export interface PollingTransportOptions {
  rawUrl: string;
  version: SocketIoVersion;
  headers: Header[];
  timeoutMs: number;
  verifyTls: boolean;
  proxy?: ProxyRouteConfig;
  returnExchangeId?: boolean;
  maxPacketBytes?: number;
  callbacks: EngineIoTransportCallbacks;
}

const RESERVED_POLLING_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'content-type',
  'transfer-encoding',
  'proxy-connection',
  'x-htk-return-exchange-id',
]);

function headerRecord(headers: Header[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const header of headers ?? []) {
    const name = String(header?.name ?? '').trim();
    if (!name) continue;
    if (RESERVED_POLLING_HEADERS.has(name.toLowerCase())) continue;
    const value = String(header?.value ?? '');
    if (/[\r\n]/.test(value)) {
      throw new Error(`Invalid polling header value for "${name}".`);
    }
    out[name] = value;
  }
  return out;
}

function bodySnippet(buffer: Buffer): string {
  const text = buffer.toString('utf8').trim();
  return text ? `: ${text.slice(0, 240)}` : '';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class EngineIoPollingTransport implements EngineIoTransport {
  readonly kind = 'polling' as const;

  private readonly baseUrl: URL;
  private readonly requestHeaders: Record<string, string>;
  private readonly maxPacketBytes: number;
  private sid: string | null = null;
  private handshake: EngineIoHandshake | null = null;
  private pollTimeoutMs: number;
  private closed = false;
  private paused = false;
  private started = false;
  private requestCounter = 0;
  private postChain: Promise<void> = Promise.resolve();
  private readonly controllers = new Set<AbortController>();
  private activePoll: {
    controller: AbortController;
    done: Promise<void>;
    markDone: () => void;
    settled: boolean;
  } | null = null;
  private lastExchangeId: string | undefined;

  constructor(private readonly options: PollingTransportOptions) {
    this.baseUrl = new URL(
      buildSocketIoEndpoint(options.rawUrl, options.version, 'polling'),
    );
    this.requestHeaders = headerRecord(options.headers);
    this.maxPacketBytes =
      options.maxPacketBytes ?? SOCKETIO_DEFAULT_MAX_PACKET_BYTES;
    this.pollTimeoutMs = Math.max(5000, options.timeoutMs);
  }

  private buildRequestUrl(): URL {
    const url = new URL(this.baseUrl.toString());
    if (this.sid) {
      url.searchParams.set('sid', this.sid);
    } else {
      url.searchParams.delete('sid');
    }
    // Ask Engine.IO to use text/base64 binary packets so every server version
    // can interoperate without binary XHR response bodies.
    url.searchParams.set('b64', '1');
    url.searchParams.set('t', `${Date.now().toString(36)}-${++this.requestCounter}`);
    return url;
  }

  private async executeRequest(
    method: 'GET' | 'POST',
    url: URL,
    body: Buffer | undefined,
    timeoutMs: number,
    extraHeaders: Record<string, string> = {},
  ): Promise<RawHttpResponse> {
    if (this.closed && method === 'GET' && !this.activePoll) {
      throw new Error('HTTP polling transport is closed.');
    }
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      const response = await sendRawHttpRequest({
        url,
        method,
        headers: {
          ...this.requestHeaders,
          ...(this.options.returnExchangeId !== false
            ? { 'X-Htk-Return-Exchange-Id': '1' }
            : {}),
          ...extraHeaders,
        },
        body,
        timeoutMs,
        signal: controller.signal,
        proxy: this.options.proxy,
        verifyTls: this.options.verifyTls,
        maxResponseBytes: Math.max(
          this.maxPacketBytes * 2,
          1024 * 1024,
        ),
        returnExchangeId: this.options.returnExchangeId,
        label: `HTTP polling ${method}`,
      });
      if (response.exchangeId && response.exchangeId !== this.lastExchangeId) {
        this.lastExchangeId = response.exchangeId;
        this.options.callbacks.onExchangeId?.(response.exchangeId);
      }
      return response;
    } finally {
      this.controllers.delete(controller);
    }
  }

  private decodeResponse(response: RawHttpResponse, label: string): EngineIoPayloadPacket[] {
    if (response.status !== 200) {
      throw new Error(
        `${label} failed: HTTP ${response.status}${bodySnippet(response.body)}`,
      );
    }
    return decodeEngineIoPollingPayload(
      new Uint8Array(
        response.body.buffer,
        response.body.byteOffset,
        response.body.byteLength,
      ),
      headerListValue(response.headers, 'content-type'),
      this.options.version,
    );
  }

  private dispatchPacket(packet: EngineIoPayloadPacket, exchangeId?: string): void {
    if (this.closed) return;
    if (packet.kind === 'text') {
      this.options.callbacks.onText(packet.text, exchangeId);
    } else {
      this.options.callbacks.onBinary(packet.data, exchangeId);
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    let response: RawHttpResponse;
    try {
      response = await this.executeRequest(
        'GET',
        this.buildRequestUrl(),
        undefined,
        this.options.timeoutMs,
      );
    } catch (error) {
      if (this.closed) throw new Error('HTTP polling transport was closed.');
      throw new Error(`HTTP polling handshake failed: ${describeError(error)}`);
    }
    if (this.closed) throw new Error('HTTP polling transport was closed.');
    if (response.status !== 200) {
      throw new Error(
        `HTTP polling handshake failed: HTTP ${response.status}${bodySnippet(response.body)}`,
      );
    }
    const packets = decodeEngineIoPollingPayload(
      new Uint8Array(
        response.body.buffer,
        response.body.byteOffset,
        response.body.byteLength,
      ),
      headerListValue(response.headers, 'content-type'),
      this.options.version,
    );
    const openIndex = packets.findIndex(
      (packet) => packet.kind === 'text' && packet.text.startsWith('0'),
    );
    if (openIndex < 0) {
      throw new Error('HTTP polling handshake did not include an Engine.IO OPEN packet.');
    }
    const openPacket = packets[openIndex];
    if (openPacket.kind !== 'text') {
      throw new Error('HTTP polling handshake OPEN packet was not text.');
    }
    const handshake = parseEngineIoHandshake(openPacket.text);
    this.handshake = handshake;
    this.sid = handshake.sid;
    this.pollTimeoutMs = Math.max(
      5000,
      handshake.pingInterval + handshake.pingTimeout + 5000,
    );
    this.options.callbacks.onHandshake(
      handshake,
      response.headers,
      response.exchangeId,
    );
    for (let index = 0; index < packets.length; index += 1) {
      if (index === openIndex) continue;
      this.dispatchPacket(packets[index], response.exchangeId);
    }
    if (!this.closed) {
      void this.pollLoop();
    }
  }

  private async pollLoop(): Promise<void> {
    while (!this.closed && !this.paused) {
      const controller = new AbortController();
      this.controllers.add(controller);
      let markDone: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        markDone = resolve;
      });
      const active = {
        controller,
        done,
        markDone,
        settled: false,
      };
      this.activePoll = active;
      try {
        const response = await sendRawHttpRequest({
          url: this.buildRequestUrl(),
          method: 'GET',
          headers: {
            ...this.requestHeaders,
            ...(this.options.returnExchangeId !== false
              ? { 'X-Htk-Return-Exchange-Id': '1' }
              : {}),
          },
          timeoutMs: this.pollTimeoutMs,
          signal: controller.signal,
          proxy: this.options.proxy,
          verifyTls: this.options.verifyTls,
          maxResponseBytes: Math.max(
            this.maxPacketBytes * 2,
            1024 * 1024,
          ),
          returnExchangeId: this.options.returnExchangeId,
          label: 'HTTP polling GET',
        });
        this.controllers.delete(controller);
        if (response.exchangeId && response.exchangeId !== this.lastExchangeId) {
          this.lastExchangeId = response.exchangeId;
          this.options.callbacks.onExchangeId?.(response.exchangeId);
        }
        if (this.closed) return;
        const packets = this.decodeResponse(response, 'HTTP polling GET');
        for (const packet of packets) {
          if (this.closed) return;
          this.dispatchPacket(packet, response.exchangeId);
        }
      } catch (error) {
        if (this.closed || this.paused) return;
        this.options.callbacks.onError(
          error instanceof Error ? error : new Error(String(error)),
        );
        return;
      } finally {
        this.controllers.delete(controller);
        active.settled = true;
        if (this.activePoll === active) this.activePoll = null;
        active.markDone();
      }
      if (this.paused || this.closed) return;
    }
  }

  async sendPackets(
    packets: EngineIoOutgoingPacket[],
  ): Promise<{ exchangeId?: string }> {
    if (this.closed || !this.sid) {
      throw new Error('HTTP polling transport is not open.');
    }
    if (this.paused) {
      throw new Error('HTTP polling transport is paused for upgrade.');
    }
    const payload = encodeEngineIoPollingPayload(
      packets.map((packet) =>
        packet.kind === 'binary'
          ? { kind: 'binary' as const, data: packet.data ?? new Uint8Array() }
          : { kind: 'text' as const, text: packet.text ?? '' },
      ),
      this.options.version,
    );
    const body = Buffer.from(payload, 'utf8');
    if (body.length > this.maxPacketBytes) {
      throw new Error('Socket.IO packet exceeds the maximum packet size.');
    }
    let result: { exchangeId?: string } = {};
    const task = this.postChain.then(async () => {
      if (this.closed || !this.sid) {
        throw new Error('HTTP polling transport is not open.');
      }
      const url = new URL(this.baseUrl.toString());
      url.searchParams.set('sid', this.sid);
      url.searchParams.set('b64', '1');
      url.searchParams.set('t', `${Date.now().toString(36)}-${++this.requestCounter}`);
      const response = await this.executeRequest(
        'POST',
        url,
        body,
        Math.max(this.options.timeoutMs, 5000),
        { 'Content-Type': 'text/plain; charset=UTF-8' },
      );
      if (response.status !== 200) {
        throw new Error(
          `HTTP polling POST failed: HTTP ${response.status}${bodySnippet(response.body)}`,
        );
      }
      result = {
        ...(response.exchangeId ? { exchangeId: response.exchangeId } : {}),
      };
    });
    this.postChain = task.then(
      () => undefined,
      () => undefined,
    );
    await task;
    return result;
  }

  async pauseForUpgrade(graceMs: number): Promise<void> {
    this.paused = true;
    const active = this.activePoll;
    if (active) {
      await Promise.race([active.done, delay(graceMs)]);
      if (!active.settled) {
        active.controller.abort();
        await Promise.race([active.done, delay(200)]);
      }
    }
    await Promise.race([this.postChain, delay(graceMs)]);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.paused = true;
    const activeController = this.activePoll?.controller;
    if (activeController) {
      try {
        activeController.abort();
      } catch {
        // Ignore.
      }
    }
    for (const controller of [...this.controllers]) {
      try {
        controller.abort();
      } catch {
        // Ignore.
      }
    }
    this.controllers.clear();
    this.activePoll?.markDone();
    this.activePoll = null;
  }
}
