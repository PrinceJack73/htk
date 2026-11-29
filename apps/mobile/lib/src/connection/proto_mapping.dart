import '../model/models.dart';
import '../proto/htk.pb.dart' as proto;

SessionInfo sessionInfoFromProto(proto.Session session) {
  return SessionInfo(
    id: session.id,
    name: session.name.isEmpty ? 'Untitled session' : session.name,
    startedAt: _dateFromMs(session.startedAtUnixMs.toInt()),
    endedAt: session.endedAtUnixMs.toInt() > 0
        ? _dateFromMs(session.endedAtUnixMs.toInt())
        : null,
    phase: switch (session.state) {
      proto.SessionState.SESSION_STATE_RECORDING => SessionPhase.recording,
      proto.SessionState.SESSION_STATE_PAUSED => SessionPhase.paused,
      proto.SessionState.SESSION_STATE_CLOSED => SessionPhase.closed,
      _ => SessionPhase.unspecified,
    },
    requestCount: session.requestCount.toInt(),
    bytesCaptured: session.bytesCaptured.toInt(),
  );
}

ExchangeView exchangeViewFromStored(proto.StoredExchange exchange) {
  return ExchangeView(
    id: exchange.id,
    method: exchange.method,
    url: exchange.url,
    status: exchange.status,
    startedAt: _dateFromMs(exchange.startedAtUnixMs.toInt()),
    durationMs: exchange.durationMs.toInt(),
    requestBodyBytes: exchange.requestBodyBytes.toInt(),
    responseBodyBytes: exchange.responseBodyBytes.toInt(),
    tls: exchange.tls,
    httpVersion: exchange.httpVersion,
    completed: true,
    requestHeaders: headersFromProto(exchange.requestHeaders),
    responseHeaders: headersFromProto(exchange.responseHeaders),
    requestBody: bodyRefFromProto(exchange.requestBody),
    responseBody: bodyRefFromProto(exchange.responseBody),
  );
}

ExchangeView exchangeViewFromStarted(proto.ExchangeStarted started) {
  return ExchangeView(
    id: started.exchangeId,
    method: started.method,
    url: started.url,
    startedAt: _dateFromMs(started.startedAtUnixMs.toInt()),
    tls: started.tls,
    httpVersion: started.httpVersion,
  );
}

void applyHeaders(ExchangeView view, proto.ExchangeHeaders headers) {
  if (headers.exchangeId.isNotEmpty && headers.exchangeId != view.id) return;
  view.requestHeaders = headersFromProto(headers.requestHeaders);
  view.responseHeaders = headersFromProto(headers.responseHeaders);
  if (headers.statusCode > 0) view.status = headers.statusCode;
}

void applyBody(ExchangeView view, proto.BodyAvailable body) {
  final ref = bodyRefFromProto(body.blob);
  switch (body.kind) {
    case proto.BodyKind.BODY_KIND_REQUEST:
      view.requestBody = ref;
      if (body.encodedBytes.toInt() > 0) {
        view.requestBodyBytes = body.encodedBytes.toInt();
      }
    case proto.BodyKind.BODY_KIND_RESPONSE:
      view.responseBody = ref;
      if (body.encodedBytes.toInt() > 0) {
        view.responseBodyBytes = body.encodedBytes.toInt();
      }
    case proto.BodyKind.BODY_KIND_WEBSOCKET_FRAME:
    case proto.BodyKind.BODY_KIND_SSE_EVENT:
    case proto.BodyKind.BODY_KIND_UNSPECIFIED:
      break;
  }
}

void applyCompleted(ExchangeView view, proto.ExchangeCompleted completed) {
  if (completed.exchangeId.isNotEmpty && completed.exchangeId != view.id) {
    return;
  }
  view.completed = true;
  if (completed.statusCode > 0) view.status = completed.statusCode;
  if (completed.responseBodyBytes.toInt() > 0) {
    view.responseBodyBytes = completed.responseBodyBytes.toInt();
  }
  final endedMs = completed.endedAtUnixMs.toInt();
  final started = view.startedAt;
  if (started != null && endedMs >= started.millisecondsSinceEpoch) {
    view.durationMs = endedMs - started.millisecondsSinceEpoch;
  }
  final request = bodyRefFromProto(completed.requestBody);
  final response = bodyRefFromProto(completed.responseBody);
  if (request != null) view.requestBody = request;
  if (response != null) view.responseBody = response;
}

void applyFailed(ExchangeView view, proto.ExchangeFailed failed) {
  view.failed = true;
  view.error = failed.message.isEmpty ? failed.code : failed.message;
}

List<HeaderEntry> headersFromProto(Iterable<proto.Header> headers) {
  return [
    for (final header in headers)
      HeaderEntry(
        name: header.name,
        value: header.value,
        sensitive: header.sensitive,
      ),
  ];
}

BodyRefInfo? bodyRefFromProto(proto.BlobRef? ref) {
  if (ref == null || ref.blobId.isEmpty) return null;
  return BodyRefInfo(blobId: ref.blobId, size: ref.size.toInt());
}

DateTime? _dateFromMs(int ms) =>
    ms > 0 ? DateTime.fromMillisecondsSinceEpoch(ms) : null;
