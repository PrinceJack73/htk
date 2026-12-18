// This is a generated file - do not edit.
//
// Generated from htk.proto.

// @dart = 3.3

// ignore_for_file: annotate_overrides, camel_case_types, comment_references
// ignore_for_file: constant_identifier_names
// ignore_for_file: curly_braces_in_flow_control_structures
// ignore_for_file: deprecated_member_use_from_same_package, library_prefixes
// ignore_for_file: non_constant_identifier_names, prefer_relative_imports

import 'dart:core' as $core;

import 'package:fixnum/fixnum.dart' as $fixnum;
import 'package:protobuf/protobuf.dart' as $pb;

import 'htk.pbenum.dart';

export 'package:protobuf/protobuf.dart' show GeneratedMessageGenericExtensions;

export 'htk.pbenum.dart';

class DaemonStatus extends $pb.GeneratedMessage {
  factory DaemonStatus({
    $core.String? proxyHost,
    $core.int? proxyPort,
    $core.String? caPath,
    $core.String? storePath,
    $core.String? h3Address,
  }) {
    final result = DaemonStatus._();
    if (proxyHost != null) result.proxyHost = proxyHost;
    if (proxyPort != null) result.proxyPort = proxyPort;
    if (caPath != null) result.caPath = caPath;
    if (storePath != null) result.storePath = storePath;
    if (h3Address != null) result.h3Address = h3Address;
    return result;
  }

  DaemonStatus._();

  factory DaemonStatus.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      DaemonStatus()..mergeFromBuffer(data, registry);
  factory DaemonStatus.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      DaemonStatus()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'DaemonStatus',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: DaemonStatus.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'proxyHost')
    ..aI(2, _omitFieldNames ? '' : 'proxyPort', fieldType: $pb.PbFieldType.OU3)
    ..aOS(3, _omitFieldNames ? '' : 'caPath')
    ..aOS(4, _omitFieldNames ? '' : 'storePath')
    ..aOS(5, _omitFieldNames ? '' : 'h3Address')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  DaemonStatus clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  DaemonStatus copyWith(void Function(DaemonStatus) updates) =>
      super.copyWith((message) => updates(message as DaemonStatus))
          as DaemonStatus;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use DaemonStatus() / DaemonStatus.new instead')
  static DaemonStatus create() => DaemonStatus._();
  static $pb.GeneratedMessage $_createMessage() => DaemonStatus._();
  @$core.override
  DaemonStatus createEmptyInstance() => DaemonStatus._();
  @$core.pragma('dart2js:noInline')
  static DaemonStatus getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<DaemonStatus>(
          DaemonStatus.$_createMessage);
  static DaemonStatus? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get proxyHost => $_getSZ(0);
  @$pb.TagNumber(1)
  set proxyHost($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasProxyHost() => $_has(0);
  @$pb.TagNumber(1)
  void clearProxyHost() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.int get proxyPort => $_getIZ(1);
  @$pb.TagNumber(2)
  set proxyPort($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasProxyPort() => $_has(1);
  @$pb.TagNumber(2)
  void clearProxyPort() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get caPath => $_getSZ(2);
  @$pb.TagNumber(3)
  set caPath($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasCaPath() => $_has(2);
  @$pb.TagNumber(3)
  void clearCaPath() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.String get storePath => $_getSZ(3);
  @$pb.TagNumber(4)
  set storePath($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasStorePath() => $_has(3);
  @$pb.TagNumber(4)
  void clearStorePath() => $_clearField(4);

  /// Direct HTTP/3 (QUIC) endpoint, e.g. "127.0.0.1:8443". Empty when the
  /// listener is disabled. This is not reachable through a system proxy: clients
  /// must point at it explicitly. Additive.
  @$pb.TagNumber(5)
  $core.String get h3Address => $_getSZ(4);
  @$pb.TagNumber(5)
  set h3Address($core.String value) => $_setString(4, value);
  @$pb.TagNumber(5)
  $core.bool hasH3Address() => $_has(4);
  @$pb.TagNumber(5)
  void clearH3Address() => $_clearField(5);
}

class Session extends $pb.GeneratedMessage {
  factory Session({
    $core.String? id,
    $core.String? name,
    $fixnum.Int64? startedAtUnixMs,
    $fixnum.Int64? endedAtUnixMs,
    SessionState? state,
    $fixnum.Int64? requestCount,
    $fixnum.Int64? bytesCaptured,
    $core.String? captureFile,
  }) {
    final result = Session._();
    if (id != null) result.id = id;
    if (name != null) result.name = name;
    if (startedAtUnixMs != null) result.startedAtUnixMs = startedAtUnixMs;
    if (endedAtUnixMs != null) result.endedAtUnixMs = endedAtUnixMs;
    if (state != null) result.state = state;
    if (requestCount != null) result.requestCount = requestCount;
    if (bytesCaptured != null) result.bytesCaptured = bytesCaptured;
    if (captureFile != null) result.captureFile = captureFile;
    return result;
  }

  Session._();

  factory Session.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Session()..mergeFromBuffer(data, registry);
  factory Session.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Session()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'Session',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: Session.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'id')
    ..aOS(2, _omitFieldNames ? '' : 'name')
    ..aInt64(3, _omitFieldNames ? '' : 'startedAtUnixMs')
    ..aInt64(4, _omitFieldNames ? '' : 'endedAtUnixMs')
    ..aE<SessionState>(5, _omitFieldNames ? '' : 'state',
        enumValues: SessionState.values)
    ..a<$fixnum.Int64>(
        6, _omitFieldNames ? '' : 'requestCount', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        7, _omitFieldNames ? '' : 'bytesCaptured', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(8, _omitFieldNames ? '' : 'captureFile')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Session clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Session copyWith(void Function(Session) updates) =>
      super.copyWith((message) => updates(message as Session)) as Session;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use Session() / Session.new instead')
  static Session create() => Session._();
  static $pb.GeneratedMessage $_createMessage() => Session._();
  @$core.override
  Session createEmptyInstance() => Session._();
  @$core.pragma('dart2js:noInline')
  static Session getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<Session>(Session.$_createMessage);
  static Session? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get id => $_getSZ(0);
  @$pb.TagNumber(1)
  set id($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasId() => $_has(0);
  @$pb.TagNumber(1)
  void clearId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get name => $_getSZ(1);
  @$pb.TagNumber(2)
  set name($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasName() => $_has(1);
  @$pb.TagNumber(2)
  void clearName() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get startedAtUnixMs => $_getI64(2);
  @$pb.TagNumber(3)
  set startedAtUnixMs($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasStartedAtUnixMs() => $_has(2);
  @$pb.TagNumber(3)
  void clearStartedAtUnixMs() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get endedAtUnixMs => $_getI64(3);
  @$pb.TagNumber(4)
  set endedAtUnixMs($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasEndedAtUnixMs() => $_has(3);
  @$pb.TagNumber(4)
  void clearEndedAtUnixMs() => $_clearField(4);

  @$pb.TagNumber(5)
  SessionState get state => $_getN(4);
  @$pb.TagNumber(5)
  set state(SessionState value) => $_setField(5, value);
  @$pb.TagNumber(5)
  $core.bool hasState() => $_has(4);
  @$pb.TagNumber(5)
  void clearState() => $_clearField(5);

  @$pb.TagNumber(6)
  $fixnum.Int64 get requestCount => $_getI64(5);
  @$pb.TagNumber(6)
  set requestCount($fixnum.Int64 value) => $_setInt64(5, value);
  @$pb.TagNumber(6)
  $core.bool hasRequestCount() => $_has(5);
  @$pb.TagNumber(6)
  void clearRequestCount() => $_clearField(6);

  @$pb.TagNumber(7)
  $fixnum.Int64 get bytesCaptured => $_getI64(6);
  @$pb.TagNumber(7)
  set bytesCaptured($fixnum.Int64 value) => $_setInt64(6, value);
  @$pb.TagNumber(7)
  $core.bool hasBytesCaptured() => $_has(6);
  @$pb.TagNumber(7)
  void clearBytesCaptured() => $_clearField(7);

  @$pb.TagNumber(8)
  $core.String get captureFile => $_getSZ(7);
  @$pb.TagNumber(8)
  set captureFile($core.String value) => $_setString(7, value);
  @$pb.TagNumber(8)
  $core.bool hasCaptureFile() => $_has(7);
  @$pb.TagNumber(8)
  void clearCaptureFile() => $_clearField(8);
}

enum CaptureEvent_Event {
  started,
  headers,
  body,
  completed,
  failed,
  stats,
  sse,
  notSet
}

/// Server -> client, ordered per session by (stream_id, sequence).
class CaptureEvent extends $pb.GeneratedMessage {
  factory CaptureEvent({
    $core.String? sessionId,
    $fixnum.Int64? sequence,
    ExchangeStarted? started,
    ExchangeHeaders? headers,
    BodyAvailable? body,
    ExchangeCompleted? completed,
    ExchangeFailed? failed,
    CaptureStats? stats,
    SseEvent? sse,
  }) {
    final result = CaptureEvent._();
    if (sessionId != null) result.sessionId = sessionId;
    if (sequence != null) result.sequence = sequence;
    if (started != null) result.started = started;
    if (headers != null) result.headers = headers;
    if (body != null) result.body = body;
    if (completed != null) result.completed = completed;
    if (failed != null) result.failed = failed;
    if (stats != null) result.stats = stats;
    if (sse != null) result.sse = sse;
    return result;
  }

  CaptureEvent._();

  factory CaptureEvent.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      CaptureEvent()..mergeFromBuffer(data, registry);
  factory CaptureEvent.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      CaptureEvent()..mergeFromJson(json, registry);

  static const $core.Map<$core.int, CaptureEvent_Event>
      _CaptureEvent_EventByTag = {
    10: CaptureEvent_Event.started,
    11: CaptureEvent_Event.headers,
    12: CaptureEvent_Event.body,
    13: CaptureEvent_Event.completed,
    14: CaptureEvent_Event.failed,
    15: CaptureEvent_Event.stats,
    16: CaptureEvent_Event.sse,
    0: CaptureEvent_Event.notSet
  };
  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'CaptureEvent',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: CaptureEvent.$_createMessage)
    ..oo(0, [10, 11, 12, 13, 14, 15, 16])
    ..aOS(1, _omitFieldNames ? '' : 'sessionId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'sequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOM<ExchangeStarted>(10, _omitFieldNames ? '' : 'started',
        subBuilder: ExchangeStarted.$_createMessage)
    ..aOM<ExchangeHeaders>(11, _omitFieldNames ? '' : 'headers',
        subBuilder: ExchangeHeaders.$_createMessage)
    ..aOM<BodyAvailable>(12, _omitFieldNames ? '' : 'body',
        subBuilder: BodyAvailable.$_createMessage)
    ..aOM<ExchangeCompleted>(13, _omitFieldNames ? '' : 'completed',
        subBuilder: ExchangeCompleted.$_createMessage)
    ..aOM<ExchangeFailed>(14, _omitFieldNames ? '' : 'failed',
        subBuilder: ExchangeFailed.$_createMessage)
    ..aOM<CaptureStats>(15, _omitFieldNames ? '' : 'stats',
        subBuilder: CaptureStats.$_createMessage)
    ..aOM<SseEvent>(16, _omitFieldNames ? '' : 'sse',
        subBuilder: SseEvent.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureEvent clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureEvent copyWith(void Function(CaptureEvent) updates) =>
      super.copyWith((message) => updates(message as CaptureEvent))
          as CaptureEvent;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use CaptureEvent() / CaptureEvent.new instead')
  static CaptureEvent create() => CaptureEvent._();
  static $pb.GeneratedMessage $_createMessage() => CaptureEvent._();
  @$core.override
  CaptureEvent createEmptyInstance() => CaptureEvent._();
  @$core.pragma('dart2js:noInline')
  static CaptureEvent getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<CaptureEvent>(
          CaptureEvent.$_createMessage);
  static CaptureEvent? _defaultInstance;

  @$pb.TagNumber(10)
  @$pb.TagNumber(11)
  @$pb.TagNumber(12)
  @$pb.TagNumber(13)
  @$pb.TagNumber(14)
  @$pb.TagNumber(15)
  @$pb.TagNumber(16)
  CaptureEvent_Event whichEvent() => _CaptureEvent_EventByTag[$_whichOneof(0)]!;
  @$pb.TagNumber(10)
  @$pb.TagNumber(11)
  @$pb.TagNumber(12)
  @$pb.TagNumber(13)
  @$pb.TagNumber(14)
  @$pb.TagNumber(15)
  @$pb.TagNumber(16)
  void clearEvent() => $_clearField($_whichOneof(0));

  @$pb.TagNumber(1)
  $core.String get sessionId => $_getSZ(0);
  @$pb.TagNumber(1)
  set sessionId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSessionId() => $_has(0);
  @$pb.TagNumber(1)
  void clearSessionId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get sequence => $_getI64(1);
  @$pb.TagNumber(2)
  set sequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearSequence() => $_clearField(2);

  @$pb.TagNumber(10)
  ExchangeStarted get started => $_getN(2);
  @$pb.TagNumber(10)
  set started(ExchangeStarted value) => $_setField(10, value);
  @$pb.TagNumber(10)
  $core.bool hasStarted() => $_has(2);
  @$pb.TagNumber(10)
  void clearStarted() => $_clearField(10);
  @$pb.TagNumber(10)
  ExchangeStarted ensureStarted() => $_ensure(2);

  @$pb.TagNumber(11)
  ExchangeHeaders get headers => $_getN(3);
  @$pb.TagNumber(11)
  set headers(ExchangeHeaders value) => $_setField(11, value);
  @$pb.TagNumber(11)
  $core.bool hasHeaders() => $_has(3);
  @$pb.TagNumber(11)
  void clearHeaders() => $_clearField(11);
  @$pb.TagNumber(11)
  ExchangeHeaders ensureHeaders() => $_ensure(3);

  @$pb.TagNumber(12)
  BodyAvailable get body => $_getN(4);
  @$pb.TagNumber(12)
  set body(BodyAvailable value) => $_setField(12, value);
  @$pb.TagNumber(12)
  $core.bool hasBody() => $_has(4);
  @$pb.TagNumber(12)
  void clearBody() => $_clearField(12);
  @$pb.TagNumber(12)
  BodyAvailable ensureBody() => $_ensure(4);

  @$pb.TagNumber(13)
  ExchangeCompleted get completed => $_getN(5);
  @$pb.TagNumber(13)
  set completed(ExchangeCompleted value) => $_setField(13, value);
  @$pb.TagNumber(13)
  $core.bool hasCompleted() => $_has(5);
  @$pb.TagNumber(13)
  void clearCompleted() => $_clearField(13);
  @$pb.TagNumber(13)
  ExchangeCompleted ensureCompleted() => $_ensure(5);

  @$pb.TagNumber(14)
  ExchangeFailed get failed => $_getN(6);
  @$pb.TagNumber(14)
  set failed(ExchangeFailed value) => $_setField(14, value);
  @$pb.TagNumber(14)
  $core.bool hasFailed() => $_has(6);
  @$pb.TagNumber(14)
  void clearFailed() => $_clearField(14);
  @$pb.TagNumber(14)
  ExchangeFailed ensureFailed() => $_ensure(6);

  @$pb.TagNumber(15)
  CaptureStats get stats => $_getN(7);
  @$pb.TagNumber(15)
  set stats(CaptureStats value) => $_setField(15, value);
  @$pb.TagNumber(15)
  $core.bool hasStats() => $_has(7);
  @$pb.TagNumber(15)
  void clearStats() => $_clearField(15);
  @$pb.TagNumber(15)
  CaptureStats ensureStats() => $_ensure(7);

  /// One completed Server-Sent Event, streamed live while the response body
  /// is still open. Additive.
  @$pb.TagNumber(16)
  SseEvent get sse => $_getN(8);
  @$pb.TagNumber(16)
  set sse(SseEvent value) => $_setField(16, value);
  @$pb.TagNumber(16)
  $core.bool hasSse() => $_has(8);
  @$pb.TagNumber(16)
  void clearSse() => $_clearField(16);
  @$pb.TagNumber(16)
  SseEvent ensureSse() => $_ensure(8);
}

class ExchangeStarted extends $pb.GeneratedMessage {
  factory ExchangeStarted({
    $core.String? exchangeId,
    $fixnum.Int64? startedAtUnixMs,
    $core.String? method,
    $core.String? url,
    $core.String? httpVersion,
    $core.bool? tls,
    $core.String? clientAddress,
    $core.String? parentExchangeId,
  }) {
    final result = ExchangeStarted._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (startedAtUnixMs != null) result.startedAtUnixMs = startedAtUnixMs;
    if (method != null) result.method = method;
    if (url != null) result.url = url;
    if (httpVersion != null) result.httpVersion = httpVersion;
    if (tls != null) result.tls = tls;
    if (clientAddress != null) result.clientAddress = clientAddress;
    if (parentExchangeId != null) result.parentExchangeId = parentExchangeId;
    return result;
  }

  ExchangeStarted._();

  factory ExchangeStarted.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExchangeStarted()..mergeFromBuffer(data, registry);
  factory ExchangeStarted.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExchangeStarted()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ExchangeStarted',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ExchangeStarted.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..aInt64(2, _omitFieldNames ? '' : 'startedAtUnixMs')
    ..aOS(3, _omitFieldNames ? '' : 'method')
    ..aOS(4, _omitFieldNames ? '' : 'url')
    ..aOS(5, _omitFieldNames ? '' : 'httpVersion')
    ..aOB(6, _omitFieldNames ? '' : 'tls')
    ..aOS(7, _omitFieldNames ? '' : 'clientAddress')
    ..aOS(8, _omitFieldNames ? '' : 'parentExchangeId')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExchangeStarted clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExchangeStarted copyWith(void Function(ExchangeStarted) updates) =>
      super.copyWith((message) => updates(message as ExchangeStarted))
          as ExchangeStarted;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ExchangeStarted() / ExchangeStarted.new instead')
  static ExchangeStarted create() => ExchangeStarted._();
  static $pb.GeneratedMessage $_createMessage() => ExchangeStarted._();
  @$core.override
  ExchangeStarted createEmptyInstance() => ExchangeStarted._();
  @$core.pragma('dart2js:noInline')
  static ExchangeStarted getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ExchangeStarted>(
          ExchangeStarted.$_createMessage);
  static ExchangeStarted? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get startedAtUnixMs => $_getI64(1);
  @$pb.TagNumber(2)
  set startedAtUnixMs($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasStartedAtUnixMs() => $_has(1);
  @$pb.TagNumber(2)
  void clearStartedAtUnixMs() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get method => $_getSZ(2);
  @$pb.TagNumber(3)
  set method($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasMethod() => $_has(2);
  @$pb.TagNumber(3)
  void clearMethod() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.String get url => $_getSZ(3);
  @$pb.TagNumber(4)
  set url($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasUrl() => $_has(3);
  @$pb.TagNumber(4)
  void clearUrl() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.String get httpVersion => $_getSZ(4);
  @$pb.TagNumber(5)
  set httpVersion($core.String value) => $_setString(4, value);
  @$pb.TagNumber(5)
  $core.bool hasHttpVersion() => $_has(4);
  @$pb.TagNumber(5)
  void clearHttpVersion() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.bool get tls => $_getBF(5);
  @$pb.TagNumber(6)
  set tls($core.bool value) => $_setBool(5, value);
  @$pb.TagNumber(6)
  $core.bool hasTls() => $_has(5);
  @$pb.TagNumber(6)
  void clearTls() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.String get clientAddress => $_getSZ(6);
  @$pb.TagNumber(7)
  set clientAddress($core.String value) => $_setString(6, value);
  @$pb.TagNumber(7)
  $core.bool hasClientAddress() => $_has(6);
  @$pb.TagNumber(7)
  void clearClientAddress() => $_clearField(7);

  @$pb.TagNumber(8)
  $core.String get parentExchangeId => $_getSZ(7);
  @$pb.TagNumber(8)
  set parentExchangeId($core.String value) => $_setString(7, value);
  @$pb.TagNumber(8)
  $core.bool hasParentExchangeId() => $_has(7);
  @$pb.TagNumber(8)
  void clearParentExchangeId() => $_clearField(8);
}

class ExchangeHeaders extends $pb.GeneratedMessage {
  factory ExchangeHeaders({
    $core.Iterable<Header>? requestHeaders,
    $core.Iterable<Header>? responseHeaders,
    $core.int? statusCode,
    $core.String? exchangeId,
  }) {
    final result = ExchangeHeaders._();
    if (requestHeaders != null) result.requestHeaders.addAll(requestHeaders);
    if (responseHeaders != null) result.responseHeaders.addAll(responseHeaders);
    if (statusCode != null) result.statusCode = statusCode;
    if (exchangeId != null) result.exchangeId = exchangeId;
    return result;
  }

  ExchangeHeaders._();

  factory ExchangeHeaders.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExchangeHeaders()..mergeFromBuffer(data, registry);
  factory ExchangeHeaders.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExchangeHeaders()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ExchangeHeaders',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ExchangeHeaders.$_createMessage)
    ..pPM<Header>(1, _omitFieldNames ? '' : 'requestHeaders',
        subBuilder: Header.$_createMessage)
    ..pPM<Header>(2, _omitFieldNames ? '' : 'responseHeaders',
        subBuilder: Header.$_createMessage)
    ..aI(3, _omitFieldNames ? '' : 'statusCode', fieldType: $pb.PbFieldType.OU3)
    ..aOS(4, _omitFieldNames ? '' : 'exchangeId')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExchangeHeaders clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExchangeHeaders copyWith(void Function(ExchangeHeaders) updates) =>
      super.copyWith((message) => updates(message as ExchangeHeaders))
          as ExchangeHeaders;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ExchangeHeaders() / ExchangeHeaders.new instead')
  static ExchangeHeaders create() => ExchangeHeaders._();
  static $pb.GeneratedMessage $_createMessage() => ExchangeHeaders._();
  @$core.override
  ExchangeHeaders createEmptyInstance() => ExchangeHeaders._();
  @$core.pragma('dart2js:noInline')
  static ExchangeHeaders getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ExchangeHeaders>(
          ExchangeHeaders.$_createMessage);
  static ExchangeHeaders? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<Header> get requestHeaders => $_getList(0);

  @$pb.TagNumber(2)
  $pb.PbList<Header> get responseHeaders => $_getList(1);

  @$pb.TagNumber(3)
  $core.int get statusCode => $_getIZ(2);
  @$pb.TagNumber(3)
  set statusCode($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasStatusCode() => $_has(2);
  @$pb.TagNumber(3)
  void clearStatusCode() => $_clearField(3);

  /// Correlates the headers with their ExchangeStarted. Additive.
  @$pb.TagNumber(4)
  $core.String get exchangeId => $_getSZ(3);
  @$pb.TagNumber(4)
  set exchangeId($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasExchangeId() => $_has(3);
  @$pb.TagNumber(4)
  void clearExchangeId() => $_clearField(4);
}

class Header extends $pb.GeneratedMessage {
  factory Header({
    $core.String? name,
    $core.String? value,
    $core.bool? sensitive,
  }) {
    final result = Header._();
    if (name != null) result.name = name;
    if (value != null) result.value = value;
    if (sensitive != null) result.sensitive = sensitive;
    return result;
  }

  Header._();

  factory Header.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Header()..mergeFromBuffer(data, registry);
  factory Header.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Header()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'Header',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: Header.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'name')
    ..aOS(2, _omitFieldNames ? '' : 'value')
    ..aOB(3, _omitFieldNames ? '' : 'sensitive')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Header clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Header copyWith(void Function(Header) updates) =>
      super.copyWith((message) => updates(message as Header)) as Header;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use Header() / Header.new instead')
  static Header create() => Header._();
  static $pb.GeneratedMessage $_createMessage() => Header._();
  @$core.override
  Header createEmptyInstance() => Header._();
  @$core.pragma('dart2js:noInline')
  static Header getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<Header>(Header.$_createMessage);
  static Header? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get name => $_getSZ(0);
  @$pb.TagNumber(1)
  set name($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasName() => $_has(0);
  @$pb.TagNumber(1)
  void clearName() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get value => $_getSZ(1);
  @$pb.TagNumber(2)
  set value($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasValue() => $_has(1);
  @$pb.TagNumber(2)
  void clearValue() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.bool get sensitive => $_getBF(2);
  @$pb.TagNumber(3)
  set sensitive($core.bool value) => $_setBool(2, value);
  @$pb.TagNumber(3)
  $core.bool hasSensitive() => $_has(2);
  @$pb.TagNumber(3)
  void clearSensitive() => $_clearField(3);
}

class BodyAvailable extends $pb.GeneratedMessage {
  factory BodyAvailable({
    $core.String? exchangeId,
    BodyKind? kind,
    BlobRef? blob,
    $fixnum.Int64? encodedBytes,
    $fixnum.Int64? decodedBytes,
    $core.String? contentType,
    $core.String? contentEncoding,
    $core.bool? truncated,
  }) {
    final result = BodyAvailable._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (kind != null) result.kind = kind;
    if (blob != null) result.blob = blob;
    if (encodedBytes != null) result.encodedBytes = encodedBytes;
    if (decodedBytes != null) result.decodedBytes = decodedBytes;
    if (contentType != null) result.contentType = contentType;
    if (contentEncoding != null) result.contentEncoding = contentEncoding;
    if (truncated != null) result.truncated = truncated;
    return result;
  }

  BodyAvailable._();

  factory BodyAvailable.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      BodyAvailable()..mergeFromBuffer(data, registry);
  factory BodyAvailable.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      BodyAvailable()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'BodyAvailable',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: BodyAvailable.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..aE<BodyKind>(2, _omitFieldNames ? '' : 'kind',
        enumValues: BodyKind.values)
    ..aOM<BlobRef>(3, _omitFieldNames ? '' : 'blob',
        subBuilder: BlobRef.$_createMessage)
    ..aInt64(4, _omitFieldNames ? '' : 'encodedBytes')
    ..aInt64(5, _omitFieldNames ? '' : 'decodedBytes')
    ..aOS(6, _omitFieldNames ? '' : 'contentType')
    ..aOS(7, _omitFieldNames ? '' : 'contentEncoding')
    ..aOB(8, _omitFieldNames ? '' : 'truncated')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  BodyAvailable clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  BodyAvailable copyWith(void Function(BodyAvailable) updates) =>
      super.copyWith((message) => updates(message as BodyAvailable))
          as BodyAvailable;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use BodyAvailable() / BodyAvailable.new instead')
  static BodyAvailable create() => BodyAvailable._();
  static $pb.GeneratedMessage $_createMessage() => BodyAvailable._();
  @$core.override
  BodyAvailable createEmptyInstance() => BodyAvailable._();
  @$core.pragma('dart2js:noInline')
  static BodyAvailable getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<BodyAvailable>(
          BodyAvailable.$_createMessage);
  static BodyAvailable? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  @$pb.TagNumber(2)
  BodyKind get kind => $_getN(1);
  @$pb.TagNumber(2)
  set kind(BodyKind value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasKind() => $_has(1);
  @$pb.TagNumber(2)
  void clearKind() => $_clearField(2);

  @$pb.TagNumber(3)
  BlobRef get blob => $_getN(2);
  @$pb.TagNumber(3)
  set blob(BlobRef value) => $_setField(3, value);
  @$pb.TagNumber(3)
  $core.bool hasBlob() => $_has(2);
  @$pb.TagNumber(3)
  void clearBlob() => $_clearField(3);
  @$pb.TagNumber(3)
  BlobRef ensureBlob() => $_ensure(2);

  @$pb.TagNumber(4)
  $fixnum.Int64 get encodedBytes => $_getI64(3);
  @$pb.TagNumber(4)
  set encodedBytes($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasEncodedBytes() => $_has(3);
  @$pb.TagNumber(4)
  void clearEncodedBytes() => $_clearField(4);

  @$pb.TagNumber(5)
  $fixnum.Int64 get decodedBytes => $_getI64(4);
  @$pb.TagNumber(5)
  set decodedBytes($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasDecodedBytes() => $_has(4);
  @$pb.TagNumber(5)
  void clearDecodedBytes() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.String get contentType => $_getSZ(5);
  @$pb.TagNumber(6)
  set contentType($core.String value) => $_setString(5, value);
  @$pb.TagNumber(6)
  $core.bool hasContentType() => $_has(5);
  @$pb.TagNumber(6)
  void clearContentType() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.String get contentEncoding => $_getSZ(6);
  @$pb.TagNumber(7)
  set contentEncoding($core.String value) => $_setString(6, value);
  @$pb.TagNumber(7)
  $core.bool hasContentEncoding() => $_has(6);
  @$pb.TagNumber(7)
  void clearContentEncoding() => $_clearField(7);

  @$pb.TagNumber(8)
  $core.bool get truncated => $_getBF(7);
  @$pb.TagNumber(8)
  set truncated($core.bool value) => $_setBool(7, value);
  @$pb.TagNumber(8)
  $core.bool hasTruncated() => $_has(7);
  @$pb.TagNumber(8)
  void clearTruncated() => $_clearField(8);
}

class ExchangeCompleted extends $pb.GeneratedMessage {
  factory ExchangeCompleted({
    $core.String? exchangeId,
    $fixnum.Int64? endedAtUnixMs,
    $core.int? statusCode,
    $fixnum.Int64? responseBodyBytes,
    Timing? timing,
    BlobRef? requestBody,
    BlobRef? responseBody,
    $core.Iterable<Header>? trailers,
    $core.Iterable<Header>? requestTrailers,
  }) {
    final result = ExchangeCompleted._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (endedAtUnixMs != null) result.endedAtUnixMs = endedAtUnixMs;
    if (statusCode != null) result.statusCode = statusCode;
    if (responseBodyBytes != null) result.responseBodyBytes = responseBodyBytes;
    if (timing != null) result.timing = timing;
    if (requestBody != null) result.requestBody = requestBody;
    if (responseBody != null) result.responseBody = responseBody;
    if (trailers != null) result.trailers.addAll(trailers);
    if (requestTrailers != null) result.requestTrailers.addAll(requestTrailers);
    return result;
  }

  ExchangeCompleted._();

  factory ExchangeCompleted.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExchangeCompleted()..mergeFromBuffer(data, registry);
  factory ExchangeCompleted.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExchangeCompleted()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ExchangeCompleted',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ExchangeCompleted.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..aInt64(2, _omitFieldNames ? '' : 'endedAtUnixMs')
    ..aI(3, _omitFieldNames ? '' : 'statusCode', fieldType: $pb.PbFieldType.OU3)
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'responseBodyBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOM<Timing>(5, _omitFieldNames ? '' : 'timing',
        subBuilder: Timing.$_createMessage)
    ..aOM<BlobRef>(6, _omitFieldNames ? '' : 'requestBody',
        subBuilder: BlobRef.$_createMessage)
    ..aOM<BlobRef>(7, _omitFieldNames ? '' : 'responseBody',
        subBuilder: BlobRef.$_createMessage)
    ..pPM<Header>(8, _omitFieldNames ? '' : 'trailers',
        subBuilder: Header.$_createMessage)
    ..pPM<Header>(9, _omitFieldNames ? '' : 'requestTrailers',
        subBuilder: Header.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExchangeCompleted clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExchangeCompleted copyWith(void Function(ExchangeCompleted) updates) =>
      super.copyWith((message) => updates(message as ExchangeCompleted))
          as ExchangeCompleted;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ExchangeCompleted() / ExchangeCompleted.new instead')
  static ExchangeCompleted create() => ExchangeCompleted._();
  static $pb.GeneratedMessage $_createMessage() => ExchangeCompleted._();
  @$core.override
  ExchangeCompleted createEmptyInstance() => ExchangeCompleted._();
  @$core.pragma('dart2js:noInline')
  static ExchangeCompleted getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ExchangeCompleted>(
          ExchangeCompleted.$_createMessage);
  static ExchangeCompleted? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get endedAtUnixMs => $_getI64(1);
  @$pb.TagNumber(2)
  set endedAtUnixMs($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasEndedAtUnixMs() => $_has(1);
  @$pb.TagNumber(2)
  void clearEndedAtUnixMs() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.int get statusCode => $_getIZ(2);
  @$pb.TagNumber(3)
  set statusCode($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasStatusCode() => $_has(2);
  @$pb.TagNumber(3)
  void clearStatusCode() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get responseBodyBytes => $_getI64(3);
  @$pb.TagNumber(4)
  set responseBodyBytes($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasResponseBodyBytes() => $_has(3);
  @$pb.TagNumber(4)
  void clearResponseBodyBytes() => $_clearField(4);

  @$pb.TagNumber(5)
  Timing get timing => $_getN(4);
  @$pb.TagNumber(5)
  set timing(Timing value) => $_setField(5, value);
  @$pb.TagNumber(5)
  $core.bool hasTiming() => $_has(4);
  @$pb.TagNumber(5)
  void clearTiming() => $_clearField(5);
  @$pb.TagNumber(5)
  Timing ensureTiming() => $_ensure(4);

  /// Present when the body was captured and stored (bounded by the daemon's
  /// max body size). Fetch with GetBlobRange.
  @$pb.TagNumber(6)
  BlobRef get requestBody => $_getN(5);
  @$pb.TagNumber(6)
  set requestBody(BlobRef value) => $_setField(6, value);
  @$pb.TagNumber(6)
  $core.bool hasRequestBody() => $_has(5);
  @$pb.TagNumber(6)
  void clearRequestBody() => $_clearField(6);
  @$pb.TagNumber(6)
  BlobRef ensureRequestBody() => $_ensure(5);

  @$pb.TagNumber(7)
  BlobRef get responseBody => $_getN(6);
  @$pb.TagNumber(7)
  set responseBody(BlobRef value) => $_setField(7, value);
  @$pb.TagNumber(7)
  $core.bool hasResponseBody() => $_has(6);
  @$pb.TagNumber(7)
  void clearResponseBody() => $_clearField(7);
  @$pb.TagNumber(7)
  BlobRef ensureResponseBody() => $_ensure(6);

  /// HTTP trailers received after the body (for example gRPC status).
  @$pb.TagNumber(8)
  $pb.PbList<Header> get trailers => $_getList(7);

  /// Trailers the client sent after its request body (rare).
  @$pb.TagNumber(9)
  $pb.PbList<Header> get requestTrailers => $_getList(8);
}

class Timing extends $pb.GeneratedMessage {
  factory Timing({
    $core.int? dnsMs,
    $core.int? connectMs,
    $core.int? tlsMs,
    $core.int? ttfbMs,
    $core.int? downloadMs,
  }) {
    final result = Timing._();
    if (dnsMs != null) result.dnsMs = dnsMs;
    if (connectMs != null) result.connectMs = connectMs;
    if (tlsMs != null) result.tlsMs = tlsMs;
    if (ttfbMs != null) result.ttfbMs = ttfbMs;
    if (downloadMs != null) result.downloadMs = downloadMs;
    return result;
  }

  Timing._();

  factory Timing.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Timing()..mergeFromBuffer(data, registry);
  factory Timing.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Timing()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'Timing',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: Timing.$_createMessage)
    ..aI(1, _omitFieldNames ? '' : 'dnsMs', fieldType: $pb.PbFieldType.OU3)
    ..aI(2, _omitFieldNames ? '' : 'connectMs', fieldType: $pb.PbFieldType.OU3)
    ..aI(3, _omitFieldNames ? '' : 'tlsMs', fieldType: $pb.PbFieldType.OU3)
    ..aI(4, _omitFieldNames ? '' : 'ttfbMs', fieldType: $pb.PbFieldType.OU3)
    ..aI(5, _omitFieldNames ? '' : 'downloadMs', fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Timing clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Timing copyWith(void Function(Timing) updates) =>
      super.copyWith((message) => updates(message as Timing)) as Timing;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use Timing() / Timing.new instead')
  static Timing create() => Timing._();
  static $pb.GeneratedMessage $_createMessage() => Timing._();
  @$core.override
  Timing createEmptyInstance() => Timing._();
  @$core.pragma('dart2js:noInline')
  static Timing getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<Timing>(Timing.$_createMessage);
  static Timing? _defaultInstance;

  @$pb.TagNumber(1)
  $core.int get dnsMs => $_getIZ(0);
  @$pb.TagNumber(1)
  set dnsMs($core.int value) => $_setUnsignedInt32(0, value);
  @$pb.TagNumber(1)
  $core.bool hasDnsMs() => $_has(0);
  @$pb.TagNumber(1)
  void clearDnsMs() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.int get connectMs => $_getIZ(1);
  @$pb.TagNumber(2)
  set connectMs($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasConnectMs() => $_has(1);
  @$pb.TagNumber(2)
  void clearConnectMs() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.int get tlsMs => $_getIZ(2);
  @$pb.TagNumber(3)
  set tlsMs($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasTlsMs() => $_has(2);
  @$pb.TagNumber(3)
  void clearTlsMs() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.int get ttfbMs => $_getIZ(3);
  @$pb.TagNumber(4)
  set ttfbMs($core.int value) => $_setUnsignedInt32(3, value);
  @$pb.TagNumber(4)
  $core.bool hasTtfbMs() => $_has(3);
  @$pb.TagNumber(4)
  void clearTtfbMs() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.int get downloadMs => $_getIZ(4);
  @$pb.TagNumber(5)
  set downloadMs($core.int value) => $_setUnsignedInt32(4, value);
  @$pb.TagNumber(5)
  $core.bool hasDownloadMs() => $_has(4);
  @$pb.TagNumber(5)
  void clearDownloadMs() => $_clearField(5);
}

class ExchangeFailed extends $pb.GeneratedMessage {
  factory ExchangeFailed({
    $core.String? exchangeId,
    $core.String? code,
    $core.String? message,
  }) {
    final result = ExchangeFailed._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (code != null) result.code = code;
    if (message != null) result.message = message;
    return result;
  }

  ExchangeFailed._();

  factory ExchangeFailed.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExchangeFailed()..mergeFromBuffer(data, registry);
  factory ExchangeFailed.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExchangeFailed()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ExchangeFailed',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ExchangeFailed.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..aOS(2, _omitFieldNames ? '' : 'code')
    ..aOS(3, _omitFieldNames ? '' : 'message')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExchangeFailed clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExchangeFailed copyWith(void Function(ExchangeFailed) updates) =>
      super.copyWith((message) => updates(message as ExchangeFailed))
          as ExchangeFailed;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ExchangeFailed() / ExchangeFailed.new instead')
  static ExchangeFailed create() => ExchangeFailed._();
  static $pb.GeneratedMessage $_createMessage() => ExchangeFailed._();
  @$core.override
  ExchangeFailed createEmptyInstance() => ExchangeFailed._();
  @$core.pragma('dart2js:noInline')
  static ExchangeFailed getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ExchangeFailed>(
          ExchangeFailed.$_createMessage);
  static ExchangeFailed? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get code => $_getSZ(1);
  @$pb.TagNumber(2)
  set code($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCode() => $_has(1);
  @$pb.TagNumber(2)
  void clearCode() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get message => $_getSZ(2);
  @$pb.TagNumber(3)
  set message($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasMessage() => $_has(2);
  @$pb.TagNumber(3)
  void clearMessage() => $_clearField(3);
}

class CaptureStats extends $pb.GeneratedMessage {
  factory CaptureStats({
    $fixnum.Int64? totalRequests,
    $fixnum.Int64? totalBytes,
    $core.int? activeConnections,
    $core.int? droppedEvents,
  }) {
    final result = CaptureStats._();
    if (totalRequests != null) result.totalRequests = totalRequests;
    if (totalBytes != null) result.totalBytes = totalBytes;
    if (activeConnections != null) result.activeConnections = activeConnections;
    if (droppedEvents != null) result.droppedEvents = droppedEvents;
    return result;
  }

  CaptureStats._();

  factory CaptureStats.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      CaptureStats()..mergeFromBuffer(data, registry);
  factory CaptureStats.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      CaptureStats()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'CaptureStats',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: CaptureStats.$_createMessage)
    ..a<$fixnum.Int64>(
        1, _omitFieldNames ? '' : 'totalRequests', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'totalBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aI(3, _omitFieldNames ? '' : 'activeConnections',
        fieldType: $pb.PbFieldType.OU3)
    ..aI(4, _omitFieldNames ? '' : 'droppedEvents',
        fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureStats clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureStats copyWith(void Function(CaptureStats) updates) =>
      super.copyWith((message) => updates(message as CaptureStats))
          as CaptureStats;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use CaptureStats() / CaptureStats.new instead')
  static CaptureStats create() => CaptureStats._();
  static $pb.GeneratedMessage $_createMessage() => CaptureStats._();
  @$core.override
  CaptureStats createEmptyInstance() => CaptureStats._();
  @$core.pragma('dart2js:noInline')
  static CaptureStats getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<CaptureStats>(
          CaptureStats.$_createMessage);
  static CaptureStats? _defaultInstance;

  @$pb.TagNumber(1)
  $fixnum.Int64 get totalRequests => $_getI64(0);
  @$pb.TagNumber(1)
  set totalRequests($fixnum.Int64 value) => $_setInt64(0, value);
  @$pb.TagNumber(1)
  $core.bool hasTotalRequests() => $_has(0);
  @$pb.TagNumber(1)
  void clearTotalRequests() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get totalBytes => $_getI64(1);
  @$pb.TagNumber(2)
  set totalBytes($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasTotalBytes() => $_has(1);
  @$pb.TagNumber(2)
  void clearTotalBytes() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.int get activeConnections => $_getIZ(2);
  @$pb.TagNumber(3)
  set activeConnections($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasActiveConnections() => $_has(2);
  @$pb.TagNumber(3)
  void clearActiveConnections() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.int get droppedEvents => $_getIZ(3);
  @$pb.TagNumber(4)
  set droppedEvents($core.int value) => $_setUnsignedInt32(3, value);
  @$pb.TagNumber(4)
  $core.bool hasDroppedEvents() => $_has(3);
  @$pb.TagNumber(4)
  void clearDroppedEvents() => $_clearField(4);
}

class BlobRef extends $pb.GeneratedMessage {
  factory BlobRef({
    $core.String? blobId,
    $fixnum.Int64? size,
    $core.String? compression,
  }) {
    final result = BlobRef._();
    if (blobId != null) result.blobId = blobId;
    if (size != null) result.size = size;
    if (compression != null) result.compression = compression;
    return result;
  }

  BlobRef._();

  factory BlobRef.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      BlobRef()..mergeFromBuffer(data, registry);
  factory BlobRef.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      BlobRef()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'BlobRef',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: BlobRef.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'blobId')
    ..a<$fixnum.Int64>(2, _omitFieldNames ? '' : 'size', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(3, _omitFieldNames ? '' : 'compression')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  BlobRef clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  BlobRef copyWith(void Function(BlobRef) updates) =>
      super.copyWith((message) => updates(message as BlobRef)) as BlobRef;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use BlobRef() / BlobRef.new instead')
  static BlobRef create() => BlobRef._();
  static $pb.GeneratedMessage $_createMessage() => BlobRef._();
  @$core.override
  BlobRef createEmptyInstance() => BlobRef._();
  @$core.pragma('dart2js:noInline')
  static BlobRef getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<BlobRef>(BlobRef.$_createMessage);
  static BlobRef? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get blobId => $_getSZ(0);
  @$pb.TagNumber(1)
  set blobId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasBlobId() => $_has(0);
  @$pb.TagNumber(1)
  void clearBlobId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get size => $_getI64(1);
  @$pb.TagNumber(2)
  set size($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasSize() => $_has(1);
  @$pb.TagNumber(2)
  void clearSize() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get compression => $_getSZ(2);
  @$pb.TagNumber(3)
  set compression($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasCompression() => $_has(2);
  @$pb.TagNumber(3)
  void clearCompression() => $_clearField(3);
}

class BlobChunk extends $pb.GeneratedMessage {
  factory BlobChunk({
    $core.String? blobId,
    $fixnum.Int64? offset,
    $core.List<$core.int>? data,
    $core.bool? last,
  }) {
    final result = BlobChunk._();
    if (blobId != null) result.blobId = blobId;
    if (offset != null) result.offset = offset;
    if (data != null) result.data = data;
    if (last != null) result.last = last;
    return result;
  }

  BlobChunk._();

  factory BlobChunk.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      BlobChunk()..mergeFromBuffer(data, registry);
  factory BlobChunk.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      BlobChunk()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'BlobChunk',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: BlobChunk.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'blobId')
    ..a<$fixnum.Int64>(2, _omitFieldNames ? '' : 'offset', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$core.List<$core.int>>(
        3, _omitFieldNames ? '' : 'data', $pb.PbFieldType.OY)
    ..aOB(4, _omitFieldNames ? '' : 'last')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  BlobChunk clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  BlobChunk copyWith(void Function(BlobChunk) updates) =>
      super.copyWith((message) => updates(message as BlobChunk)) as BlobChunk;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use BlobChunk() / BlobChunk.new instead')
  static BlobChunk create() => BlobChunk._();
  static $pb.GeneratedMessage $_createMessage() => BlobChunk._();
  @$core.override
  BlobChunk createEmptyInstance() => BlobChunk._();
  @$core.pragma('dart2js:noInline')
  static BlobChunk getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<BlobChunk>(BlobChunk.$_createMessage);
  static BlobChunk? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get blobId => $_getSZ(0);
  @$pb.TagNumber(1)
  set blobId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasBlobId() => $_has(0);
  @$pb.TagNumber(1)
  void clearBlobId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get offset => $_getI64(1);
  @$pb.TagNumber(2)
  set offset($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasOffset() => $_has(1);
  @$pb.TagNumber(2)
  void clearOffset() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.List<$core.int> get data => $_getN(2);
  @$pb.TagNumber(3)
  set data($core.List<$core.int> value) => $_setBytes(2, value);
  @$pb.TagNumber(3)
  $core.bool hasData() => $_has(2);
  @$pb.TagNumber(3)
  void clearData() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.bool get last => $_getBF(3);
  @$pb.TagNumber(4)
  set last($core.bool value) => $_setBool(3, value);
  @$pb.TagNumber(4)
  $core.bool hasLast() => $_has(3);
  @$pb.TagNumber(4)
  void clearLast() => $_clearField(4);
}

class StartSessionRequest extends $pb.GeneratedMessage {
  factory StartSessionRequest({
    $core.String? name,
    RetentionPolicy? retention,
  }) {
    final result = StartSessionRequest._();
    if (name != null) result.name = name;
    if (retention != null) result.retention = retention;
    return result;
  }

  StartSessionRequest._();

  factory StartSessionRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      StartSessionRequest()..mergeFromBuffer(data, registry);
  factory StartSessionRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      StartSessionRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'StartSessionRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: StartSessionRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'name')
    ..aOM<RetentionPolicy>(2, _omitFieldNames ? '' : 'retention',
        subBuilder: RetentionPolicy.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StartSessionRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StartSessionRequest copyWith(void Function(StartSessionRequest) updates) =>
      super.copyWith((message) => updates(message as StartSessionRequest))
          as StartSessionRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use StartSessionRequest() / StartSessionRequest.new instead')
  static StartSessionRequest create() => StartSessionRequest._();
  static $pb.GeneratedMessage $_createMessage() => StartSessionRequest._();
  @$core.override
  StartSessionRequest createEmptyInstance() => StartSessionRequest._();
  @$core.pragma('dart2js:noInline')
  static StartSessionRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<StartSessionRequest>(
          StartSessionRequest.$_createMessage);
  static StartSessionRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get name => $_getSZ(0);
  @$pb.TagNumber(1)
  set name($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasName() => $_has(0);
  @$pb.TagNumber(1)
  void clearName() => $_clearField(1);

  @$pb.TagNumber(2)
  RetentionPolicy get retention => $_getN(1);
  @$pb.TagNumber(2)
  set retention(RetentionPolicy value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasRetention() => $_has(1);
  @$pb.TagNumber(2)
  void clearRetention() => $_clearField(2);
  @$pb.TagNumber(2)
  RetentionPolicy ensureRetention() => $_ensure(1);
}

class StopSessionRequest extends $pb.GeneratedMessage {
  factory StopSessionRequest({
    $core.String? sessionId,
  }) {
    final result = StopSessionRequest._();
    if (sessionId != null) result.sessionId = sessionId;
    return result;
  }

  StopSessionRequest._();

  factory StopSessionRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      StopSessionRequest()..mergeFromBuffer(data, registry);
  factory StopSessionRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      StopSessionRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'StopSessionRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: StopSessionRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'sessionId')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StopSessionRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StopSessionRequest copyWith(void Function(StopSessionRequest) updates) =>
      super.copyWith((message) => updates(message as StopSessionRequest))
          as StopSessionRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use StopSessionRequest() / StopSessionRequest.new instead')
  static StopSessionRequest create() => StopSessionRequest._();
  static $pb.GeneratedMessage $_createMessage() => StopSessionRequest._();
  @$core.override
  StopSessionRequest createEmptyInstance() => StopSessionRequest._();
  @$core.pragma('dart2js:noInline')
  static StopSessionRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<StopSessionRequest>(
          StopSessionRequest.$_createMessage);
  static StopSessionRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get sessionId => $_getSZ(0);
  @$pb.TagNumber(1)
  set sessionId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSessionId() => $_has(0);
  @$pb.TagNumber(1)
  void clearSessionId() => $_clearField(1);
}

class SessionControlRequest extends $pb.GeneratedMessage {
  factory SessionControlRequest({
    $core.String? sessionId,
  }) {
    final result = SessionControlRequest._();
    if (sessionId != null) result.sessionId = sessionId;
    return result;
  }

  SessionControlRequest._();

  factory SessionControlRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SessionControlRequest()..mergeFromBuffer(data, registry);
  factory SessionControlRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SessionControlRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SessionControlRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SessionControlRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'sessionId')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SessionControlRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SessionControlRequest copyWith(
          void Function(SessionControlRequest) updates) =>
      super.copyWith((message) => updates(message as SessionControlRequest))
          as SessionControlRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use SessionControlRequest() / SessionControlRequest.new instead')
  static SessionControlRequest create() => SessionControlRequest._();
  static $pb.GeneratedMessage $_createMessage() => SessionControlRequest._();
  @$core.override
  SessionControlRequest createEmptyInstance() => SessionControlRequest._();
  @$core.pragma('dart2js:noInline')
  static SessionControlRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SessionControlRequest>(
          SessionControlRequest.$_createMessage);
  static SessionControlRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get sessionId => $_getSZ(0);
  @$pb.TagNumber(1)
  set sessionId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSessionId() => $_has(0);
  @$pb.TagNumber(1)
  void clearSessionId() => $_clearField(1);
}

class ListSessionsRequest extends $pb.GeneratedMessage {
  factory ListSessionsRequest({
    $core.int? limit,
  }) {
    final result = ListSessionsRequest._();
    if (limit != null) result.limit = limit;
    return result;
  }

  ListSessionsRequest._();

  factory ListSessionsRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ListSessionsRequest()..mergeFromBuffer(data, registry);
  factory ListSessionsRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ListSessionsRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ListSessionsRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ListSessionsRequest.$_createMessage)
    ..aI(1, _omitFieldNames ? '' : 'limit', fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ListSessionsRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ListSessionsRequest copyWith(void Function(ListSessionsRequest) updates) =>
      super.copyWith((message) => updates(message as ListSessionsRequest))
          as ListSessionsRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use ListSessionsRequest() / ListSessionsRequest.new instead')
  static ListSessionsRequest create() => ListSessionsRequest._();
  static $pb.GeneratedMessage $_createMessage() => ListSessionsRequest._();
  @$core.override
  ListSessionsRequest createEmptyInstance() => ListSessionsRequest._();
  @$core.pragma('dart2js:noInline')
  static ListSessionsRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ListSessionsRequest>(
          ListSessionsRequest.$_createMessage);
  static ListSessionsRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.int get limit => $_getIZ(0);
  @$pb.TagNumber(1)
  set limit($core.int value) => $_setUnsignedInt32(0, value);
  @$pb.TagNumber(1)
  $core.bool hasLimit() => $_has(0);
  @$pb.TagNumber(1)
  void clearLimit() => $_clearField(1);
}

class ListSessionsResponse extends $pb.GeneratedMessage {
  factory ListSessionsResponse({
    $core.Iterable<Session>? sessions,
  }) {
    final result = ListSessionsResponse._();
    if (sessions != null) result.sessions.addAll(sessions);
    return result;
  }

  ListSessionsResponse._();

  factory ListSessionsResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ListSessionsResponse()..mergeFromBuffer(data, registry);
  factory ListSessionsResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ListSessionsResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ListSessionsResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ListSessionsResponse.$_createMessage)
    ..pPM<Session>(1, _omitFieldNames ? '' : 'sessions',
        subBuilder: Session.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ListSessionsResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ListSessionsResponse copyWith(void Function(ListSessionsResponse) updates) =>
      super.copyWith((message) => updates(message as ListSessionsResponse))
          as ListSessionsResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use ListSessionsResponse() / ListSessionsResponse.new instead')
  static ListSessionsResponse create() => ListSessionsResponse._();
  static $pb.GeneratedMessage $_createMessage() => ListSessionsResponse._();
  @$core.override
  ListSessionsResponse createEmptyInstance() => ListSessionsResponse._();
  @$core.pragma('dart2js:noInline')
  static ListSessionsResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ListSessionsResponse>(
          ListSessionsResponse.$_createMessage);
  static ListSessionsResponse? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<Session> get sessions => $_getList(0);
}

class SessionExchangesRequest extends $pb.GeneratedMessage {
  factory SessionExchangesRequest({
    $core.String? sessionId,
    $core.int? limit,
    $core.int? offset,
  }) {
    final result = SessionExchangesRequest._();
    if (sessionId != null) result.sessionId = sessionId;
    if (limit != null) result.limit = limit;
    if (offset != null) result.offset = offset;
    return result;
  }

  SessionExchangesRequest._();

  factory SessionExchangesRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SessionExchangesRequest()..mergeFromBuffer(data, registry);
  factory SessionExchangesRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SessionExchangesRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SessionExchangesRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SessionExchangesRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'sessionId')
    ..aI(2, _omitFieldNames ? '' : 'limit', fieldType: $pb.PbFieldType.OU3)
    ..aI(3, _omitFieldNames ? '' : 'offset', fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SessionExchangesRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SessionExchangesRequest copyWith(
          void Function(SessionExchangesRequest) updates) =>
      super.copyWith((message) => updates(message as SessionExchangesRequest))
          as SessionExchangesRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use SessionExchangesRequest() / SessionExchangesRequest.new instead')
  static SessionExchangesRequest create() => SessionExchangesRequest._();
  static $pb.GeneratedMessage $_createMessage() => SessionExchangesRequest._();
  @$core.override
  SessionExchangesRequest createEmptyInstance() => SessionExchangesRequest._();
  @$core.pragma('dart2js:noInline')
  static SessionExchangesRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SessionExchangesRequest>(
          SessionExchangesRequest.$_createMessage);
  static SessionExchangesRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get sessionId => $_getSZ(0);
  @$pb.TagNumber(1)
  set sessionId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSessionId() => $_has(0);
  @$pb.TagNumber(1)
  void clearSessionId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.int get limit => $_getIZ(1);
  @$pb.TagNumber(2)
  set limit($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasLimit() => $_has(1);
  @$pb.TagNumber(2)
  void clearLimit() => $_clearField(2);

  /// Skip this many of the newest exchanges. Page 0 is the newest page; each
  /// page is returned oldest-first so the client can prepend older pages.
  @$pb.TagNumber(3)
  $core.int get offset => $_getIZ(2);
  @$pb.TagNumber(3)
  set offset($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasOffset() => $_has(2);
  @$pb.TagNumber(3)
  void clearOffset() => $_clearField(3);
}

class SessionExchangesResponse extends $pb.GeneratedMessage {
  factory SessionExchangesResponse({
    $core.Iterable<StoredExchange>? exchanges,
    $fixnum.Int64? total,
  }) {
    final result = SessionExchangesResponse._();
    if (exchanges != null) result.exchanges.addAll(exchanges);
    if (total != null) result.total = total;
    return result;
  }

  SessionExchangesResponse._();

  factory SessionExchangesResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SessionExchangesResponse()..mergeFromBuffer(data, registry);
  factory SessionExchangesResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SessionExchangesResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SessionExchangesResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SessionExchangesResponse.$_createMessage)
    ..pPM<StoredExchange>(1, _omitFieldNames ? '' : 'exchanges',
        subBuilder: StoredExchange.$_createMessage)
    ..a<$fixnum.Int64>(2, _omitFieldNames ? '' : 'total', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SessionExchangesResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SessionExchangesResponse copyWith(
          void Function(SessionExchangesResponse) updates) =>
      super.copyWith((message) => updates(message as SessionExchangesResponse))
          as SessionExchangesResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use SessionExchangesResponse() / SessionExchangesResponse.new instead')
  static SessionExchangesResponse create() => SessionExchangesResponse._();
  static $pb.GeneratedMessage $_createMessage() => SessionExchangesResponse._();
  @$core.override
  SessionExchangesResponse createEmptyInstance() =>
      SessionExchangesResponse._();
  @$core.pragma('dart2js:noInline')
  static SessionExchangesResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SessionExchangesResponse>(
          SessionExchangesResponse.$_createMessage);
  static SessionExchangesResponse? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<StoredExchange> get exchanges => $_getList(0);

  /// Total exchanges stored in the session, independent of limit/offset.
  @$pb.TagNumber(2)
  $fixnum.Int64 get total => $_getI64(1);
  @$pb.TagNumber(2)
  set total($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasTotal() => $_has(1);
  @$pb.TagNumber(2)
  void clearTotal() => $_clearField(2);
}

class SearchExchangesRequest extends $pb.GeneratedMessage {
  factory SearchExchangesRequest({
    $core.String? query,
    $core.String? sessionId,
    $core.int? limit,
    $core.String? method,
    $core.int? statusClass,
    $core.String? hostContains,
    $core.String? protocol,
    $core.int? offset,
  }) {
    final result = SearchExchangesRequest._();
    if (query != null) result.query = query;
    if (sessionId != null) result.sessionId = sessionId;
    if (limit != null) result.limit = limit;
    if (method != null) result.method = method;
    if (statusClass != null) result.statusClass = statusClass;
    if (hostContains != null) result.hostContains = hostContains;
    if (protocol != null) result.protocol = protocol;
    if (offset != null) result.offset = offset;
    return result;
  }

  SearchExchangesRequest._();

  factory SearchExchangesRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SearchExchangesRequest()..mergeFromBuffer(data, registry);
  factory SearchExchangesRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SearchExchangesRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SearchExchangesRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SearchExchangesRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'query')
    ..aOS(2, _omitFieldNames ? '' : 'sessionId')
    ..aI(3, _omitFieldNames ? '' : 'limit', fieldType: $pb.PbFieldType.OU3)
    ..aOS(4, _omitFieldNames ? '' : 'method')
    ..aI(5, _omitFieldNames ? '' : 'statusClass',
        fieldType: $pb.PbFieldType.OU3)
    ..aOS(6, _omitFieldNames ? '' : 'hostContains')
    ..aOS(7, _omitFieldNames ? '' : 'protocol')
    ..aI(8, _omitFieldNames ? '' : 'offset', fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SearchExchangesRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SearchExchangesRequest copyWith(
          void Function(SearchExchangesRequest) updates) =>
      super.copyWith((message) => updates(message as SearchExchangesRequest))
          as SearchExchangesRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use SearchExchangesRequest() / SearchExchangesRequest.new instead')
  static SearchExchangesRequest create() => SearchExchangesRequest._();
  static $pb.GeneratedMessage $_createMessage() => SearchExchangesRequest._();
  @$core.override
  SearchExchangesRequest createEmptyInstance() => SearchExchangesRequest._();
  @$core.pragma('dart2js:noInline')
  static SearchExchangesRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SearchExchangesRequest>(
          SearchExchangesRequest.$_createMessage);
  static SearchExchangesRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get query => $_getSZ(0);
  @$pb.TagNumber(1)
  set query($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasQuery() => $_has(0);
  @$pb.TagNumber(1)
  void clearQuery() => $_clearField(1);

  /// Restrict to one session; empty searches every stored session.
  @$pb.TagNumber(2)
  $core.String get sessionId => $_getSZ(1);
  @$pb.TagNumber(2)
  set sessionId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasSessionId() => $_has(1);
  @$pb.TagNumber(2)
  void clearSessionId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.int get limit => $_getIZ(2);
  @$pb.TagNumber(3)
  set limit($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasLimit() => $_has(2);
  @$pb.TagNumber(3)
  void clearLimit() => $_clearField(3);

  /// Optional filters, applied in SQL with the text query. Empty/zero means
  /// "any".
  @$pb.TagNumber(4)
  $core.String get method => $_getSZ(3);
  @$pb.TagNumber(4)
  set method($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasMethod() => $_has(3);
  @$pb.TagNumber(4)
  void clearMethod() => $_clearField(4);

  /// Response status class (1-5, i.e. 1xx..5xx); 0 means any.
  @$pb.TagNumber(5)
  $core.int get statusClass => $_getIZ(4);
  @$pb.TagNumber(5)
  set statusClass($core.int value) => $_setUnsignedInt32(4, value);
  @$pb.TagNumber(5)
  $core.bool hasStatusClass() => $_has(4);
  @$pb.TagNumber(5)
  void clearStatusClass() => $_clearField(5);

  /// Case-insensitive substring match on the URL host.
  @$pb.TagNumber(6)
  $core.String get hostContains => $_getSZ(5);
  @$pb.TagNumber(6)
  set hostContains($core.String value) => $_setString(5, value);
  @$pb.TagNumber(6)
  $core.bool hasHostContains() => $_has(5);
  @$pb.TagNumber(6)
  void clearHostContains() => $_clearField(6);

  /// Upstream protocol (`http/1.1`, `h2`, `h3`, ...); empty means any.
  @$pb.TagNumber(7)
  $core.String get protocol => $_getSZ(6);
  @$pb.TagNumber(7)
  set protocol($core.String value) => $_setString(6, value);
  @$pb.TagNumber(7)
  $core.bool hasProtocol() => $_has(6);
  @$pb.TagNumber(7)
  void clearProtocol() => $_clearField(7);

  /// Result offset for paging, newest first.
  @$pb.TagNumber(8)
  $core.int get offset => $_getIZ(7);
  @$pb.TagNumber(8)
  set offset($core.int value) => $_setUnsignedInt32(7, value);
  @$pb.TagNumber(8)
  $core.bool hasOffset() => $_has(7);
  @$pb.TagNumber(8)
  void clearOffset() => $_clearField(8);
}

class SearchExchangesResponse extends $pb.GeneratedMessage {
  factory SearchExchangesResponse({
    $core.Iterable<StoredExchange>? exchanges,
    $fixnum.Int64? total,
  }) {
    final result = SearchExchangesResponse._();
    if (exchanges != null) result.exchanges.addAll(exchanges);
    if (total != null) result.total = total;
    return result;
  }

  SearchExchangesResponse._();

  factory SearchExchangesResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SearchExchangesResponse()..mergeFromBuffer(data, registry);
  factory SearchExchangesResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SearchExchangesResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SearchExchangesResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SearchExchangesResponse.$_createMessage)
    ..pPM<StoredExchange>(1, _omitFieldNames ? '' : 'exchanges',
        subBuilder: StoredExchange.$_createMessage)
    ..a<$fixnum.Int64>(2, _omitFieldNames ? '' : 'total', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SearchExchangesResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SearchExchangesResponse copyWith(
          void Function(SearchExchangesResponse) updates) =>
      super.copyWith((message) => updates(message as SearchExchangesResponse))
          as SearchExchangesResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use SearchExchangesResponse() / SearchExchangesResponse.new instead')
  static SearchExchangesResponse create() => SearchExchangesResponse._();
  static $pb.GeneratedMessage $_createMessage() => SearchExchangesResponse._();
  @$core.override
  SearchExchangesResponse createEmptyInstance() => SearchExchangesResponse._();
  @$core.pragma('dart2js:noInline')
  static SearchExchangesResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SearchExchangesResponse>(
          SearchExchangesResponse.$_createMessage);
  static SearchExchangesResponse? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<StoredExchange> get exchanges => $_getList(0);

  /// Total matches for the query and filters, independent of limit/offset.
  @$pb.TagNumber(2)
  $fixnum.Int64 get total => $_getI64(1);
  @$pb.TagNumber(2)
  set total($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasTotal() => $_has(1);
  @$pb.TagNumber(2)
  void clearTotal() => $_clearField(2);
}

class GetRulesRequest extends $pb.GeneratedMessage {
  factory GetRulesRequest() => GetRulesRequest._();

  GetRulesRequest._();

  factory GetRulesRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetRulesRequest()..mergeFromBuffer(data, registry);
  factory GetRulesRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetRulesRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'GetRulesRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: GetRulesRequest.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetRulesRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetRulesRequest copyWith(void Function(GetRulesRequest) updates) =>
      super.copyWith((message) => updates(message as GetRulesRequest))
          as GetRulesRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use GetRulesRequest() / GetRulesRequest.new instead')
  static GetRulesRequest create() => GetRulesRequest._();
  static $pb.GeneratedMessage $_createMessage() => GetRulesRequest._();
  @$core.override
  GetRulesRequest createEmptyInstance() => GetRulesRequest._();
  @$core.pragma('dart2js:noInline')
  static GetRulesRequest getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<GetRulesRequest>(
          GetRulesRequest.$_createMessage);
  static GetRulesRequest? _defaultInstance;
}

class SetRulesRequest extends $pb.GeneratedMessage {
  factory SetRulesRequest({
    $core.String? json,
  }) {
    final result = SetRulesRequest._();
    if (json != null) result.json = json;
    return result;
  }

  SetRulesRequest._();

  factory SetRulesRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SetRulesRequest()..mergeFromBuffer(data, registry);
  factory SetRulesRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SetRulesRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SetRulesRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SetRulesRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'json')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SetRulesRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SetRulesRequest copyWith(void Function(SetRulesRequest) updates) =>
      super.copyWith((message) => updates(message as SetRulesRequest))
          as SetRulesRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use SetRulesRequest() / SetRulesRequest.new instead')
  static SetRulesRequest create() => SetRulesRequest._();
  static $pb.GeneratedMessage $_createMessage() => SetRulesRequest._();
  @$core.override
  SetRulesRequest createEmptyInstance() => SetRulesRequest._();
  @$core.pragma('dart2js:noInline')
  static SetRulesRequest getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<SetRulesRequest>(
          SetRulesRequest.$_createMessage);
  static SetRulesRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get json => $_getSZ(0);
  @$pb.TagNumber(1)
  set json($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasJson() => $_has(0);
  @$pb.TagNumber(1)
  void clearJson() => $_clearField(1);
}

class RulesDocument extends $pb.GeneratedMessage {
  factory RulesDocument({
    $core.String? json,
  }) {
    final result = RulesDocument._();
    if (json != null) result.json = json;
    return result;
  }

  RulesDocument._();

  factory RulesDocument.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RulesDocument()..mergeFromBuffer(data, registry);
  factory RulesDocument.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RulesDocument()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'RulesDocument',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: RulesDocument.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'json')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RulesDocument clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RulesDocument copyWith(void Function(RulesDocument) updates) =>
      super.copyWith((message) => updates(message as RulesDocument))
          as RulesDocument;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use RulesDocument() / RulesDocument.new instead')
  static RulesDocument create() => RulesDocument._();
  static $pb.GeneratedMessage $_createMessage() => RulesDocument._();
  @$core.override
  RulesDocument createEmptyInstance() => RulesDocument._();
  @$core.pragma('dart2js:noInline')
  static RulesDocument getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<RulesDocument>(
          RulesDocument.$_createMessage);
  static RulesDocument? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get json => $_getSZ(0);
  @$pb.TagNumber(1)
  set json($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasJson() => $_has(0);
  @$pb.TagNumber(1)
  void clearJson() => $_clearField(1);
}

class GetSettingsRequest extends $pb.GeneratedMessage {
  factory GetSettingsRequest() => GetSettingsRequest._();

  GetSettingsRequest._();

  factory GetSettingsRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetSettingsRequest()..mergeFromBuffer(data, registry);
  factory GetSettingsRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetSettingsRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'GetSettingsRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: GetSettingsRequest.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetSettingsRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetSettingsRequest copyWith(void Function(GetSettingsRequest) updates) =>
      super.copyWith((message) => updates(message as GetSettingsRequest))
          as GetSettingsRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use GetSettingsRequest() / GetSettingsRequest.new instead')
  static GetSettingsRequest create() => GetSettingsRequest._();
  static $pb.GeneratedMessage $_createMessage() => GetSettingsRequest._();
  @$core.override
  GetSettingsRequest createEmptyInstance() => GetSettingsRequest._();
  @$core.pragma('dart2js:noInline')
  static GetSettingsRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<GetSettingsRequest>(
          GetSettingsRequest.$_createMessage);
  static GetSettingsRequest? _defaultInstance;
}

class SetSettingsRequest extends $pb.GeneratedMessage {
  factory SetSettingsRequest({
    $core.String? json,
  }) {
    final result = SetSettingsRequest._();
    if (json != null) result.json = json;
    return result;
  }

  SetSettingsRequest._();

  factory SetSettingsRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SetSettingsRequest()..mergeFromBuffer(data, registry);
  factory SetSettingsRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SetSettingsRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SetSettingsRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SetSettingsRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'json')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SetSettingsRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SetSettingsRequest copyWith(void Function(SetSettingsRequest) updates) =>
      super.copyWith((message) => updates(message as SetSettingsRequest))
          as SetSettingsRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use SetSettingsRequest() / SetSettingsRequest.new instead')
  static SetSettingsRequest create() => SetSettingsRequest._();
  static $pb.GeneratedMessage $_createMessage() => SetSettingsRequest._();
  @$core.override
  SetSettingsRequest createEmptyInstance() => SetSettingsRequest._();
  @$core.pragma('dart2js:noInline')
  static SetSettingsRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SetSettingsRequest>(
          SetSettingsRequest.$_createMessage);
  static SetSettingsRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get json => $_getSZ(0);
  @$pb.TagNumber(1)
  set json($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasJson() => $_has(0);
  @$pb.TagNumber(1)
  void clearJson() => $_clearField(1);
}

class SettingsDocument extends $pb.GeneratedMessage {
  factory SettingsDocument({
    $core.String? json,
  }) {
    final result = SettingsDocument._();
    if (json != null) result.json = json;
    return result;
  }

  SettingsDocument._();

  factory SettingsDocument.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SettingsDocument()..mergeFromBuffer(data, registry);
  factory SettingsDocument.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SettingsDocument()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SettingsDocument',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SettingsDocument.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'json')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SettingsDocument clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SettingsDocument copyWith(void Function(SettingsDocument) updates) =>
      super.copyWith((message) => updates(message as SettingsDocument))
          as SettingsDocument;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use SettingsDocument() / SettingsDocument.new instead')
  static SettingsDocument create() => SettingsDocument._();
  static $pb.GeneratedMessage $_createMessage() => SettingsDocument._();
  @$core.override
  SettingsDocument createEmptyInstance() => SettingsDocument._();
  @$core.pragma('dart2js:noInline')
  static SettingsDocument getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<SettingsDocument>(
          SettingsDocument.$_createMessage);
  static SettingsDocument? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get json => $_getSZ(0);
  @$pb.TagNumber(1)
  set json($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasJson() => $_has(0);
  @$pb.TagNumber(1)
  void clearJson() => $_clearField(1);
}

class PausedRequest extends $pb.GeneratedMessage {
  factory PausedRequest({
    $core.String? id,
    $core.String? method,
    $core.String? url,
    $core.Iterable<Header>? headers,
    $core.List<$core.int>? body,
    $fixnum.Int64? bodyBytes,
    $core.bool? bodyTruncated,
    $core.String? ruleName,
    $fixnum.Int64? pausedAtUnixMs,
    PauseDirection? direction,
    $core.int? status,
    $fixnum.Int64? bodyLimitBytes,
  }) {
    final result = PausedRequest._();
    if (id != null) result.id = id;
    if (method != null) result.method = method;
    if (url != null) result.url = url;
    if (headers != null) result.headers.addAll(headers);
    if (body != null) result.body = body;
    if (bodyBytes != null) result.bodyBytes = bodyBytes;
    if (bodyTruncated != null) result.bodyTruncated = bodyTruncated;
    if (ruleName != null) result.ruleName = ruleName;
    if (pausedAtUnixMs != null) result.pausedAtUnixMs = pausedAtUnixMs;
    if (direction != null) result.direction = direction;
    if (status != null) result.status = status;
    if (bodyLimitBytes != null) result.bodyLimitBytes = bodyLimitBytes;
    return result;
  }

  PausedRequest._();

  factory PausedRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PausedRequest()..mergeFromBuffer(data, registry);
  factory PausedRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PausedRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'PausedRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: PausedRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'id')
    ..aOS(2, _omitFieldNames ? '' : 'method')
    ..aOS(3, _omitFieldNames ? '' : 'url')
    ..pPM<Header>(4, _omitFieldNames ? '' : 'headers',
        subBuilder: Header.$_createMessage)
    ..a<$core.List<$core.int>>(
        5, _omitFieldNames ? '' : 'body', $pb.PbFieldType.OY)
    ..a<$fixnum.Int64>(
        6, _omitFieldNames ? '' : 'bodyBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOB(7, _omitFieldNames ? '' : 'bodyTruncated')
    ..aOS(8, _omitFieldNames ? '' : 'ruleName')
    ..aInt64(9, _omitFieldNames ? '' : 'pausedAtUnixMs')
    ..aE<PauseDirection>(10, _omitFieldNames ? '' : 'direction',
        enumValues: PauseDirection.values)
    ..aI(11, _omitFieldNames ? '' : 'status', fieldType: $pb.PbFieldType.OU3)
    ..a<$fixnum.Int64>(
        12, _omitFieldNames ? '' : 'bodyLimitBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PausedRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PausedRequest copyWith(void Function(PausedRequest) updates) =>
      super.copyWith((message) => updates(message as PausedRequest))
          as PausedRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use PausedRequest() / PausedRequest.new instead')
  static PausedRequest create() => PausedRequest._();
  static $pb.GeneratedMessage $_createMessage() => PausedRequest._();
  @$core.override
  PausedRequest createEmptyInstance() => PausedRequest._();
  @$core.pragma('dart2js:noInline')
  static PausedRequest getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<PausedRequest>(
          PausedRequest.$_createMessage);
  static PausedRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get id => $_getSZ(0);
  @$pb.TagNumber(1)
  set id($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasId() => $_has(0);
  @$pb.TagNumber(1)
  void clearId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get method => $_getSZ(1);
  @$pb.TagNumber(2)
  set method($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasMethod() => $_has(1);
  @$pb.TagNumber(2)
  void clearMethod() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get url => $_getSZ(2);
  @$pb.TagNumber(3)
  set url($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasUrl() => $_has(2);
  @$pb.TagNumber(3)
  void clearUrl() => $_clearField(3);

  @$pb.TagNumber(4)
  $pb.PbList<Header> get headers => $_getList(3);

  /// Body preview for requests; the full buffered body for responses.
  @$pb.TagNumber(5)
  $core.List<$core.int> get body => $_getN(4);
  @$pb.TagNumber(5)
  set body($core.List<$core.int> value) => $_setBytes(4, value);
  @$pb.TagNumber(5)
  $core.bool hasBody() => $_has(4);
  @$pb.TagNumber(5)
  void clearBody() => $_clearField(5);

  @$pb.TagNumber(6)
  $fixnum.Int64 get bodyBytes => $_getI64(5);
  @$pb.TagNumber(6)
  set bodyBytes($fixnum.Int64 value) => $_setInt64(5, value);
  @$pb.TagNumber(6)
  $core.bool hasBodyBytes() => $_has(5);
  @$pb.TagNumber(6)
  void clearBodyBytes() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.bool get bodyTruncated => $_getBF(6);
  @$pb.TagNumber(7)
  set bodyTruncated($core.bool value) => $_setBool(6, value);
  @$pb.TagNumber(7)
  $core.bool hasBodyTruncated() => $_has(6);
  @$pb.TagNumber(7)
  void clearBodyTruncated() => $_clearField(7);

  @$pb.TagNumber(8)
  $core.String get ruleName => $_getSZ(7);
  @$pb.TagNumber(8)
  set ruleName($core.String value) => $_setString(7, value);
  @$pb.TagNumber(8)
  $core.bool hasRuleName() => $_has(7);
  @$pb.TagNumber(8)
  void clearRuleName() => $_clearField(8);

  @$pb.TagNumber(9)
  $fixnum.Int64 get pausedAtUnixMs => $_getI64(8);
  @$pb.TagNumber(9)
  set pausedAtUnixMs($fixnum.Int64 value) => $_setInt64(8, value);
  @$pb.TagNumber(9)
  $core.bool hasPausedAtUnixMs() => $_has(8);
  @$pb.TagNumber(9)
  void clearPausedAtUnixMs() => $_clearField(9);

  /// Request or response breakpoint. Additive.
  @$pb.TagNumber(10)
  PauseDirection get direction => $_getN(9);
  @$pb.TagNumber(10)
  set direction(PauseDirection value) => $_setField(10, value);
  @$pb.TagNumber(10)
  $core.bool hasDirection() => $_has(9);
  @$pb.TagNumber(10)
  void clearDirection() => $_clearField(10);

  /// Upstream status for response pauses; 0 for requests.
  @$pb.TagNumber(11)
  $core.int get status => $_getIZ(10);
  @$pb.TagNumber(11)
  set status($core.int value) => $_setUnsignedInt32(10, value);
  @$pb.TagNumber(11)
  $core.bool hasStatus() => $_has(10);
  @$pb.TagNumber(11)
  void clearStatus() => $_clearField(11);

  /// Configured pause body cap in bytes (response pauses buffer up to this).
  /// Additive.
  @$pb.TagNumber(12)
  $fixnum.Int64 get bodyLimitBytes => $_getI64(11);
  @$pb.TagNumber(12)
  set bodyLimitBytes($fixnum.Int64 value) => $_setInt64(11, value);
  @$pb.TagNumber(12)
  $core.bool hasBodyLimitBytes() => $_has(11);
  @$pb.TagNumber(12)
  void clearBodyLimitBytes() => $_clearField(12);
}

class ListPausedRequest extends $pb.GeneratedMessage {
  factory ListPausedRequest() => ListPausedRequest._();

  ListPausedRequest._();

  factory ListPausedRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ListPausedRequest()..mergeFromBuffer(data, registry);
  factory ListPausedRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ListPausedRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ListPausedRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ListPausedRequest.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ListPausedRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ListPausedRequest copyWith(void Function(ListPausedRequest) updates) =>
      super.copyWith((message) => updates(message as ListPausedRequest))
          as ListPausedRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ListPausedRequest() / ListPausedRequest.new instead')
  static ListPausedRequest create() => ListPausedRequest._();
  static $pb.GeneratedMessage $_createMessage() => ListPausedRequest._();
  @$core.override
  ListPausedRequest createEmptyInstance() => ListPausedRequest._();
  @$core.pragma('dart2js:noInline')
  static ListPausedRequest getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ListPausedRequest>(
          ListPausedRequest.$_createMessage);
  static ListPausedRequest? _defaultInstance;
}

class ListPausedResponse extends $pb.GeneratedMessage {
  factory ListPausedResponse({
    $core.Iterable<PausedRequest>? requests,
  }) {
    final result = ListPausedResponse._();
    if (requests != null) result.requests.addAll(requests);
    return result;
  }

  ListPausedResponse._();

  factory ListPausedResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ListPausedResponse()..mergeFromBuffer(data, registry);
  factory ListPausedResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ListPausedResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ListPausedResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ListPausedResponse.$_createMessage)
    ..pPM<PausedRequest>(1, _omitFieldNames ? '' : 'requests',
        subBuilder: PausedRequest.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ListPausedResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ListPausedResponse copyWith(void Function(ListPausedResponse) updates) =>
      super.copyWith((message) => updates(message as ListPausedResponse))
          as ListPausedResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ListPausedResponse() / ListPausedResponse.new instead')
  static ListPausedResponse create() => ListPausedResponse._();
  static $pb.GeneratedMessage $_createMessage() => ListPausedResponse._();
  @$core.override
  ListPausedResponse createEmptyInstance() => ListPausedResponse._();
  @$core.pragma('dart2js:noInline')
  static ListPausedResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ListPausedResponse>(
          ListPausedResponse.$_createMessage);
  static ListPausedResponse? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<PausedRequest> get requests => $_getList(0);
}

class ResolvePausedRequest extends $pb.GeneratedMessage {
  factory ResolvePausedRequest({
    $core.String? id,
    PauseAction? action,
    $core.Iterable<Header>? overrideHeaders,
    $core.List<$core.int>? overrideBody,
    $core.int? overrideStatus,
  }) {
    final result = ResolvePausedRequest._();
    if (id != null) result.id = id;
    if (action != null) result.action = action;
    if (overrideHeaders != null) result.overrideHeaders.addAll(overrideHeaders);
    if (overrideBody != null) result.overrideBody = overrideBody;
    if (overrideStatus != null) result.overrideStatus = overrideStatus;
    return result;
  }

  ResolvePausedRequest._();

  factory ResolvePausedRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ResolvePausedRequest()..mergeFromBuffer(data, registry);
  factory ResolvePausedRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ResolvePausedRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ResolvePausedRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ResolvePausedRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'id')
    ..aE<PauseAction>(2, _omitFieldNames ? '' : 'action',
        enumValues: PauseAction.values)
    ..pPM<Header>(3, _omitFieldNames ? '' : 'overrideHeaders',
        subBuilder: Header.$_createMessage)
    ..a<$core.List<$core.int>>(
        4, _omitFieldNames ? '' : 'overrideBody', $pb.PbFieldType.OY)
    ..aI(5, _omitFieldNames ? '' : 'overrideStatus',
        fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ResolvePausedRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ResolvePausedRequest copyWith(void Function(ResolvePausedRequest) updates) =>
      super.copyWith((message) => updates(message as ResolvePausedRequest))
          as ResolvePausedRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use ResolvePausedRequest() / ResolvePausedRequest.new instead')
  static ResolvePausedRequest create() => ResolvePausedRequest._();
  static $pb.GeneratedMessage $_createMessage() => ResolvePausedRequest._();
  @$core.override
  ResolvePausedRequest createEmptyInstance() => ResolvePausedRequest._();
  @$core.pragma('dart2js:noInline')
  static ResolvePausedRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ResolvePausedRequest>(
          ResolvePausedRequest.$_createMessage);
  static ResolvePausedRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get id => $_getSZ(0);
  @$pb.TagNumber(1)
  set id($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasId() => $_has(0);
  @$pb.TagNumber(1)
  void clearId() => $_clearField(1);

  @$pb.TagNumber(2)
  PauseAction get action => $_getN(1);
  @$pb.TagNumber(2)
  set action(PauseAction value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasAction() => $_has(1);
  @$pb.TagNumber(2)
  void clearAction() => $_clearField(2);

  /// Replace the headers when non-empty; leave the originals otherwise.
  @$pb.TagNumber(3)
  $pb.PbList<Header> get overrideHeaders => $_getList(2);

  /// Replace the body when present.
  @$pb.TagNumber(4)
  $core.List<$core.int> get overrideBody => $_getN(3);
  @$pb.TagNumber(4)
  set overrideBody($core.List<$core.int> value) => $_setBytes(3, value);
  @$pb.TagNumber(4)
  $core.bool hasOverrideBody() => $_has(3);
  @$pb.TagNumber(4)
  void clearOverrideBody() => $_clearField(4);

  /// Replace the response status when present (response pauses only). Additive.
  @$pb.TagNumber(5)
  $core.int get overrideStatus => $_getIZ(4);
  @$pb.TagNumber(5)
  set overrideStatus($core.int value) => $_setUnsignedInt32(4, value);
  @$pb.TagNumber(5)
  $core.bool hasOverrideStatus() => $_has(4);
  @$pb.TagNumber(5)
  void clearOverrideStatus() => $_clearField(5);
}

class WebSocketFramesRequest extends $pb.GeneratedMessage {
  factory WebSocketFramesRequest({
    $core.String? exchangeId,
    $core.int? limit,
    $core.String? query,
  }) {
    final result = WebSocketFramesRequest._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (limit != null) result.limit = limit;
    if (query != null) result.query = query;
    return result;
  }

  WebSocketFramesRequest._();

  factory WebSocketFramesRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      WebSocketFramesRequest()..mergeFromBuffer(data, registry);
  factory WebSocketFramesRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      WebSocketFramesRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'WebSocketFramesRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: WebSocketFramesRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..aI(2, _omitFieldNames ? '' : 'limit', fieldType: $pb.PbFieldType.OU3)
    ..aOS(3, _omitFieldNames ? '' : 'query')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WebSocketFramesRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WebSocketFramesRequest copyWith(
          void Function(WebSocketFramesRequest) updates) =>
      super.copyWith((message) => updates(message as WebSocketFramesRequest))
          as WebSocketFramesRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use WebSocketFramesRequest() / WebSocketFramesRequest.new instead')
  static WebSocketFramesRequest create() => WebSocketFramesRequest._();
  static $pb.GeneratedMessage $_createMessage() => WebSocketFramesRequest._();
  @$core.override
  WebSocketFramesRequest createEmptyInstance() => WebSocketFramesRequest._();
  @$core.pragma('dart2js:noInline')
  static WebSocketFramesRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<WebSocketFramesRequest>(
          WebSocketFramesRequest.$_createMessage);
  static WebSocketFramesRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.int get limit => $_getIZ(1);
  @$pb.TagNumber(2)
  set limit($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasLimit() => $_has(1);
  @$pb.TagNumber(2)
  void clearLimit() => $_clearField(2);

  /// Payload search over complete messages. An even-length ASCII hex query
  /// ([0-9a-fA-F]+) searches binary messages by byte sequence; any other query
  /// is a case-insensitive text search. Fragmented messages match once, on
  /// their first frame. Empty keeps the ordinary frame list (metadata + preview
  /// only).
  @$pb.TagNumber(3)
  $core.String get query => $_getSZ(2);
  @$pb.TagNumber(3)
  set query($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasQuery() => $_has(2);
  @$pb.TagNumber(3)
  void clearQuery() => $_clearField(3);
}

class WebSocketFrame extends $pb.GeneratedMessage {
  factory WebSocketFrame({
    $fixnum.Int64? sequence,
    $core.bool? clientToServer,
    $core.int? opcode,
    $fixnum.Int64? length,
    $fixnum.Int64? timestampMs,
    $core.List<$core.int>? preview,
    $core.bool? truncated,
    $core.String? payloadBlobId,
    $core.bool? payloadTruncated,
    $fixnum.Int64? payloadSize,
    $fixnum.Int64? messageFirstSequence,
    $fixnum.Int64? messageBytes,
    $core.bool? reassembled,
    $core.bool? payloadHexTruncated,
    $core.bool? injected,
  }) {
    final result = WebSocketFrame._();
    if (sequence != null) result.sequence = sequence;
    if (clientToServer != null) result.clientToServer = clientToServer;
    if (opcode != null) result.opcode = opcode;
    if (length != null) result.length = length;
    if (timestampMs != null) result.timestampMs = timestampMs;
    if (preview != null) result.preview = preview;
    if (truncated != null) result.truncated = truncated;
    if (payloadBlobId != null) result.payloadBlobId = payloadBlobId;
    if (payloadTruncated != null) result.payloadTruncated = payloadTruncated;
    if (payloadSize != null) result.payloadSize = payloadSize;
    if (messageFirstSequence != null)
      result.messageFirstSequence = messageFirstSequence;
    if (messageBytes != null) result.messageBytes = messageBytes;
    if (reassembled != null) result.reassembled = reassembled;
    if (payloadHexTruncated != null)
      result.payloadHexTruncated = payloadHexTruncated;
    if (injected != null) result.injected = injected;
    return result;
  }

  WebSocketFrame._();

  factory WebSocketFrame.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      WebSocketFrame()..mergeFromBuffer(data, registry);
  factory WebSocketFrame.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      WebSocketFrame()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'WebSocketFrame',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: WebSocketFrame.$_createMessage)
    ..a<$fixnum.Int64>(
        1, _omitFieldNames ? '' : 'sequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOB(2, _omitFieldNames ? '' : 'clientToServer')
    ..aI(3, _omitFieldNames ? '' : 'opcode', fieldType: $pb.PbFieldType.OU3)
    ..a<$fixnum.Int64>(4, _omitFieldNames ? '' : 'length', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aInt64(5, _omitFieldNames ? '' : 'timestampMs')
    ..a<$core.List<$core.int>>(
        6, _omitFieldNames ? '' : 'preview', $pb.PbFieldType.OY)
    ..aOB(7, _omitFieldNames ? '' : 'truncated')
    ..aOS(8, _omitFieldNames ? '' : 'payloadBlobId')
    ..aOB(9, _omitFieldNames ? '' : 'payloadTruncated')
    ..a<$fixnum.Int64>(
        10, _omitFieldNames ? '' : 'payloadSize', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        11, _omitFieldNames ? '' : 'messageFirstSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        12, _omitFieldNames ? '' : 'messageBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOB(13, _omitFieldNames ? '' : 'reassembled')
    ..aOB(14, _omitFieldNames ? '' : 'payloadHexTruncated')
    ..aOB(15, _omitFieldNames ? '' : 'injected')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WebSocketFrame clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WebSocketFrame copyWith(void Function(WebSocketFrame) updates) =>
      super.copyWith((message) => updates(message as WebSocketFrame))
          as WebSocketFrame;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use WebSocketFrame() / WebSocketFrame.new instead')
  static WebSocketFrame create() => WebSocketFrame._();
  static $pb.GeneratedMessage $_createMessage() => WebSocketFrame._();
  @$core.override
  WebSocketFrame createEmptyInstance() => WebSocketFrame._();
  @$core.pragma('dart2js:noInline')
  static WebSocketFrame getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<WebSocketFrame>(
          WebSocketFrame.$_createMessage);
  static WebSocketFrame? _defaultInstance;

  @$pb.TagNumber(1)
  $fixnum.Int64 get sequence => $_getI64(0);
  @$pb.TagNumber(1)
  set sequence($fixnum.Int64 value) => $_setInt64(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSequence() => $_has(0);
  @$pb.TagNumber(1)
  void clearSequence() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.bool get clientToServer => $_getBF(1);
  @$pb.TagNumber(2)
  set clientToServer($core.bool value) => $_setBool(1, value);
  @$pb.TagNumber(2)
  $core.bool hasClientToServer() => $_has(1);
  @$pb.TagNumber(2)
  void clearClientToServer() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.int get opcode => $_getIZ(2);
  @$pb.TagNumber(3)
  set opcode($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasOpcode() => $_has(2);
  @$pb.TagNumber(3)
  void clearOpcode() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get length => $_getI64(3);
  @$pb.TagNumber(4)
  set length($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasLength() => $_has(3);
  @$pb.TagNumber(4)
  void clearLength() => $_clearField(4);

  @$pb.TagNumber(5)
  $fixnum.Int64 get timestampMs => $_getI64(4);
  @$pb.TagNumber(5)
  set timestampMs($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasTimestampMs() => $_has(4);
  @$pb.TagNumber(5)
  void clearTimestampMs() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.List<$core.int> get preview => $_getN(5);
  @$pb.TagNumber(6)
  set preview($core.List<$core.int> value) => $_setBytes(5, value);
  @$pb.TagNumber(6)
  $core.bool hasPreview() => $_has(5);
  @$pb.TagNumber(6)
  void clearPreview() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.bool get truncated => $_getBF(6);
  @$pb.TagNumber(7)
  set truncated($core.bool value) => $_setBool(6, value);
  @$pb.TagNumber(7)
  $core.bool hasTruncated() => $_has(6);
  @$pb.TagNumber(7)
  void clearTruncated() => $_clearField(7);

  /// Full payload stored as a blob (empty when not captured or over budget).
  @$pb.TagNumber(8)
  $core.String get payloadBlobId => $_getSZ(7);
  @$pb.TagNumber(8)
  set payloadBlobId($core.String value) => $_setString(7, value);
  @$pb.TagNumber(8)
  $core.bool hasPayloadBlobId() => $_has(7);
  @$pb.TagNumber(8)
  void clearPayloadBlobId() => $_clearField(8);

  /// True when the payload blob is partial or was skipped by the budget.
  @$pb.TagNumber(9)
  $core.bool get payloadTruncated => $_getBF(8);
  @$pb.TagNumber(9)
  set payloadTruncated($core.bool value) => $_setBool(8, value);
  @$pb.TagNumber(9)
  $core.bool hasPayloadTruncated() => $_has(8);
  @$pb.TagNumber(9)
  void clearPayloadTruncated() => $_clearField(9);

  /// Uncompressed payload size actually stored in the blob.
  @$pb.TagNumber(10)
  $fixnum.Int64 get payloadSize => $_getI64(9);
  @$pb.TagNumber(10)
  set payloadSize($fixnum.Int64 value) => $_setInt64(9, value);
  @$pb.TagNumber(10)
  $core.bool hasPayloadSize() => $_has(9);
  @$pb.TagNumber(10)
  void clearPayloadSize() => $_clearField(10);

  /// Sequence of the first frame of the message this frame belongs to. Equal
  /// to `sequence` for standalone frames and message starts. Additive.
  @$pb.TagNumber(11)
  $fixnum.Int64 get messageFirstSequence => $_getI64(10);
  @$pb.TagNumber(11)
  set messageFirstSequence($fixnum.Int64 value) => $_setInt64(10, value);
  @$pb.TagNumber(11)
  $core.bool hasMessageFirstSequence() => $_has(10);
  @$pb.TagNumber(11)
  void clearMessageFirstSequence() => $_clearField(11);

  /// Declared payload bytes of the whole message (sum of its fragments).
  /// Additive.
  @$pb.TagNumber(12)
  $fixnum.Int64 get messageBytes => $_getI64(11);
  @$pb.TagNumber(12)
  set messageBytes($fixnum.Int64 value) => $_setInt64(11, value);
  @$pb.TagNumber(12)
  $core.bool hasMessageBytes() => $_has(11);
  @$pb.TagNumber(12)
  void clearMessageBytes() => $_clearField(12);

  /// The message arrived in more than one fragment; the first frame carries
  /// the complete reassembled payload and the others are metadata/preview only.
  /// Additive.
  @$pb.TagNumber(13)
  $core.bool get reassembled => $_getBF(12);
  @$pb.TagNumber(13)
  set reassembled($core.bool value) => $_setBool(12, value);
  @$pb.TagNumber(13)
  $core.bool hasReassembled() => $_has(12);
  @$pb.TagNumber(13)
  void clearReassembled() => $_clearField(13);

  /// The binary hex search index stopped before the end of the message (64 KiB
  /// cap); the stored payload itself may still be complete. Additive.
  @$pb.TagNumber(14)
  $core.bool get payloadHexTruncated => $_getBF(13);
  @$pb.TagNumber(14)
  set payloadHexTruncated($core.bool value) => $_setBool(13, value);
  @$pb.TagNumber(14)
  $core.bool hasPayloadHexTruncated() => $_has(13);
  @$pb.TagNumber(14)
  void clearPayloadHexTruncated() => $_clearField(14);

  /// The frame was injected through SendWebSocketFrame rather than relayed from
  /// a peer. Additive.
  @$pb.TagNumber(15)
  $core.bool get injected => $_getBF(14);
  @$pb.TagNumber(15)
  set injected($core.bool value) => $_setBool(14, value);
  @$pb.TagNumber(15)
  $core.bool hasInjected() => $_has(14);
  @$pb.TagNumber(15)
  void clearInjected() => $_clearField(15);
}

class WebSocketFramesResponse extends $pb.GeneratedMessage {
  factory WebSocketFramesResponse({
    $core.Iterable<WebSocketFrame>? frames,
    $fixnum.Int64? matched,
    $fixnum.Int64? total,
    $core.bool? live,
    $core.int? maxFramePayloadBytes,
  }) {
    final result = WebSocketFramesResponse._();
    if (frames != null) result.frames.addAll(frames);
    if (matched != null) result.matched = matched;
    if (total != null) result.total = total;
    if (live != null) result.live = live;
    if (maxFramePayloadBytes != null)
      result.maxFramePayloadBytes = maxFramePayloadBytes;
    return result;
  }

  WebSocketFramesResponse._();

  factory WebSocketFramesResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      WebSocketFramesResponse()..mergeFromBuffer(data, registry);
  factory WebSocketFramesResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      WebSocketFramesResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'WebSocketFramesResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: WebSocketFramesResponse.$_createMessage)
    ..pPM<WebSocketFrame>(1, _omitFieldNames ? '' : 'frames',
        subBuilder: WebSocketFrame.$_createMessage)
    ..a<$fixnum.Int64>(2, _omitFieldNames ? '' : 'matched', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(3, _omitFieldNames ? '' : 'total', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOB(4, _omitFieldNames ? '' : 'live')
    ..aI(5, _omitFieldNames ? '' : 'maxFramePayloadBytes',
        fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WebSocketFramesResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WebSocketFramesResponse copyWith(
          void Function(WebSocketFramesResponse) updates) =>
      super.copyWith((message) => updates(message as WebSocketFramesResponse))
          as WebSocketFramesResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use WebSocketFramesResponse() / WebSocketFramesResponse.new instead')
  static WebSocketFramesResponse create() => WebSocketFramesResponse._();
  static $pb.GeneratedMessage $_createMessage() => WebSocketFramesResponse._();
  @$core.override
  WebSocketFramesResponse createEmptyInstance() => WebSocketFramesResponse._();
  @$core.pragma('dart2js:noInline')
  static WebSocketFramesResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<WebSocketFramesResponse>(
          WebSocketFramesResponse.$_createMessage);
  static WebSocketFramesResponse? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<WebSocketFrame> get frames => $_getList(0);

  /// Frames of the exchange that matched the query (== total for an empty
  /// query). Additive.
  @$pb.TagNumber(2)
  $fixnum.Int64 get matched => $_getI64(1);
  @$pb.TagNumber(2)
  set matched($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasMatched() => $_has(1);
  @$pb.TagNumber(2)
  void clearMatched() => $_clearField(2);

  /// Every frame captured for the exchange, independent of the query/limit.
  /// Additive.
  @$pb.TagNumber(3)
  $fixnum.Int64 get total => $_getI64(2);
  @$pb.TagNumber(3)
  set total($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasTotal() => $_has(2);
  @$pb.TagNumber(3)
  void clearTotal() => $_clearField(3);

  /// True while the proxy is still relaying this exchange's socket, i.e. while
  /// SendWebSocketFrame can succeed. Additive.
  @$pb.TagNumber(4)
  $core.bool get live => $_getBF(3);
  @$pb.TagNumber(4)
  set live($core.bool value) => $_setBool(3, value);
  @$pb.TagNumber(4)
  $core.bool hasLive() => $_has(3);
  @$pb.TagNumber(4)
  void clearLive() => $_clearField(4);

  /// Largest payload SendWebSocketFrame accepts in one frame. Additive.
  @$pb.TagNumber(5)
  $core.int get maxFramePayloadBytes => $_getIZ(4);
  @$pb.TagNumber(5)
  set maxFramePayloadBytes($core.int value) => $_setUnsignedInt32(4, value);
  @$pb.TagNumber(5)
  $core.bool hasMaxFramePayloadBytes() => $_has(4);
  @$pb.TagNumber(5)
  void clearMaxFramePayloadBytes() => $_clearField(5);
}

class SendWebSocketFrameRequest extends $pb.GeneratedMessage {
  factory SendWebSocketFrameRequest({
    $core.String? exchangeId,
    WebSocketDirection? direction,
    $core.int? opcode,
    $core.List<$core.int>? payload,
    $core.bool? fin,
    $core.bool? masked,
  }) {
    final result = SendWebSocketFrameRequest._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (direction != null) result.direction = direction;
    if (opcode != null) result.opcode = opcode;
    if (payload != null) result.payload = payload;
    if (fin != null) result.fin = fin;
    if (masked != null) result.masked = masked;
    return result;
  }

  SendWebSocketFrameRequest._();

  factory SendWebSocketFrameRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SendWebSocketFrameRequest()..mergeFromBuffer(data, registry);
  factory SendWebSocketFrameRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SendWebSocketFrameRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SendWebSocketFrameRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SendWebSocketFrameRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..aE<WebSocketDirection>(2, _omitFieldNames ? '' : 'direction',
        enumValues: WebSocketDirection.values)
    ..aI(3, _omitFieldNames ? '' : 'opcode', fieldType: $pb.PbFieldType.OU3)
    ..a<$core.List<$core.int>>(
        4, _omitFieldNames ? '' : 'payload', $pb.PbFieldType.OY)
    ..aOB(5, _omitFieldNames ? '' : 'fin')
    ..aOB(6, _omitFieldNames ? '' : 'masked')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SendWebSocketFrameRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SendWebSocketFrameRequest copyWith(
          void Function(SendWebSocketFrameRequest) updates) =>
      super.copyWith((message) => updates(message as SendWebSocketFrameRequest))
          as SendWebSocketFrameRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use SendWebSocketFrameRequest() / SendWebSocketFrameRequest.new instead')
  static SendWebSocketFrameRequest create() => SendWebSocketFrameRequest._();
  static $pb.GeneratedMessage $_createMessage() =>
      SendWebSocketFrameRequest._();
  @$core.override
  SendWebSocketFrameRequest createEmptyInstance() =>
      SendWebSocketFrameRequest._();
  @$core.pragma('dart2js:noInline')
  static SendWebSocketFrameRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SendWebSocketFrameRequest>(
          SendWebSocketFrameRequest.$_createMessage);
  static SendWebSocketFrameRequest? _defaultInstance;

  /// Captured handshake exchange id of a tunnel that is still open.
  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  @$pb.TagNumber(2)
  WebSocketDirection get direction => $_getN(1);
  @$pb.TagNumber(2)
  set direction(WebSocketDirection value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasDirection() => $_has(1);
  @$pb.TagNumber(2)
  void clearDirection() => $_clearField(2);

  /// 1 = text, 2 = binary, 8 = close, 9 = ping, 10 = pong. Continuations and
  /// reserved opcodes are rejected with INVALID_ARGUMENT.
  @$pb.TagNumber(3)
  $core.int get opcode => $_getIZ(2);
  @$pb.TagNumber(3)
  set opcode($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasOpcode() => $_has(2);
  @$pb.TagNumber(3)
  void clearOpcode() => $_clearField(3);

  /// Frame payload. Text must be valid UTF-8; control frames are at most 125 B;
  /// every frame is capped at `max_frame_payload_bytes`.
  @$pb.TagNumber(4)
  $core.List<$core.int> get payload => $_getN(3);
  @$pb.TagNumber(4)
  set payload($core.List<$core.int> value) => $_setBytes(3, value);
  @$pb.TagNumber(4)
  $core.bool hasPayload() => $_has(3);
  @$pb.TagNumber(4)
  void clearPayload() => $_clearField(4);

  /// FIN bit. Only complete messages can be injected, so this must be true.
  @$pb.TagNumber(5)
  $core.bool get fin => $_getBF(4);
  @$pb.TagNumber(5)
  set fin($core.bool value) => $_setBool(4, value);
  @$pb.TagNumber(5)
  $core.bool hasFin() => $_has(4);
  @$pb.TagNumber(5)
  void clearFin() => $_clearField(5);

  /// Advisory masking hint. The daemon applies what the transport requires:
  /// h1 client→server frames are masked, h2/h3 DATA-carried and
  /// server→client frames are not.
  @$pb.TagNumber(6)
  $core.bool get masked => $_getBF(5);
  @$pb.TagNumber(6)
  set masked($core.bool value) => $_setBool(5, value);
  @$pb.TagNumber(6)
  $core.bool hasMasked() => $_has(5);
  @$pb.TagNumber(6)
  void clearMasked() => $_clearField(6);
}

class SendWebSocketFrameResponse extends $pb.GeneratedMessage {
  factory SendWebSocketFrameResponse({
    WebSocketFrame? frame,
  }) {
    final result = SendWebSocketFrameResponse._();
    if (frame != null) result.frame = frame;
    return result;
  }

  SendWebSocketFrameResponse._();

  factory SendWebSocketFrameResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SendWebSocketFrameResponse()..mergeFromBuffer(data, registry);
  factory SendWebSocketFrameResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SendWebSocketFrameResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SendWebSocketFrameResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SendWebSocketFrameResponse.$_createMessage)
    ..aOM<WebSocketFrame>(1, _omitFieldNames ? '' : 'frame',
        subBuilder: WebSocketFrame.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SendWebSocketFrameResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SendWebSocketFrameResponse copyWith(
          void Function(SendWebSocketFrameResponse) updates) =>
      super.copyWith(
              (message) => updates(message as SendWebSocketFrameResponse))
          as SendWebSocketFrameResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use SendWebSocketFrameResponse() / SendWebSocketFrameResponse.new instead')
  static SendWebSocketFrameResponse create() => SendWebSocketFrameResponse._();
  static $pb.GeneratedMessage $_createMessage() =>
      SendWebSocketFrameResponse._();
  @$core.override
  SendWebSocketFrameResponse createEmptyInstance() =>
      SendWebSocketFrameResponse._();
  @$core.pragma('dart2js:noInline')
  static SendWebSocketFrameResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SendWebSocketFrameResponse>(
          SendWebSocketFrameResponse.$_createMessage);
  static SendWebSocketFrameResponse? _defaultInstance;

  /// The injected frame as captured by the observer. Absent in the rare case
  /// where the frame had to wait behind an in-flight fragmented message; refresh
  /// the frame list to see it.
  @$pb.TagNumber(1)
  WebSocketFrame get frame => $_getN(0);
  @$pb.TagNumber(1)
  set frame(WebSocketFrame value) => $_setField(1, value);
  @$pb.TagNumber(1)
  $core.bool hasFrame() => $_has(0);
  @$pb.TagNumber(1)
  void clearFrame() => $_clearField(1);
  @$pb.TagNumber(1)
  WebSocketFrame ensureFrame() => $_ensure(0);
}

/// One frame of an injected message. Fragmented messages must be exactly one
/// message: the first frame is text (1) or binary (2) with FIN=0, middle frames
/// are continuations (0) with FIN=0, and the last is a continuation with FIN=1.
/// A single frame may also be a control frame (8/9/10), mapped to
/// SendWebSocketFrame semantics.
class WebSocketFrameSpec extends $pb.GeneratedMessage {
  factory WebSocketFrameSpec({
    $core.int? opcode,
    $core.List<$core.int>? payload,
    $core.bool? fin,
  }) {
    final result = WebSocketFrameSpec._();
    if (opcode != null) result.opcode = opcode;
    if (payload != null) result.payload = payload;
    if (fin != null) result.fin = fin;
    return result;
  }

  WebSocketFrameSpec._();

  factory WebSocketFrameSpec.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      WebSocketFrameSpec()..mergeFromBuffer(data, registry);
  factory WebSocketFrameSpec.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      WebSocketFrameSpec()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'WebSocketFrameSpec',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: WebSocketFrameSpec.$_createMessage)
    ..aI(1, _omitFieldNames ? '' : 'opcode', fieldType: $pb.PbFieldType.OU3)
    ..a<$core.List<$core.int>>(
        2, _omitFieldNames ? '' : 'payload', $pb.PbFieldType.OY)
    ..aOB(3, _omitFieldNames ? '' : 'fin')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WebSocketFrameSpec clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WebSocketFrameSpec copyWith(void Function(WebSocketFrameSpec) updates) =>
      super.copyWith((message) => updates(message as WebSocketFrameSpec))
          as WebSocketFrameSpec;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use WebSocketFrameSpec() / WebSocketFrameSpec.new instead')
  static WebSocketFrameSpec create() => WebSocketFrameSpec._();
  static $pb.GeneratedMessage $_createMessage() => WebSocketFrameSpec._();
  @$core.override
  WebSocketFrameSpec createEmptyInstance() => WebSocketFrameSpec._();
  @$core.pragma('dart2js:noInline')
  static WebSocketFrameSpec getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<WebSocketFrameSpec>(
          WebSocketFrameSpec.$_createMessage);
  static WebSocketFrameSpec? _defaultInstance;

  @$pb.TagNumber(1)
  $core.int get opcode => $_getIZ(0);
  @$pb.TagNumber(1)
  set opcode($core.int value) => $_setUnsignedInt32(0, value);
  @$pb.TagNumber(1)
  $core.bool hasOpcode() => $_has(0);
  @$pb.TagNumber(1)
  void clearOpcode() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.List<$core.int> get payload => $_getN(1);
  @$pb.TagNumber(2)
  set payload($core.List<$core.int> value) => $_setBytes(1, value);
  @$pb.TagNumber(2)
  $core.bool hasPayload() => $_has(1);
  @$pb.TagNumber(2)
  void clearPayload() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.bool get fin => $_getBF(2);
  @$pb.TagNumber(3)
  set fin($core.bool value) => $_setBool(2, value);
  @$pb.TagNumber(3)
  $core.bool hasFin() => $_has(2);
  @$pb.TagNumber(3)
  void clearFin() => $_clearField(3);
}

class SendWebSocketFramesRequest extends $pb.GeneratedMessage {
  factory SendWebSocketFramesRequest({
    $core.String? exchangeId,
    WebSocketDirection? direction,
    $core.Iterable<WebSocketFrameSpec>? frames,
  }) {
    final result = SendWebSocketFramesRequest._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (direction != null) result.direction = direction;
    if (frames != null) result.frames.addAll(frames);
    return result;
  }

  SendWebSocketFramesRequest._();

  factory SendWebSocketFramesRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SendWebSocketFramesRequest()..mergeFromBuffer(data, registry);
  factory SendWebSocketFramesRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SendWebSocketFramesRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SendWebSocketFramesRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SendWebSocketFramesRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..aE<WebSocketDirection>(2, _omitFieldNames ? '' : 'direction',
        enumValues: WebSocketDirection.values)
    ..pPM<WebSocketFrameSpec>(3, _omitFieldNames ? '' : 'frames',
        subBuilder: WebSocketFrameSpec.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SendWebSocketFramesRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SendWebSocketFramesRequest copyWith(
          void Function(SendWebSocketFramesRequest) updates) =>
      super.copyWith(
              (message) => updates(message as SendWebSocketFramesRequest))
          as SendWebSocketFramesRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use SendWebSocketFramesRequest() / SendWebSocketFramesRequest.new instead')
  static SendWebSocketFramesRequest create() => SendWebSocketFramesRequest._();
  static $pb.GeneratedMessage $_createMessage() =>
      SendWebSocketFramesRequest._();
  @$core.override
  SendWebSocketFramesRequest createEmptyInstance() =>
      SendWebSocketFramesRequest._();
  @$core.pragma('dart2js:noInline')
  static SendWebSocketFramesRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SendWebSocketFramesRequest>(
          SendWebSocketFramesRequest.$_createMessage);
  static SendWebSocketFramesRequest? _defaultInstance;

  /// Captured handshake exchange id of a tunnel that is still open.
  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  @$pb.TagNumber(2)
  WebSocketDirection get direction => $_getN(1);
  @$pb.TagNumber(2)
  set direction(WebSocketDirection value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasDirection() => $_has(1);
  @$pb.TagNumber(2)
  void clearDirection() => $_clearField(2);

  /// At least one frame; at most 4096. Text is validated as UTF-8 across
  /// fragments and the assembled payload is capped at
  /// `max_frame_payload_bytes`.
  @$pb.TagNumber(3)
  $pb.PbList<WebSocketFrameSpec> get frames => $_getList(2);
}

class SendWebSocketFramesResponse extends $pb.GeneratedMessage {
  factory SendWebSocketFramesResponse({
    $core.Iterable<WebSocketFrame>? frames,
  }) {
    final result = SendWebSocketFramesResponse._();
    if (frames != null) result.frames.addAll(frames);
    return result;
  }

  SendWebSocketFramesResponse._();

  factory SendWebSocketFramesResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SendWebSocketFramesResponse()..mergeFromBuffer(data, registry);
  factory SendWebSocketFramesResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SendWebSocketFramesResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SendWebSocketFramesResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SendWebSocketFramesResponse.$_createMessage)
    ..pPM<WebSocketFrame>(1, _omitFieldNames ? '' : 'frames',
        subBuilder: WebSocketFrame.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SendWebSocketFramesResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SendWebSocketFramesResponse copyWith(
          void Function(SendWebSocketFramesResponse) updates) =>
      super.copyWith(
              (message) => updates(message as SendWebSocketFramesResponse))
          as SendWebSocketFramesResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use SendWebSocketFramesResponse() / SendWebSocketFramesResponse.new instead')
  static SendWebSocketFramesResponse create() =>
      SendWebSocketFramesResponse._();
  static $pb.GeneratedMessage $_createMessage() =>
      SendWebSocketFramesResponse._();
  @$core.override
  SendWebSocketFramesResponse createEmptyInstance() =>
      SendWebSocketFramesResponse._();
  @$core.pragma('dart2js:noInline')
  static SendWebSocketFramesResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SendWebSocketFramesResponse>(
          SendWebSocketFramesResponse.$_createMessage);
  static SendWebSocketFramesResponse? _defaultInstance;

  /// Every frame captured for the injected message, in wire order. The first
  /// carries the reassembled payload; continuations are metadata/preview only.
  /// Empty in the rare case where the message had to wait behind an in-flight
  /// fragmented message; refresh the frame list to see it.
  @$pb.TagNumber(1)
  $pb.PbList<WebSocketFrame> get frames => $_getList(0);
}

/// One captured Server-Sent Event.
///
/// Storage design: the complete (bounded) event data is a content-addressed
/// blob, exactly like WebSocket frame payloads; `data_preview` keeps the first
/// 256 B inline so lists need no blob fetch. Live events streamed on
/// `CaptureEvent.sse` carry the complete bounded `data` inline (the blob id is
/// assigned asynchronously by the storage writer) and leave `data` empty when
/// read back through GetSseEvents.
///
/// Per exchange the store keeps the newest 10,000 events (oldest stored rows are
/// evicted once the cap is passed; `sequence` stays monotonic, so the first
/// stored row may not be 0). Live subscribers still see every event.
class SseEvent extends $pb.GeneratedMessage {
  factory SseEvent({
    $core.String? exchangeId,
    $fixnum.Int64? sequence,
    $core.String? event,
    $core.String? id,
    $fixnum.Int64? retry,
    $core.List<$core.int>? dataPreview,
    $core.String? dataBlobId,
    $fixnum.Int64? dataSize,
    $fixnum.Int64? dataBytes,
    $core.bool? truncated,
    $fixnum.Int64? timestampMs,
    $core.List<$core.int>? data,
  }) {
    final result = SseEvent._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (sequence != null) result.sequence = sequence;
    if (event != null) result.event = event;
    if (id != null) result.id = id;
    if (retry != null) result.retry = retry;
    if (dataPreview != null) result.dataPreview = dataPreview;
    if (dataBlobId != null) result.dataBlobId = dataBlobId;
    if (dataSize != null) result.dataSize = dataSize;
    if (dataBytes != null) result.dataBytes = dataBytes;
    if (truncated != null) result.truncated = truncated;
    if (timestampMs != null) result.timestampMs = timestampMs;
    if (data != null) result.data = data;
    return result;
  }

  SseEvent._();

  factory SseEvent.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SseEvent()..mergeFromBuffer(data, registry);
  factory SseEvent.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      SseEvent()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SseEvent',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: SseEvent.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'sequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(3, _omitFieldNames ? '' : 'event')
    ..aOS(4, _omitFieldNames ? '' : 'id')
    ..a<$fixnum.Int64>(5, _omitFieldNames ? '' : 'retry', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$core.List<$core.int>>(
        6, _omitFieldNames ? '' : 'dataPreview', $pb.PbFieldType.OY)
    ..aOS(7, _omitFieldNames ? '' : 'dataBlobId')
    ..a<$fixnum.Int64>(
        8, _omitFieldNames ? '' : 'dataSize', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        9, _omitFieldNames ? '' : 'dataBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOB(10, _omitFieldNames ? '' : 'truncated')
    ..aInt64(11, _omitFieldNames ? '' : 'timestampMs')
    ..a<$core.List<$core.int>>(
        12, _omitFieldNames ? '' : 'data', $pb.PbFieldType.OY)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SseEvent clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SseEvent copyWith(void Function(SseEvent) updates) =>
      super.copyWith((message) => updates(message as SseEvent)) as SseEvent;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use SseEvent() / SseEvent.new instead')
  static SseEvent create() => SseEvent._();
  static $pb.GeneratedMessage $_createMessage() => SseEvent._();
  @$core.override
  SseEvent createEmptyInstance() => SseEvent._();
  @$core.pragma('dart2js:noInline')
  static SseEvent getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SseEvent>(SseEvent.$_createMessage);
  static SseEvent? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  /// Per-exchange wire order, starting at 0.
  @$pb.TagNumber(2)
  $fixnum.Int64 get sequence => $_getI64(1);
  @$pb.TagNumber(2)
  set sequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearSequence() => $_clearField(2);

  /// Event name; `message` when the stream did not set one.
  @$pb.TagNumber(3)
  $core.String get event => $_getSZ(2);
  @$pb.TagNumber(3)
  set event($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasEvent() => $_has(2);
  @$pb.TagNumber(3)
  void clearEvent() => $_clearField(3);

  /// Last event id seen (SSE ids persist across events).
  @$pb.TagNumber(4)
  $core.String get id => $_getSZ(3);
  @$pb.TagNumber(4)
  set id($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasId() => $_has(3);
  @$pb.TagNumber(4)
  void clearId() => $_clearField(4);

  /// Retry hint in milliseconds, when the stream sent one.
  @$pb.TagNumber(5)
  $fixnum.Int64 get retry => $_getI64(4);
  @$pb.TagNumber(5)
  set retry($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasRetry() => $_has(4);
  @$pb.TagNumber(5)
  void clearRetry() => $_clearField(5);

  /// First 256 B of the data, inline.
  @$pb.TagNumber(6)
  $core.List<$core.int> get dataPreview => $_getN(5);
  @$pb.TagNumber(6)
  set dataPreview($core.List<$core.int> value) => $_setBytes(5, value);
  @$pb.TagNumber(6)
  $core.bool hasDataPreview() => $_has(5);
  @$pb.TagNumber(6)
  void clearDataPreview() => $_clearField(6);

  /// Content-addressed blob with the complete event data (stored reads).
  @$pb.TagNumber(7)
  $core.String get dataBlobId => $_getSZ(6);
  @$pb.TagNumber(7)
  set dataBlobId($core.String value) => $_setString(6, value);
  @$pb.TagNumber(7)
  $core.bool hasDataBlobId() => $_has(6);
  @$pb.TagNumber(7)
  void clearDataBlobId() => $_clearField(7);

  /// Bytes stored in `data_blob`, or inline bytes for a live event.
  @$pb.TagNumber(8)
  $fixnum.Int64 get dataSize => $_getI64(7);
  @$pb.TagNumber(8)
  set dataSize($fixnum.Int64 value) => $_setInt64(7, value);
  @$pb.TagNumber(8)
  $core.bool hasDataSize() => $_has(7);
  @$pb.TagNumber(8)
  void clearDataSize() => $_clearField(8);

  /// Data bytes before the per-event cap (>= data_size when truncated).
  @$pb.TagNumber(9)
  $fixnum.Int64 get dataBytes => $_getI64(8);
  @$pb.TagNumber(9)
  set dataBytes($fixnum.Int64 value) => $_setInt64(8, value);
  @$pb.TagNumber(9)
  $core.bool hasDataBytes() => $_has(8);
  @$pb.TagNumber(9)
  void clearDataBytes() => $_clearField(9);

  /// The parser capped the event data (1 MiB / max_body_bytes).
  @$pb.TagNumber(10)
  $core.bool get truncated => $_getBF(9);
  @$pb.TagNumber(10)
  set truncated($core.bool value) => $_setBool(9, value);
  @$pb.TagNumber(10)
  $core.bool hasTruncated() => $_has(9);
  @$pb.TagNumber(10)
  void clearTruncated() => $_clearField(10);

  /// Dispatch time, Unix milliseconds.
  @$pb.TagNumber(11)
  $fixnum.Int64 get timestampMs => $_getI64(10);
  @$pb.TagNumber(11)
  set timestampMs($fixnum.Int64 value) => $_setInt64(10, value);
  @$pb.TagNumber(11)
  $core.bool hasTimestampMs() => $_has(10);
  @$pb.TagNumber(11)
  void clearTimestampMs() => $_clearField(11);

  /// Complete bounded data for a live event; empty when read from the store.
  @$pb.TagNumber(12)
  $core.List<$core.int> get data => $_getN(11);
  @$pb.TagNumber(12)
  set data($core.List<$core.int> value) => $_setBytes(11, value);
  @$pb.TagNumber(12)
  $core.bool hasData() => $_has(11);
  @$pb.TagNumber(12)
  void clearData() => $_clearField(12);
}

class GetSseEventsRequest extends $pb.GeneratedMessage {
  factory GetSseEventsRequest({
    $core.String? exchangeId,
    $core.int? offset,
    $core.int? limit,
  }) {
    final result = GetSseEventsRequest._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (offset != null) result.offset = offset;
    if (limit != null) result.limit = limit;
    return result;
  }

  GetSseEventsRequest._();

  factory GetSseEventsRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetSseEventsRequest()..mergeFromBuffer(data, registry);
  factory GetSseEventsRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetSseEventsRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'GetSseEventsRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: GetSseEventsRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..aI(2, _omitFieldNames ? '' : 'offset', fieldType: $pb.PbFieldType.OU3)
    ..aI(3, _omitFieldNames ? '' : 'limit', fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetSseEventsRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetSseEventsRequest copyWith(void Function(GetSseEventsRequest) updates) =>
      super.copyWith((message) => updates(message as GetSseEventsRequest))
          as GetSseEventsRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use GetSseEventsRequest() / GetSseEventsRequest.new instead')
  static GetSseEventsRequest create() => GetSseEventsRequest._();
  static $pb.GeneratedMessage $_createMessage() => GetSseEventsRequest._();
  @$core.override
  GetSseEventsRequest createEmptyInstance() => GetSseEventsRequest._();
  @$core.pragma('dart2js:noInline')
  static GetSseEventsRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<GetSseEventsRequest>(
          GetSseEventsRequest.$_createMessage);
  static GetSseEventsRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  /// Events to skip, oldest first.
  @$pb.TagNumber(2)
  $core.int get offset => $_getIZ(1);
  @$pb.TagNumber(2)
  set offset($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasOffset() => $_has(1);
  @$pb.TagNumber(2)
  void clearOffset() => $_clearField(2);

  /// Maximum events to return (0 returns none, only the total).
  @$pb.TagNumber(3)
  $core.int get limit => $_getIZ(2);
  @$pb.TagNumber(3)
  set limit($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasLimit() => $_has(2);
  @$pb.TagNumber(3)
  void clearLimit() => $_clearField(3);
}

class GetSseEventsResponse extends $pb.GeneratedMessage {
  factory GetSseEventsResponse({
    $core.Iterable<SseEvent>? events,
    $fixnum.Int64? total,
  }) {
    final result = GetSseEventsResponse._();
    if (events != null) result.events.addAll(events);
    if (total != null) result.total = total;
    return result;
  }

  GetSseEventsResponse._();

  factory GetSseEventsResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetSseEventsResponse()..mergeFromBuffer(data, registry);
  factory GetSseEventsResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetSseEventsResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'GetSseEventsResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: GetSseEventsResponse.$_createMessage)
    ..pPM<SseEvent>(1, _omitFieldNames ? '' : 'events',
        subBuilder: SseEvent.$_createMessage)
    ..a<$fixnum.Int64>(2, _omitFieldNames ? '' : 'total', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetSseEventsResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetSseEventsResponse copyWith(void Function(GetSseEventsResponse) updates) =>
      super.copyWith((message) => updates(message as GetSseEventsResponse))
          as GetSseEventsResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use GetSseEventsResponse() / GetSseEventsResponse.new instead')
  static GetSseEventsResponse create() => GetSseEventsResponse._();
  static $pb.GeneratedMessage $_createMessage() => GetSseEventsResponse._();
  @$core.override
  GetSseEventsResponse createEmptyInstance() => GetSseEventsResponse._();
  @$core.pragma('dart2js:noInline')
  static GetSseEventsResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<GetSseEventsResponse>(
          GetSseEventsResponse.$_createMessage);
  static GetSseEventsResponse? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<SseEvent> get events => $_getList(0);

  /// Stored events for the exchange, independent of offset/limit. At most the
  /// 10,000-event cap; older rows are evicted, not dropped silently.
  @$pb.TagNumber(2)
  $fixnum.Int64 get total => $_getI64(1);
  @$pb.TagNumber(2)
  set total($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasTotal() => $_has(1);
  @$pb.TagNumber(2)
  void clearTotal() => $_clearField(2);
}

/// A captured exchange read back from the store (no live-only fields).
class StoredExchange extends $pb.GeneratedMessage {
  factory StoredExchange({
    $core.String? id,
    $fixnum.Int64? startedAtUnixMs,
    $core.String? method,
    $core.String? url,
    $core.int? status,
    $fixnum.Int64? durationMs,
    $fixnum.Int64? requestBodyBytes,
    $fixnum.Int64? responseBodyBytes,
    $core.bool? tls,
    $core.Iterable<Header>? requestHeaders,
    $core.Iterable<Header>? responseHeaders,
    BlobRef? requestBody,
    BlobRef? responseBody,
    $core.String? httpVersion,
    $core.Iterable<Header>? trailers,
    $core.Iterable<Header>? requestTrailers,
    $core.String? parentExchangeId,
  }) {
    final result = StoredExchange._();
    if (id != null) result.id = id;
    if (startedAtUnixMs != null) result.startedAtUnixMs = startedAtUnixMs;
    if (method != null) result.method = method;
    if (url != null) result.url = url;
    if (status != null) result.status = status;
    if (durationMs != null) result.durationMs = durationMs;
    if (requestBodyBytes != null) result.requestBodyBytes = requestBodyBytes;
    if (responseBodyBytes != null) result.responseBodyBytes = responseBodyBytes;
    if (tls != null) result.tls = tls;
    if (requestHeaders != null) result.requestHeaders.addAll(requestHeaders);
    if (responseHeaders != null) result.responseHeaders.addAll(responseHeaders);
    if (requestBody != null) result.requestBody = requestBody;
    if (responseBody != null) result.responseBody = responseBody;
    if (httpVersion != null) result.httpVersion = httpVersion;
    if (trailers != null) result.trailers.addAll(trailers);
    if (requestTrailers != null) result.requestTrailers.addAll(requestTrailers);
    if (parentExchangeId != null) result.parentExchangeId = parentExchangeId;
    return result;
  }

  StoredExchange._();

  factory StoredExchange.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      StoredExchange()..mergeFromBuffer(data, registry);
  factory StoredExchange.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      StoredExchange()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'StoredExchange',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: StoredExchange.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'id')
    ..aInt64(2, _omitFieldNames ? '' : 'startedAtUnixMs')
    ..aOS(3, _omitFieldNames ? '' : 'method')
    ..aOS(4, _omitFieldNames ? '' : 'url')
    ..aI(5, _omitFieldNames ? '' : 'status', fieldType: $pb.PbFieldType.OU3)
    ..a<$fixnum.Int64>(
        6, _omitFieldNames ? '' : 'durationMs', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        7, _omitFieldNames ? '' : 'requestBodyBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        8, _omitFieldNames ? '' : 'responseBodyBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOB(9, _omitFieldNames ? '' : 'tls')
    ..pPM<Header>(10, _omitFieldNames ? '' : 'requestHeaders',
        subBuilder: Header.$_createMessage)
    ..pPM<Header>(11, _omitFieldNames ? '' : 'responseHeaders',
        subBuilder: Header.$_createMessage)
    ..aOM<BlobRef>(12, _omitFieldNames ? '' : 'requestBody',
        subBuilder: BlobRef.$_createMessage)
    ..aOM<BlobRef>(13, _omitFieldNames ? '' : 'responseBody',
        subBuilder: BlobRef.$_createMessage)
    ..aOS(14, _omitFieldNames ? '' : 'httpVersion')
    ..pPM<Header>(15, _omitFieldNames ? '' : 'trailers',
        subBuilder: Header.$_createMessage)
    ..pPM<Header>(16, _omitFieldNames ? '' : 'requestTrailers',
        subBuilder: Header.$_createMessage)
    ..aOS(17, _omitFieldNames ? '' : 'parentExchangeId')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StoredExchange clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StoredExchange copyWith(void Function(StoredExchange) updates) =>
      super.copyWith((message) => updates(message as StoredExchange))
          as StoredExchange;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use StoredExchange() / StoredExchange.new instead')
  static StoredExchange create() => StoredExchange._();
  static $pb.GeneratedMessage $_createMessage() => StoredExchange._();
  @$core.override
  StoredExchange createEmptyInstance() => StoredExchange._();
  @$core.pragma('dart2js:noInline')
  static StoredExchange getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<StoredExchange>(
          StoredExchange.$_createMessage);
  static StoredExchange? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get id => $_getSZ(0);
  @$pb.TagNumber(1)
  set id($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasId() => $_has(0);
  @$pb.TagNumber(1)
  void clearId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get startedAtUnixMs => $_getI64(1);
  @$pb.TagNumber(2)
  set startedAtUnixMs($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasStartedAtUnixMs() => $_has(1);
  @$pb.TagNumber(2)
  void clearStartedAtUnixMs() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get method => $_getSZ(2);
  @$pb.TagNumber(3)
  set method($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasMethod() => $_has(2);
  @$pb.TagNumber(3)
  void clearMethod() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.String get url => $_getSZ(3);
  @$pb.TagNumber(4)
  set url($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasUrl() => $_has(3);
  @$pb.TagNumber(4)
  void clearUrl() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.int get status => $_getIZ(4);
  @$pb.TagNumber(5)
  set status($core.int value) => $_setUnsignedInt32(4, value);
  @$pb.TagNumber(5)
  $core.bool hasStatus() => $_has(4);
  @$pb.TagNumber(5)
  void clearStatus() => $_clearField(5);

  @$pb.TagNumber(6)
  $fixnum.Int64 get durationMs => $_getI64(5);
  @$pb.TagNumber(6)
  set durationMs($fixnum.Int64 value) => $_setInt64(5, value);
  @$pb.TagNumber(6)
  $core.bool hasDurationMs() => $_has(5);
  @$pb.TagNumber(6)
  void clearDurationMs() => $_clearField(6);

  @$pb.TagNumber(7)
  $fixnum.Int64 get requestBodyBytes => $_getI64(6);
  @$pb.TagNumber(7)
  set requestBodyBytes($fixnum.Int64 value) => $_setInt64(6, value);
  @$pb.TagNumber(7)
  $core.bool hasRequestBodyBytes() => $_has(6);
  @$pb.TagNumber(7)
  void clearRequestBodyBytes() => $_clearField(7);

  @$pb.TagNumber(8)
  $fixnum.Int64 get responseBodyBytes => $_getI64(7);
  @$pb.TagNumber(8)
  set responseBodyBytes($fixnum.Int64 value) => $_setInt64(7, value);
  @$pb.TagNumber(8)
  $core.bool hasResponseBodyBytes() => $_has(7);
  @$pb.TagNumber(8)
  void clearResponseBodyBytes() => $_clearField(8);

  @$pb.TagNumber(9)
  $core.bool get tls => $_getBF(8);
  @$pb.TagNumber(9)
  set tls($core.bool value) => $_setBool(8, value);
  @$pb.TagNumber(9)
  $core.bool hasTls() => $_has(8);
  @$pb.TagNumber(9)
  void clearTls() => $_clearField(9);

  @$pb.TagNumber(10)
  $pb.PbList<Header> get requestHeaders => $_getList(9);

  @$pb.TagNumber(11)
  $pb.PbList<Header> get responseHeaders => $_getList(10);

  @$pb.TagNumber(12)
  BlobRef get requestBody => $_getN(11);
  @$pb.TagNumber(12)
  set requestBody(BlobRef value) => $_setField(12, value);
  @$pb.TagNumber(12)
  $core.bool hasRequestBody() => $_has(11);
  @$pb.TagNumber(12)
  void clearRequestBody() => $_clearField(12);
  @$pb.TagNumber(12)
  BlobRef ensureRequestBody() => $_ensure(11);

  @$pb.TagNumber(13)
  BlobRef get responseBody => $_getN(12);
  @$pb.TagNumber(13)
  set responseBody(BlobRef value) => $_setField(13, value);
  @$pb.TagNumber(13)
  $core.bool hasResponseBody() => $_has(12);
  @$pb.TagNumber(13)
  void clearResponseBody() => $_clearField(13);
  @$pb.TagNumber(13)
  BlobRef ensureResponseBody() => $_ensure(12);

  /// Upstream protocol that carried the exchange: `h2` or `http/1.1`.
  @$pb.TagNumber(14)
  $core.String get httpVersion => $_getSZ(13);
  @$pb.TagNumber(14)
  set httpVersion($core.String value) => $_setString(13, value);
  @$pb.TagNumber(14)
  $core.bool hasHttpVersion() => $_has(13);
  @$pb.TagNumber(14)
  void clearHttpVersion() => $_clearField(14);

  @$pb.TagNumber(15)
  $pb.PbList<Header> get trailers => $_getList(14);

  @$pb.TagNumber(16)
  $pb.PbList<Header> get requestTrailers => $_getList(15);

  /// For a pushed response captured as a child exchange, the exchange that
  /// caused it. Empty for ordinary exchanges. Additive.
  @$pb.TagNumber(17)
  $core.String get parentExchangeId => $_getSZ(16);
  @$pb.TagNumber(17)
  set parentExchangeId($core.String value) => $_setString(16, value);
  @$pb.TagNumber(17)
  $core.bool hasParentExchangeId() => $_has(16);
  @$pb.TagNumber(17)
  void clearParentExchangeId() => $_clearField(17);
}

class StreamEventsRequest extends $pb.GeneratedMessage {
  factory StreamEventsRequest({
    $core.String? sessionId,
    $fixnum.Int64? fromSequence,
    Filter? filter,
  }) {
    final result = StreamEventsRequest._();
    if (sessionId != null) result.sessionId = sessionId;
    if (fromSequence != null) result.fromSequence = fromSequence;
    if (filter != null) result.filter = filter;
    return result;
  }

  StreamEventsRequest._();

  factory StreamEventsRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      StreamEventsRequest()..mergeFromBuffer(data, registry);
  factory StreamEventsRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      StreamEventsRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'StreamEventsRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: StreamEventsRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'sessionId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'fromSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOM<Filter>(3, _omitFieldNames ? '' : 'filter',
        subBuilder: Filter.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StreamEventsRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StreamEventsRequest copyWith(void Function(StreamEventsRequest) updates) =>
      super.copyWith((message) => updates(message as StreamEventsRequest))
          as StreamEventsRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use StreamEventsRequest() / StreamEventsRequest.new instead')
  static StreamEventsRequest create() => StreamEventsRequest._();
  static $pb.GeneratedMessage $_createMessage() => StreamEventsRequest._();
  @$core.override
  StreamEventsRequest createEmptyInstance() => StreamEventsRequest._();
  @$core.pragma('dart2js:noInline')
  static StreamEventsRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<StreamEventsRequest>(
          StreamEventsRequest.$_createMessage);
  static StreamEventsRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get sessionId => $_getSZ(0);
  @$pb.TagNumber(1)
  set sessionId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSessionId() => $_has(0);
  @$pb.TagNumber(1)
  void clearSessionId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get fromSequence => $_getI64(1);
  @$pb.TagNumber(2)
  set fromSequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasFromSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearFromSequence() => $_clearField(2);

  @$pb.TagNumber(3)
  Filter get filter => $_getN(2);
  @$pb.TagNumber(3)
  set filter(Filter value) => $_setField(3, value);
  @$pb.TagNumber(3)
  $core.bool hasFilter() => $_has(2);
  @$pb.TagNumber(3)
  void clearFilter() => $_clearField(3);
  @$pb.TagNumber(3)
  Filter ensureFilter() => $_ensure(2);
}

class GetBlobRangeRequest extends $pb.GeneratedMessage {
  factory GetBlobRangeRequest({
    $core.String? blobId,
    $fixnum.Int64? offset,
    $fixnum.Int64? length,
  }) {
    final result = GetBlobRangeRequest._();
    if (blobId != null) result.blobId = blobId;
    if (offset != null) result.offset = offset;
    if (length != null) result.length = length;
    return result;
  }

  GetBlobRangeRequest._();

  factory GetBlobRangeRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetBlobRangeRequest()..mergeFromBuffer(data, registry);
  factory GetBlobRangeRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      GetBlobRangeRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'GetBlobRangeRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: GetBlobRangeRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'blobId')
    ..a<$fixnum.Int64>(2, _omitFieldNames ? '' : 'offset', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(3, _omitFieldNames ? '' : 'length', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetBlobRangeRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  GetBlobRangeRequest copyWith(void Function(GetBlobRangeRequest) updates) =>
      super.copyWith((message) => updates(message as GetBlobRangeRequest))
          as GetBlobRangeRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use GetBlobRangeRequest() / GetBlobRangeRequest.new instead')
  static GetBlobRangeRequest create() => GetBlobRangeRequest._();
  static $pb.GeneratedMessage $_createMessage() => GetBlobRangeRequest._();
  @$core.override
  GetBlobRangeRequest createEmptyInstance() => GetBlobRangeRequest._();
  @$core.pragma('dart2js:noInline')
  static GetBlobRangeRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<GetBlobRangeRequest>(
          GetBlobRangeRequest.$_createMessage);
  static GetBlobRangeRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get blobId => $_getSZ(0);
  @$pb.TagNumber(1)
  set blobId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasBlobId() => $_has(0);
  @$pb.TagNumber(1)
  void clearBlobId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get offset => $_getI64(1);
  @$pb.TagNumber(2)
  set offset($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasOffset() => $_has(1);
  @$pb.TagNumber(2)
  void clearOffset() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get length => $_getI64(2);
  @$pb.TagNumber(3)
  set length($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasLength() => $_has(2);
  @$pb.TagNumber(3)
  void clearLength() => $_clearField(3);
}

class UpdateFilterRequest extends $pb.GeneratedMessage {
  factory UpdateFilterRequest({
    $core.String? sessionId,
    Filter? filter,
  }) {
    final result = UpdateFilterRequest._();
    if (sessionId != null) result.sessionId = sessionId;
    if (filter != null) result.filter = filter;
    return result;
  }

  UpdateFilterRequest._();

  factory UpdateFilterRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      UpdateFilterRequest()..mergeFromBuffer(data, registry);
  factory UpdateFilterRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      UpdateFilterRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'UpdateFilterRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: UpdateFilterRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'sessionId')
    ..aOM<Filter>(2, _omitFieldNames ? '' : 'filter',
        subBuilder: Filter.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  UpdateFilterRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  UpdateFilterRequest copyWith(void Function(UpdateFilterRequest) updates) =>
      super.copyWith((message) => updates(message as UpdateFilterRequest))
          as UpdateFilterRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use UpdateFilterRequest() / UpdateFilterRequest.new instead')
  static UpdateFilterRequest create() => UpdateFilterRequest._();
  static $pb.GeneratedMessage $_createMessage() => UpdateFilterRequest._();
  @$core.override
  UpdateFilterRequest createEmptyInstance() => UpdateFilterRequest._();
  @$core.pragma('dart2js:noInline')
  static UpdateFilterRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<UpdateFilterRequest>(
          UpdateFilterRequest.$_createMessage);
  static UpdateFilterRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get sessionId => $_getSZ(0);
  @$pb.TagNumber(1)
  set sessionId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSessionId() => $_has(0);
  @$pb.TagNumber(1)
  void clearSessionId() => $_clearField(1);

  @$pb.TagNumber(2)
  Filter get filter => $_getN(1);
  @$pb.TagNumber(2)
  set filter(Filter value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasFilter() => $_has(1);
  @$pb.TagNumber(2)
  void clearFilter() => $_clearField(2);
  @$pb.TagNumber(2)
  Filter ensureFilter() => $_ensure(1);
}

class Filter extends $pb.GeneratedMessage {
  factory Filter({
    $core.Iterable<$core.String>? includeHosts,
    $core.Iterable<$core.String>? excludeHosts,
    $core.Iterable<$core.String>? methods,
    $core.Iterable<$core.int>? statusClasses,
    $core.String? text,
  }) {
    final result = Filter._();
    if (includeHosts != null) result.includeHosts.addAll(includeHosts);
    if (excludeHosts != null) result.excludeHosts.addAll(excludeHosts);
    if (methods != null) result.methods.addAll(methods);
    if (statusClasses != null) result.statusClasses.addAll(statusClasses);
    if (text != null) result.text = text;
    return result;
  }

  Filter._();

  factory Filter.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Filter()..mergeFromBuffer(data, registry);
  factory Filter.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Filter()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'Filter',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: Filter.$_createMessage)
    ..pPS(1, _omitFieldNames ? '' : 'includeHosts')
    ..pPS(2, _omitFieldNames ? '' : 'excludeHosts')
    ..pPS(3, _omitFieldNames ? '' : 'methods')
    ..p<$core.int>(
        4, _omitFieldNames ? '' : 'statusClasses', $pb.PbFieldType.KU3)
    ..aOS(5, _omitFieldNames ? '' : 'text')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Filter clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Filter copyWith(void Function(Filter) updates) =>
      super.copyWith((message) => updates(message as Filter)) as Filter;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use Filter() / Filter.new instead')
  static Filter create() => Filter._();
  static $pb.GeneratedMessage $_createMessage() => Filter._();
  @$core.override
  Filter createEmptyInstance() => Filter._();
  @$core.pragma('dart2js:noInline')
  static Filter getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<Filter>(Filter.$_createMessage);
  static Filter? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<$core.String> get includeHosts => $_getList(0);

  @$pb.TagNumber(2)
  $pb.PbList<$core.String> get excludeHosts => $_getList(1);

  @$pb.TagNumber(3)
  $pb.PbList<$core.String> get methods => $_getList(2);

  @$pb.TagNumber(4)
  $pb.PbList<$core.int> get statusClasses => $_getList(3);

  @$pb.TagNumber(5)
  $core.String get text => $_getSZ(4);
  @$pb.TagNumber(5)
  set text($core.String value) => $_setString(4, value);
  @$pb.TagNumber(5)
  $core.bool hasText() => $_has(4);
  @$pb.TagNumber(5)
  void clearText() => $_clearField(5);
}

class RetentionPolicy extends $pb.GeneratedMessage {
  factory RetentionPolicy({
    $fixnum.Int64? maxBytes,
    $fixnum.Int64? maxAgeSeconds,
    $fixnum.Int64? maxBodyBytes,
  }) {
    final result = RetentionPolicy._();
    if (maxBytes != null) result.maxBytes = maxBytes;
    if (maxAgeSeconds != null) result.maxAgeSeconds = maxAgeSeconds;
    if (maxBodyBytes != null) result.maxBodyBytes = maxBodyBytes;
    return result;
  }

  RetentionPolicy._();

  factory RetentionPolicy.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RetentionPolicy()..mergeFromBuffer(data, registry);
  factory RetentionPolicy.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RetentionPolicy()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'RetentionPolicy',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: RetentionPolicy.$_createMessage)
    ..a<$fixnum.Int64>(
        1, _omitFieldNames ? '' : 'maxBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'maxAgeSeconds', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'maxBodyBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RetentionPolicy clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RetentionPolicy copyWith(void Function(RetentionPolicy) updates) =>
      super.copyWith((message) => updates(message as RetentionPolicy))
          as RetentionPolicy;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use RetentionPolicy() / RetentionPolicy.new instead')
  static RetentionPolicy create() => RetentionPolicy._();
  static $pb.GeneratedMessage $_createMessage() => RetentionPolicy._();
  @$core.override
  RetentionPolicy createEmptyInstance() => RetentionPolicy._();
  @$core.pragma('dart2js:noInline')
  static RetentionPolicy getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<RetentionPolicy>(
          RetentionPolicy.$_createMessage);
  static RetentionPolicy? _defaultInstance;

  @$pb.TagNumber(1)
  $fixnum.Int64 get maxBytes => $_getI64(0);
  @$pb.TagNumber(1)
  set maxBytes($fixnum.Int64 value) => $_setInt64(0, value);
  @$pb.TagNumber(1)
  $core.bool hasMaxBytes() => $_has(0);
  @$pb.TagNumber(1)
  void clearMaxBytes() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get maxAgeSeconds => $_getI64(1);
  @$pb.TagNumber(2)
  set maxAgeSeconds($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasMaxAgeSeconds() => $_has(1);
  @$pb.TagNumber(2)
  void clearMaxAgeSeconds() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get maxBodyBytes => $_getI64(2);
  @$pb.TagNumber(3)
  set maxBodyBytes($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasMaxBodyBytes() => $_has(2);
  @$pb.TagNumber(3)
  void clearMaxBodyBytes() => $_clearField(3);
}

class ReplayExchangeRequest extends $pb.GeneratedMessage {
  factory ReplayExchangeRequest({
    $core.String? exchangeId,
    $core.Iterable<Header>? overrideHeaders,
    BlobRef? overrideBody,
    $core.List<$core.int>? overrideBodyBytes,
    $core.Iterable<$core.String>? removeHeaders,
  }) {
    final result = ReplayExchangeRequest._();
    if (exchangeId != null) result.exchangeId = exchangeId;
    if (overrideHeaders != null) result.overrideHeaders.addAll(overrideHeaders);
    if (overrideBody != null) result.overrideBody = overrideBody;
    if (overrideBodyBytes != null) result.overrideBodyBytes = overrideBodyBytes;
    if (removeHeaders != null) result.removeHeaders.addAll(removeHeaders);
    return result;
  }

  ReplayExchangeRequest._();

  factory ReplayExchangeRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ReplayExchangeRequest()..mergeFromBuffer(data, registry);
  factory ReplayExchangeRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ReplayExchangeRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ReplayExchangeRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ReplayExchangeRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'exchangeId')
    ..pPM<Header>(2, _omitFieldNames ? '' : 'overrideHeaders',
        subBuilder: Header.$_createMessage)
    ..aOM<BlobRef>(3, _omitFieldNames ? '' : 'overrideBody',
        subBuilder: BlobRef.$_createMessage)
    ..a<$core.List<$core.int>>(
        4, _omitFieldNames ? '' : 'overrideBodyBytes', $pb.PbFieldType.OY)
    ..pPS(5, _omitFieldNames ? '' : 'removeHeaders')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ReplayExchangeRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ReplayExchangeRequest copyWith(
          void Function(ReplayExchangeRequest) updates) =>
      super.copyWith((message) => updates(message as ReplayExchangeRequest))
          as ReplayExchangeRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use ReplayExchangeRequest() / ReplayExchangeRequest.new instead')
  static ReplayExchangeRequest create() => ReplayExchangeRequest._();
  static $pb.GeneratedMessage $_createMessage() => ReplayExchangeRequest._();
  @$core.override
  ReplayExchangeRequest createEmptyInstance() => ReplayExchangeRequest._();
  @$core.pragma('dart2js:noInline')
  static ReplayExchangeRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ReplayExchangeRequest>(
          ReplayExchangeRequest.$_createMessage);
  static ReplayExchangeRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get exchangeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set exchangeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasExchangeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearExchangeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $pb.PbList<Header> get overrideHeaders => $_getList(1);

  @$pb.TagNumber(3)
  BlobRef get overrideBody => $_getN(2);
  @$pb.TagNumber(3)
  set overrideBody(BlobRef value) => $_setField(3, value);
  @$pb.TagNumber(3)
  $core.bool hasOverrideBody() => $_has(2);
  @$pb.TagNumber(3)
  void clearOverrideBody() => $_clearField(3);
  @$pb.TagNumber(3)
  BlobRef ensureOverrideBody() => $_ensure(2);

  /// Inline body for CLI/desktop clients; preferred over `override_body` when
  /// set. Additive: proto3 presence distinguishes "no override" from empty.
  @$pb.TagNumber(4)
  $core.List<$core.int> get overrideBodyBytes => $_getN(3);
  @$pb.TagNumber(4)
  set overrideBodyBytes($core.List<$core.int> value) => $_setBytes(3, value);
  @$pb.TagNumber(4)
  $core.bool hasOverrideBodyBytes() => $_has(3);
  @$pb.TagNumber(4)
  void clearOverrideBodyBytes() => $_clearField(4);

  /// Captured request headers to drop before overrides are applied, matched
  /// case-insensitively by name.
  @$pb.TagNumber(5)
  $pb.PbList<$core.String> get removeHeaders => $_getList(4);
}

/// Result of a replay. Draft v1 change: this replaces the previous
/// `ExchangeStarted` return type; an additive change was not possible because
/// the old reply had no room for the outcome. Both fields are populated: the
/// request that was sent and the response that came back.
class ReplayResult extends $pb.GeneratedMessage {
  factory ReplayResult({
    ExchangeStarted? started,
    ExchangeCompleted? completed,
    $core.int? redirectCount,
    $core.Iterable<Header>? trailers,
  }) {
    final result = ReplayResult._();
    if (started != null) result.started = started;
    if (completed != null) result.completed = completed;
    if (redirectCount != null) result.redirectCount = redirectCount;
    if (trailers != null) result.trailers.addAll(trailers);
    return result;
  }

  ReplayResult._();

  factory ReplayResult.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ReplayResult()..mergeFromBuffer(data, registry);
  factory ReplayResult.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ReplayResult()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ReplayResult',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ReplayResult.$_createMessage)
    ..aOM<ExchangeStarted>(1, _omitFieldNames ? '' : 'started',
        subBuilder: ExchangeStarted.$_createMessage)
    ..aOM<ExchangeCompleted>(2, _omitFieldNames ? '' : 'completed',
        subBuilder: ExchangeCompleted.$_createMessage)
    ..aI(3, _omitFieldNames ? '' : 'redirectCount',
        fieldType: $pb.PbFieldType.OU3)
    ..pPM<Header>(4, _omitFieldNames ? '' : 'trailers',
        subBuilder: Header.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ReplayResult clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ReplayResult copyWith(void Function(ReplayResult) updates) =>
      super.copyWith((message) => updates(message as ReplayResult))
          as ReplayResult;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ReplayResult() / ReplayResult.new instead')
  static ReplayResult create() => ReplayResult._();
  static $pb.GeneratedMessage $_createMessage() => ReplayResult._();
  @$core.override
  ReplayResult createEmptyInstance() => ReplayResult._();
  @$core.pragma('dart2js:noInline')
  static ReplayResult getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ReplayResult>(
          ReplayResult.$_createMessage);
  static ReplayResult? _defaultInstance;

  @$pb.TagNumber(1)
  ExchangeStarted get started => $_getN(0);
  @$pb.TagNumber(1)
  set started(ExchangeStarted value) => $_setField(1, value);
  @$pb.TagNumber(1)
  $core.bool hasStarted() => $_has(0);
  @$pb.TagNumber(1)
  void clearStarted() => $_clearField(1);
  @$pb.TagNumber(1)
  ExchangeStarted ensureStarted() => $_ensure(0);

  @$pb.TagNumber(2)
  ExchangeCompleted get completed => $_getN(1);
  @$pb.TagNumber(2)
  set completed(ExchangeCompleted value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasCompleted() => $_has(1);
  @$pb.TagNumber(2)
  void clearCompleted() => $_clearField(2);
  @$pb.TagNumber(2)
  ExchangeCompleted ensureCompleted() => $_ensure(1);

  /// Number of 301/302/303/307/308 hops followed before the final response.
  /// Additive.
  @$pb.TagNumber(3)
  $core.int get redirectCount => $_getIZ(2);
  @$pb.TagNumber(3)
  set redirectCount($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasRedirectCount() => $_has(2);
  @$pb.TagNumber(3)
  void clearRedirectCount() => $_clearField(3);

  /// Trailers received after the final response body (for example gRPC
  /// status). Empty when the origin sent none or did not use chunked framing.
  /// Additive; 3 is already taken by redirect_count.
  @$pb.TagNumber(4)
  $pb.PbList<Header> get trailers => $_getList(3);
}

class ExportSessionRequest extends $pb.GeneratedMessage {
  factory ExportSessionRequest({
    $core.String? sessionId,
    ExportFormat? format,
  }) {
    final result = ExportSessionRequest._();
    if (sessionId != null) result.sessionId = sessionId;
    if (format != null) result.format = format;
    return result;
  }

  ExportSessionRequest._();

  factory ExportSessionRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExportSessionRequest()..mergeFromBuffer(data, registry);
  factory ExportSessionRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExportSessionRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ExportSessionRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ExportSessionRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'sessionId')
    ..aE<ExportFormat>(2, _omitFieldNames ? '' : 'format',
        enumValues: ExportFormat.values)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExportSessionRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExportSessionRequest copyWith(void Function(ExportSessionRequest) updates) =>
      super.copyWith((message) => updates(message as ExportSessionRequest))
          as ExportSessionRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use ExportSessionRequest() / ExportSessionRequest.new instead')
  static ExportSessionRequest create() => ExportSessionRequest._();
  static $pb.GeneratedMessage $_createMessage() => ExportSessionRequest._();
  @$core.override
  ExportSessionRequest createEmptyInstance() => ExportSessionRequest._();
  @$core.pragma('dart2js:noInline')
  static ExportSessionRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ExportSessionRequest>(
          ExportSessionRequest.$_createMessage);
  static ExportSessionRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get sessionId => $_getSZ(0);
  @$pb.TagNumber(1)
  set sessionId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSessionId() => $_has(0);
  @$pb.TagNumber(1)
  void clearSessionId() => $_clearField(1);

  @$pb.TagNumber(2)
  ExportFormat get format => $_getN(1);
  @$pb.TagNumber(2)
  set format(ExportFormat value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasFormat() => $_has(1);
  @$pb.TagNumber(2)
  void clearFormat() => $_clearField(2);
}

/// HAR 1.2 import. `json` is the complete document (not a body blob): a HAR is
/// metadata plus inline/base64 bodies and can be large; the daemon enforces a
/// 50 MiB cap.
class ImportHarRequest extends $pb.GeneratedMessage {
  factory ImportHarRequest({
    $core.List<$core.int>? json,
    $core.String? name,
  }) {
    final result = ImportHarRequest._();
    if (json != null) result.json = json;
    if (name != null) result.name = name;
    return result;
  }

  ImportHarRequest._();

  factory ImportHarRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ImportHarRequest()..mergeFromBuffer(data, registry);
  factory ImportHarRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ImportHarRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ImportHarRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ImportHarRequest.$_createMessage)
    ..a<$core.List<$core.int>>(
        1, _omitFieldNames ? '' : 'json', $pb.PbFieldType.OY)
    ..aOS(2, _omitFieldNames ? '' : 'name')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ImportHarRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ImportHarRequest copyWith(void Function(ImportHarRequest) updates) =>
      super.copyWith((message) => updates(message as ImportHarRequest))
          as ImportHarRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ImportHarRequest() / ImportHarRequest.new instead')
  static ImportHarRequest create() => ImportHarRequest._();
  static $pb.GeneratedMessage $_createMessage() => ImportHarRequest._();
  @$core.override
  ImportHarRequest createEmptyInstance() => ImportHarRequest._();
  @$core.pragma('dart2js:noInline')
  static ImportHarRequest getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ImportHarRequest>(
          ImportHarRequest.$_createMessage);
  static ImportHarRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.List<$core.int> get json => $_getN(0);
  @$pb.TagNumber(1)
  set json($core.List<$core.int> value) => $_setBytes(0, value);
  @$pb.TagNumber(1)
  $core.bool hasJson() => $_has(0);
  @$pb.TagNumber(1)
  void clearJson() => $_clearField(1);

  /// Display name for the new session; blank falls back to "HAR import".
  @$pb.TagNumber(2)
  $core.String get name => $_getSZ(1);
  @$pb.TagNumber(2)
  set name($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasName() => $_has(1);
  @$pb.TagNumber(2)
  void clearName() => $_clearField(2);
}

class ExportSessionResponse extends $pb.GeneratedMessage {
  factory ExportSessionResponse({
    $core.String? blobId,
    $fixnum.Int64? size,
  }) {
    final result = ExportSessionResponse._();
    if (blobId != null) result.blobId = blobId;
    if (size != null) result.size = size;
    return result;
  }

  ExportSessionResponse._();

  factory ExportSessionResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExportSessionResponse()..mergeFromBuffer(data, registry);
  factory ExportSessionResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ExportSessionResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ExportSessionResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ExportSessionResponse.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'blobId')
    ..a<$fixnum.Int64>(2, _omitFieldNames ? '' : 'size', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExportSessionResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ExportSessionResponse copyWith(
          void Function(ExportSessionResponse) updates) =>
      super.copyWith((message) => updates(message as ExportSessionResponse))
          as ExportSessionResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use ExportSessionResponse() / ExportSessionResponse.new instead')
  static ExportSessionResponse create() => ExportSessionResponse._();
  static $pb.GeneratedMessage $_createMessage() => ExportSessionResponse._();
  @$core.override
  ExportSessionResponse createEmptyInstance() => ExportSessionResponse._();
  @$core.pragma('dart2js:noInline')
  static ExportSessionResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ExportSessionResponse>(
          ExportSessionResponse.$_createMessage);
  static ExportSessionResponse? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get blobId => $_getSZ(0);
  @$pb.TagNumber(1)
  set blobId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasBlobId() => $_has(0);
  @$pb.TagNumber(1)
  void clearBlobId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get size => $_getI64(1);
  @$pb.TagNumber(2)
  set size($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasSize() => $_has(1);
  @$pb.TagNumber(2)
  void clearSize() => $_clearField(2);
}

class RenameSessionRequest extends $pb.GeneratedMessage {
  factory RenameSessionRequest({
    $core.String? sessionId,
    $core.String? name,
  }) {
    final result = RenameSessionRequest._();
    if (sessionId != null) result.sessionId = sessionId;
    if (name != null) result.name = name;
    return result;
  }

  RenameSessionRequest._();

  factory RenameSessionRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RenameSessionRequest()..mergeFromBuffer(data, registry);
  factory RenameSessionRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RenameSessionRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'RenameSessionRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: RenameSessionRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'sessionId')
    ..aOS(2, _omitFieldNames ? '' : 'name')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RenameSessionRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RenameSessionRequest copyWith(void Function(RenameSessionRequest) updates) =>
      super.copyWith((message) => updates(message as RenameSessionRequest))
          as RenameSessionRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use RenameSessionRequest() / RenameSessionRequest.new instead')
  static RenameSessionRequest create() => RenameSessionRequest._();
  static $pb.GeneratedMessage $_createMessage() => RenameSessionRequest._();
  @$core.override
  RenameSessionRequest createEmptyInstance() => RenameSessionRequest._();
  @$core.pragma('dart2js:noInline')
  static RenameSessionRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<RenameSessionRequest>(
          RenameSessionRequest.$_createMessage);
  static RenameSessionRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get sessionId => $_getSZ(0);
  @$pb.TagNumber(1)
  set sessionId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSessionId() => $_has(0);
  @$pb.TagNumber(1)
  void clearSessionId() => $_clearField(1);

  /// Trimmed, non-empty display name.
  @$pb.TagNumber(2)
  $core.String get name => $_getSZ(1);
  @$pb.TagNumber(2)
  set name($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasName() => $_has(1);
  @$pb.TagNumber(2)
  void clearName() => $_clearField(2);
}

class DeleteSessionRequest extends $pb.GeneratedMessage {
  factory DeleteSessionRequest({
    $core.String? sessionId,
  }) {
    final result = DeleteSessionRequest._();
    if (sessionId != null) result.sessionId = sessionId;
    return result;
  }

  DeleteSessionRequest._();

  factory DeleteSessionRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      DeleteSessionRequest()..mergeFromBuffer(data, registry);
  factory DeleteSessionRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      DeleteSessionRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'DeleteSessionRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: DeleteSessionRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'sessionId')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  DeleteSessionRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  DeleteSessionRequest copyWith(void Function(DeleteSessionRequest) updates) =>
      super.copyWith((message) => updates(message as DeleteSessionRequest))
          as DeleteSessionRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use DeleteSessionRequest() / DeleteSessionRequest.new instead')
  static DeleteSessionRequest create() => DeleteSessionRequest._();
  static $pb.GeneratedMessage $_createMessage() => DeleteSessionRequest._();
  @$core.override
  DeleteSessionRequest createEmptyInstance() => DeleteSessionRequest._();
  @$core.pragma('dart2js:noInline')
  static DeleteSessionRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<DeleteSessionRequest>(
          DeleteSessionRequest.$_createMessage);
  static DeleteSessionRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get sessionId => $_getSZ(0);
  @$pb.TagNumber(1)
  set sessionId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasSessionId() => $_has(0);
  @$pb.TagNumber(1)
  void clearSessionId() => $_clearField(1);
}

class BeginPairingRequest extends $pb.GeneratedMessage {
  factory BeginPairingRequest({
    $core.String? deviceName,
    $core.String? deviceKind,
  }) {
    final result = BeginPairingRequest._();
    if (deviceName != null) result.deviceName = deviceName;
    if (deviceKind != null) result.deviceKind = deviceKind;
    return result;
  }

  BeginPairingRequest._();

  factory BeginPairingRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      BeginPairingRequest()..mergeFromBuffer(data, registry);
  factory BeginPairingRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      BeginPairingRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'BeginPairingRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: BeginPairingRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'deviceName')
    ..aOS(2, _omitFieldNames ? '' : 'deviceKind')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  BeginPairingRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  BeginPairingRequest copyWith(void Function(BeginPairingRequest) updates) =>
      super.copyWith((message) => updates(message as BeginPairingRequest))
          as BeginPairingRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use BeginPairingRequest() / BeginPairingRequest.new instead')
  static BeginPairingRequest create() => BeginPairingRequest._();
  static $pb.GeneratedMessage $_createMessage() => BeginPairingRequest._();
  @$core.override
  BeginPairingRequest createEmptyInstance() => BeginPairingRequest._();
  @$core.pragma('dart2js:noInline')
  static BeginPairingRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<BeginPairingRequest>(
          BeginPairingRequest.$_createMessage);
  static BeginPairingRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get deviceName => $_getSZ(0);
  @$pb.TagNumber(1)
  set deviceName($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasDeviceName() => $_has(0);
  @$pb.TagNumber(1)
  void clearDeviceName() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get deviceKind => $_getSZ(1);
  @$pb.TagNumber(2)
  set deviceKind($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasDeviceKind() => $_has(1);
  @$pb.TagNumber(2)
  void clearDeviceKind() => $_clearField(2);
}

class PairingOffer extends $pb.GeneratedMessage {
  factory PairingOffer({
    $core.String? pairingId,
    $core.String? code,
    $fixnum.Int64? expiresAtUnixMs,
    $core.List<$core.int>? hostCertificateFingerprint,
    $core.String? host,
    $core.int? port,
    $core.List<$core.int>? hostCertificate,
  }) {
    final result = PairingOffer._();
    if (pairingId != null) result.pairingId = pairingId;
    if (code != null) result.code = code;
    if (expiresAtUnixMs != null) result.expiresAtUnixMs = expiresAtUnixMs;
    if (hostCertificateFingerprint != null)
      result.hostCertificateFingerprint = hostCertificateFingerprint;
    if (host != null) result.host = host;
    if (port != null) result.port = port;
    if (hostCertificate != null) result.hostCertificate = hostCertificate;
    return result;
  }

  PairingOffer._();

  factory PairingOffer.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PairingOffer()..mergeFromBuffer(data, registry);
  factory PairingOffer.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PairingOffer()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'PairingOffer',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: PairingOffer.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'pairingId')
    ..aOS(2, _omitFieldNames ? '' : 'code')
    ..aInt64(3, _omitFieldNames ? '' : 'expiresAtUnixMs')
    ..a<$core.List<$core.int>>(4,
        _omitFieldNames ? '' : 'hostCertificateFingerprint', $pb.PbFieldType.OY)
    ..aOS(5, _omitFieldNames ? '' : 'host')
    ..aI(6, _omitFieldNames ? '' : 'port', fieldType: $pb.PbFieldType.OU3)
    ..a<$core.List<$core.int>>(
        7, _omitFieldNames ? '' : 'hostCertificate', $pb.PbFieldType.OY)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PairingOffer clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PairingOffer copyWith(void Function(PairingOffer) updates) =>
      super.copyWith((message) => updates(message as PairingOffer))
          as PairingOffer;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use PairingOffer() / PairingOffer.new instead')
  static PairingOffer create() => PairingOffer._();
  static $pb.GeneratedMessage $_createMessage() => PairingOffer._();
  @$core.override
  PairingOffer createEmptyInstance() => PairingOffer._();
  @$core.pragma('dart2js:noInline')
  static PairingOffer getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<PairingOffer>(
          PairingOffer.$_createMessage);
  static PairingOffer? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get pairingId => $_getSZ(0);
  @$pb.TagNumber(1)
  set pairingId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasPairingId() => $_has(0);
  @$pb.TagNumber(1)
  void clearPairingId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get code => $_getSZ(1);
  @$pb.TagNumber(2)
  set code($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCode() => $_has(1);
  @$pb.TagNumber(2)
  void clearCode() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get expiresAtUnixMs => $_getI64(2);
  @$pb.TagNumber(3)
  set expiresAtUnixMs($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasExpiresAtUnixMs() => $_has(2);
  @$pb.TagNumber(3)
  void clearExpiresAtUnixMs() => $_clearField(3);

  /// Enough to build a QR/manual pairing form. Fingerprint is SHA-256 of the
  /// DER certificate; the companion pins it before claiming.
  @$pb.TagNumber(4)
  $core.List<$core.int> get hostCertificateFingerprint => $_getN(3);
  @$pb.TagNumber(4)
  set hostCertificateFingerprint($core.List<$core.int> value) =>
      $_setBytes(3, value);
  @$pb.TagNumber(4)
  $core.bool hasHostCertificateFingerprint() => $_has(3);
  @$pb.TagNumber(4)
  void clearHostCertificateFingerprint() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.String get host => $_getSZ(4);
  @$pb.TagNumber(5)
  set host($core.String value) => $_setString(4, value);
  @$pb.TagNumber(5)
  $core.bool hasHost() => $_has(4);
  @$pb.TagNumber(5)
  void clearHost() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.int get port => $_getIZ(5);
  @$pb.TagNumber(6)
  set port($core.int value) => $_setUnsignedInt32(5, value);
  @$pb.TagNumber(6)
  $core.bool hasPort() => $_has(5);
  @$pb.TagNumber(6)
  void clearPort() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.List<$core.int> get hostCertificate => $_getN(6);
  @$pb.TagNumber(7)
  set hostCertificate($core.List<$core.int> value) => $_setBytes(6, value);
  @$pb.TagNumber(7)
  $core.bool hasHostCertificate() => $_has(6);
  @$pb.TagNumber(7)
  void clearHostCertificate() => $_clearField(7);
}

class ClaimPairingRequest extends $pb.GeneratedMessage {
  factory ClaimPairingRequest({
    $core.String? pairingId,
    $core.String? code,
    $core.String? devicePublicKey,
  }) {
    final result = ClaimPairingRequest._();
    if (pairingId != null) result.pairingId = pairingId;
    if (code != null) result.code = code;
    if (devicePublicKey != null) result.devicePublicKey = devicePublicKey;
    return result;
  }

  ClaimPairingRequest._();

  factory ClaimPairingRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ClaimPairingRequest()..mergeFromBuffer(data, registry);
  factory ClaimPairingRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ClaimPairingRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ClaimPairingRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ClaimPairingRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'pairingId')
    ..aOS(2, _omitFieldNames ? '' : 'code')
    ..aOS(3, _omitFieldNames ? '' : 'devicePublicKey')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ClaimPairingRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ClaimPairingRequest copyWith(void Function(ClaimPairingRequest) updates) =>
      super.copyWith((message) => updates(message as ClaimPairingRequest))
          as ClaimPairingRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use ClaimPairingRequest() / ClaimPairingRequest.new instead')
  static ClaimPairingRequest create() => ClaimPairingRequest._();
  static $pb.GeneratedMessage $_createMessage() => ClaimPairingRequest._();
  @$core.override
  ClaimPairingRequest createEmptyInstance() => ClaimPairingRequest._();
  @$core.pragma('dart2js:noInline')
  static ClaimPairingRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ClaimPairingRequest>(
          ClaimPairingRequest.$_createMessage);
  static ClaimPairingRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get pairingId => $_getSZ(0);
  @$pb.TagNumber(1)
  set pairingId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasPairingId() => $_has(0);
  @$pb.TagNumber(1)
  void clearPairingId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get code => $_getSZ(1);
  @$pb.TagNumber(2)
  set code($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCode() => $_has(1);
  @$pb.TagNumber(2)
  void clearCode() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get devicePublicKey => $_getSZ(2);
  @$pb.TagNumber(3)
  set devicePublicKey($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasDevicePublicKey() => $_has(2);
  @$pb.TagNumber(3)
  void clearDevicePublicKey() => $_clearField(3);
}

class PairingResult extends $pb.GeneratedMessage {
  factory PairingResult({
    $core.String? deviceId,
    $core.String? accessToken,
    $core.String? host,
    $core.int? port,
    $core.List<$core.int>? hostCertificateFingerprint,
    $core.List<$core.int>? hostCertificate,
  }) {
    final result = PairingResult._();
    if (deviceId != null) result.deviceId = deviceId;
    if (accessToken != null) result.accessToken = accessToken;
    if (host != null) result.host = host;
    if (port != null) result.port = port;
    if (hostCertificateFingerprint != null)
      result.hostCertificateFingerprint = hostCertificateFingerprint;
    if (hostCertificate != null) result.hostCertificate = hostCertificate;
    return result;
  }

  PairingResult._();

  factory PairingResult.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PairingResult()..mergeFromBuffer(data, registry);
  factory PairingResult.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PairingResult()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'PairingResult',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: PairingResult.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'deviceId')
    ..aOS(2, _omitFieldNames ? '' : 'accessToken')
    ..aOS(3, _omitFieldNames ? '' : 'host')
    ..aI(4, _omitFieldNames ? '' : 'port', fieldType: $pb.PbFieldType.OU3)
    ..a<$core.List<$core.int>>(5,
        _omitFieldNames ? '' : 'hostCertificateFingerprint', $pb.PbFieldType.OY)
    ..a<$core.List<$core.int>>(
        6, _omitFieldNames ? '' : 'hostCertificate', $pb.PbFieldType.OY)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PairingResult clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PairingResult copyWith(void Function(PairingResult) updates) =>
      super.copyWith((message) => updates(message as PairingResult))
          as PairingResult;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use PairingResult() / PairingResult.new instead')
  static PairingResult create() => PairingResult._();
  static $pb.GeneratedMessage $_createMessage() => PairingResult._();
  @$core.override
  PairingResult createEmptyInstance() => PairingResult._();
  @$core.pragma('dart2js:noInline')
  static PairingResult getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<PairingResult>(
          PairingResult.$_createMessage);
  static PairingResult? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get deviceId => $_getSZ(0);
  @$pb.TagNumber(1)
  set deviceId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasDeviceId() => $_has(0);
  @$pb.TagNumber(1)
  void clearDeviceId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get accessToken => $_getSZ(1);
  @$pb.TagNumber(2)
  set accessToken($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasAccessToken() => $_has(1);
  @$pb.TagNumber(2)
  void clearAccessToken() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get host => $_getSZ(2);
  @$pb.TagNumber(3)
  set host($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasHost() => $_has(2);
  @$pb.TagNumber(3)
  void clearHost() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.int get port => $_getIZ(3);
  @$pb.TagNumber(4)
  set port($core.int value) => $_setUnsignedInt32(3, value);
  @$pb.TagNumber(4)
  $core.bool hasPort() => $_has(3);
  @$pb.TagNumber(4)
  void clearPort() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.List<$core.int> get hostCertificateFingerprint => $_getN(4);
  @$pb.TagNumber(5)
  set hostCertificateFingerprint($core.List<$core.int> value) =>
      $_setBytes(4, value);
  @$pb.TagNumber(5)
  $core.bool hasHostCertificateFingerprint() => $_has(4);
  @$pb.TagNumber(5)
  void clearHostCertificateFingerprint() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.List<$core.int> get hostCertificate => $_getN(5);
  @$pb.TagNumber(6)
  set hostCertificate($core.List<$core.int> value) => $_setBytes(5, value);
  @$pb.TagNumber(6)
  $core.bool hasHostCertificate() => $_has(5);
  @$pb.TagNumber(6)
  void clearHostCertificate() => $_clearField(6);
}

class RevokeDeviceRequest extends $pb.GeneratedMessage {
  factory RevokeDeviceRequest({
    $core.String? deviceId,
  }) {
    final result = RevokeDeviceRequest._();
    if (deviceId != null) result.deviceId = deviceId;
    return result;
  }

  RevokeDeviceRequest._();

  factory RevokeDeviceRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RevokeDeviceRequest()..mergeFromBuffer(data, registry);
  factory RevokeDeviceRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RevokeDeviceRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'RevokeDeviceRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: RevokeDeviceRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'deviceId')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RevokeDeviceRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RevokeDeviceRequest copyWith(void Function(RevokeDeviceRequest) updates) =>
      super.copyWith((message) => updates(message as RevokeDeviceRequest))
          as RevokeDeviceRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use RevokeDeviceRequest() / RevokeDeviceRequest.new instead')
  static RevokeDeviceRequest create() => RevokeDeviceRequest._();
  static $pb.GeneratedMessage $_createMessage() => RevokeDeviceRequest._();
  @$core.override
  RevokeDeviceRequest createEmptyInstance() => RevokeDeviceRequest._();
  @$core.pragma('dart2js:noInline')
  static RevokeDeviceRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<RevokeDeviceRequest>(
          RevokeDeviceRequest.$_createMessage);
  static RevokeDeviceRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get deviceId => $_getSZ(0);
  @$pb.TagNumber(1)
  set deviceId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasDeviceId() => $_has(0);
  @$pb.TagNumber(1)
  void clearDeviceId() => $_clearField(1);
}

class PairedDevice extends $pb.GeneratedMessage {
  factory PairedDevice({
    $core.String? id,
    $core.String? name,
    $core.String? kind,
    $fixnum.Int64? createdAtUnixMs,
    $fixnum.Int64? lastSeenUnixMs,
  }) {
    final result = PairedDevice._();
    if (id != null) result.id = id;
    if (name != null) result.name = name;
    if (kind != null) result.kind = kind;
    if (createdAtUnixMs != null) result.createdAtUnixMs = createdAtUnixMs;
    if (lastSeenUnixMs != null) result.lastSeenUnixMs = lastSeenUnixMs;
    return result;
  }

  PairedDevice._();

  factory PairedDevice.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PairedDevice()..mergeFromBuffer(data, registry);
  factory PairedDevice.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PairedDevice()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'PairedDevice',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: PairedDevice.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'id')
    ..aOS(2, _omitFieldNames ? '' : 'name')
    ..aOS(3, _omitFieldNames ? '' : 'kind')
    ..aInt64(4, _omitFieldNames ? '' : 'createdAtUnixMs')
    ..aInt64(5, _omitFieldNames ? '' : 'lastSeenUnixMs')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PairedDevice clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PairedDevice copyWith(void Function(PairedDevice) updates) =>
      super.copyWith((message) => updates(message as PairedDevice))
          as PairedDevice;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use PairedDevice() / PairedDevice.new instead')
  static PairedDevice create() => PairedDevice._();
  static $pb.GeneratedMessage $_createMessage() => PairedDevice._();
  @$core.override
  PairedDevice createEmptyInstance() => PairedDevice._();
  @$core.pragma('dart2js:noInline')
  static PairedDevice getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<PairedDevice>(
          PairedDevice.$_createMessage);
  static PairedDevice? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get id => $_getSZ(0);
  @$pb.TagNumber(1)
  set id($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasId() => $_has(0);
  @$pb.TagNumber(1)
  void clearId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get name => $_getSZ(1);
  @$pb.TagNumber(2)
  set name($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasName() => $_has(1);
  @$pb.TagNumber(2)
  void clearName() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get kind => $_getSZ(2);
  @$pb.TagNumber(3)
  set kind($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasKind() => $_has(2);
  @$pb.TagNumber(3)
  void clearKind() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get createdAtUnixMs => $_getI64(3);
  @$pb.TagNumber(4)
  set createdAtUnixMs($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasCreatedAtUnixMs() => $_has(3);
  @$pb.TagNumber(4)
  void clearCreatedAtUnixMs() => $_clearField(4);

  @$pb.TagNumber(5)
  $fixnum.Int64 get lastSeenUnixMs => $_getI64(4);
  @$pb.TagNumber(5)
  set lastSeenUnixMs($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasLastSeenUnixMs() => $_has(4);
  @$pb.TagNumber(5)
  void clearLastSeenUnixMs() => $_clearField(5);
}

class PairedDeviceList extends $pb.GeneratedMessage {
  factory PairedDeviceList({
    $core.Iterable<PairedDevice>? devices,
  }) {
    final result = PairedDeviceList._();
    if (devices != null) result.devices.addAll(devices);
    return result;
  }

  PairedDeviceList._();

  factory PairedDeviceList.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PairedDeviceList()..mergeFromBuffer(data, registry);
  factory PairedDeviceList.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      PairedDeviceList()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'PairedDeviceList',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: PairedDeviceList.$_createMessage)
    ..pPM<PairedDevice>(1, _omitFieldNames ? '' : 'devices',
        subBuilder: PairedDevice.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PairedDeviceList clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PairedDeviceList copyWith(void Function(PairedDeviceList) updates) =>
      super.copyWith((message) => updates(message as PairedDeviceList))
          as PairedDeviceList;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use PairedDeviceList() / PairedDeviceList.new instead')
  static PairedDeviceList create() => PairedDeviceList._();
  static $pb.GeneratedMessage $_createMessage() => PairedDeviceList._();
  @$core.override
  PairedDeviceList createEmptyInstance() => PairedDeviceList._();
  @$core.pragma('dart2js:noInline')
  static PairedDeviceList getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<PairedDeviceList>(
          PairedDeviceList.$_createMessage);
  static PairedDeviceList? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<PairedDevice> get devices => $_getList(0);
}

class RemoteAccessRequest extends $pb.GeneratedMessage {
  factory RemoteAccessRequest({
    $core.bool? enabled,
    $core.String? listen,
  }) {
    final result = RemoteAccessRequest._();
    if (enabled != null) result.enabled = enabled;
    if (listen != null) result.listen = listen;
    return result;
  }

  RemoteAccessRequest._();

  factory RemoteAccessRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RemoteAccessRequest()..mergeFromBuffer(data, registry);
  factory RemoteAccessRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RemoteAccessRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'RemoteAccessRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: RemoteAccessRequest.$_createMessage)
    ..aOB(1, _omitFieldNames ? '' : 'enabled')
    ..aOS(2, _omitFieldNames ? '' : 'listen')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RemoteAccessRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RemoteAccessRequest copyWith(void Function(RemoteAccessRequest) updates) =>
      super.copyWith((message) => updates(message as RemoteAccessRequest))
          as RemoteAccessRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core
      .Deprecated('Use RemoteAccessRequest() / RemoteAccessRequest.new instead')
  static RemoteAccessRequest create() => RemoteAccessRequest._();
  static $pb.GeneratedMessage $_createMessage() => RemoteAccessRequest._();
  @$core.override
  RemoteAccessRequest createEmptyInstance() => RemoteAccessRequest._();
  @$core.pragma('dart2js:noInline')
  static RemoteAccessRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<RemoteAccessRequest>(
          RemoteAccessRequest.$_createMessage);
  static RemoteAccessRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.bool get enabled => $_getBF(0);
  @$pb.TagNumber(1)
  set enabled($core.bool value) => $_setBool(0, value);
  @$pb.TagNumber(1)
  $core.bool hasEnabled() => $_has(0);
  @$pb.TagNumber(1)
  void clearEnabled() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get listen => $_getSZ(1);
  @$pb.TagNumber(2)
  set listen($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasListen() => $_has(1);
  @$pb.TagNumber(2)
  void clearListen() => $_clearField(2);
}

class RemoteStatus extends $pb.GeneratedMessage {
  factory RemoteStatus({
    $core.bool? enabled,
    $core.String? listen,
    $core.List<$core.int>? certificateFingerprint,
    $core.List<$core.int>? certificate,
    $core.int? pairedDevices,
    $core.String? error,
  }) {
    final result = RemoteStatus._();
    if (enabled != null) result.enabled = enabled;
    if (listen != null) result.listen = listen;
    if (certificateFingerprint != null)
      result.certificateFingerprint = certificateFingerprint;
    if (certificate != null) result.certificate = certificate;
    if (pairedDevices != null) result.pairedDevices = pairedDevices;
    if (error != null) result.error = error;
    return result;
  }

  RemoteStatus._();

  factory RemoteStatus.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RemoteStatus()..mergeFromBuffer(data, registry);
  factory RemoteStatus.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      RemoteStatus()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'RemoteStatus',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: RemoteStatus.$_createMessage)
    ..aOB(1, _omitFieldNames ? '' : 'enabled')
    ..aOS(2, _omitFieldNames ? '' : 'listen')
    ..a<$core.List<$core.int>>(
        3, _omitFieldNames ? '' : 'certificateFingerprint', $pb.PbFieldType.OY)
    ..a<$core.List<$core.int>>(
        4, _omitFieldNames ? '' : 'certificate', $pb.PbFieldType.OY)
    ..aI(5, _omitFieldNames ? '' : 'pairedDevices',
        fieldType: $pb.PbFieldType.OU3)
    ..aOS(6, _omitFieldNames ? '' : 'error')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RemoteStatus clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RemoteStatus copyWith(void Function(RemoteStatus) updates) =>
      super.copyWith((message) => updates(message as RemoteStatus))
          as RemoteStatus;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use RemoteStatus() / RemoteStatus.new instead')
  static RemoteStatus create() => RemoteStatus._();
  static $pb.GeneratedMessage $_createMessage() => RemoteStatus._();
  @$core.override
  RemoteStatus createEmptyInstance() => RemoteStatus._();
  @$core.pragma('dart2js:noInline')
  static RemoteStatus getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<RemoteStatus>(
          RemoteStatus.$_createMessage);
  static RemoteStatus? _defaultInstance;

  @$pb.TagNumber(1)
  $core.bool get enabled => $_getBF(0);
  @$pb.TagNumber(1)
  set enabled($core.bool value) => $_setBool(0, value);
  @$pb.TagNumber(1)
  $core.bool hasEnabled() => $_has(0);
  @$pb.TagNumber(1)
  void clearEnabled() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get listen => $_getSZ(1);
  @$pb.TagNumber(2)
  set listen($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasListen() => $_has(1);
  @$pb.TagNumber(2)
  void clearListen() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.List<$core.int> get certificateFingerprint => $_getN(2);
  @$pb.TagNumber(3)
  set certificateFingerprint($core.List<$core.int> value) =>
      $_setBytes(2, value);
  @$pb.TagNumber(3)
  $core.bool hasCertificateFingerprint() => $_has(2);
  @$pb.TagNumber(3)
  void clearCertificateFingerprint() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.List<$core.int> get certificate => $_getN(3);
  @$pb.TagNumber(4)
  set certificate($core.List<$core.int> value) => $_setBytes(3, value);
  @$pb.TagNumber(4)
  $core.bool hasCertificate() => $_has(3);
  @$pb.TagNumber(4)
  void clearCertificate() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.int get pairedDevices => $_getIZ(4);
  @$pb.TagNumber(5)
  set pairedDevices($core.int value) => $_setUnsignedInt32(4, value);
  @$pb.TagNumber(5)
  $core.bool hasPairedDevices() => $_has(4);
  @$pb.TagNumber(5)
  void clearPairedDevices() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.String get error => $_getSZ(5);
  @$pb.TagNumber(6)
  set error($core.String value) => $_setString(5, value);
  @$pb.TagNumber(6)
  $core.bool hasError() => $_has(5);
  @$pb.TagNumber(6)
  void clearError() => $_clearField(6);
}

class Empty extends $pb.GeneratedMessage {
  factory Empty() => Empty._();

  Empty._();

  factory Empty.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Empty()..mergeFromBuffer(data, registry);
  factory Empty.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      Empty()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'Empty',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: Empty.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Empty clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Empty copyWith(void Function(Empty) updates) =>
      super.copyWith((message) => updates(message as Empty)) as Empty;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use Empty() / Empty.new instead')
  static Empty create() => Empty._();
  static $pb.GeneratedMessage $_createMessage() => Empty._();
  @$core.override
  Empty createEmptyInstance() => Empty._();
  @$core.pragma('dart2js:noInline')
  static Empty getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<Empty>(Empty.$_createMessage);
  static Empty? _defaultInstance;
}

class ApiDocumentId extends $pb.GeneratedMessage {
  factory ApiDocumentId({
    $core.String? id,
  }) {
    final result = ApiDocumentId._();
    if (id != null) result.id = id;
    return result;
  }

  ApiDocumentId._();

  factory ApiDocumentId.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiDocumentId()..mergeFromBuffer(data, registry);
  factory ApiDocumentId.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiDocumentId()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiDocumentId',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiDocumentId.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'id')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiDocumentId clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiDocumentId copyWith(void Function(ApiDocumentId) updates) =>
      super.copyWith((message) => updates(message as ApiDocumentId))
          as ApiDocumentId;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ApiDocumentId() / ApiDocumentId.new instead')
  static ApiDocumentId create() => ApiDocumentId._();
  static $pb.GeneratedMessage $_createMessage() => ApiDocumentId._();
  @$core.override
  ApiDocumentId createEmptyInstance() => ApiDocumentId._();
  @$core.pragma('dart2js:noInline')
  static ApiDocumentId getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ApiDocumentId>(
          ApiDocumentId.$_createMessage);
  static ApiDocumentId? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get id => $_getSZ(0);
  @$pb.TagNumber(1)
  set id($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasId() => $_has(0);
  @$pb.TagNumber(1)
  void clearId() => $_clearField(1);
}

/// One saved collection. `document` is JSON owned by the desktop client; the
/// daemon treats it as opaque (validates that it parses) and assigns/retains
/// `id` and `updated_at_unix_ms`.
class ApiCollectionDocument extends $pb.GeneratedMessage {
  factory ApiCollectionDocument({
    $core.String? id,
    $core.String? name,
    $core.String? document,
    $fixnum.Int64? updatedAtUnixMs,
  }) {
    final result = ApiCollectionDocument._();
    if (id != null) result.id = id;
    if (name != null) result.name = name;
    if (document != null) result.document = document;
    if (updatedAtUnixMs != null) result.updatedAtUnixMs = updatedAtUnixMs;
    return result;
  }

  ApiCollectionDocument._();

  factory ApiCollectionDocument.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiCollectionDocument()..mergeFromBuffer(data, registry);
  factory ApiCollectionDocument.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiCollectionDocument()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiCollectionDocument',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiCollectionDocument.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'id')
    ..aOS(2, _omitFieldNames ? '' : 'name')
    ..aOS(3, _omitFieldNames ? '' : 'document')
    ..aInt64(4, _omitFieldNames ? '' : 'updatedAtUnixMs')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiCollectionDocument clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiCollectionDocument copyWith(
          void Function(ApiCollectionDocument) updates) =>
      super.copyWith((message) => updates(message as ApiCollectionDocument))
          as ApiCollectionDocument;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use ApiCollectionDocument() / ApiCollectionDocument.new instead')
  static ApiCollectionDocument create() => ApiCollectionDocument._();
  static $pb.GeneratedMessage $_createMessage() => ApiCollectionDocument._();
  @$core.override
  ApiCollectionDocument createEmptyInstance() => ApiCollectionDocument._();
  @$core.pragma('dart2js:noInline')
  static ApiCollectionDocument getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ApiCollectionDocument>(
          ApiCollectionDocument.$_createMessage);
  static ApiCollectionDocument? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get id => $_getSZ(0);
  @$pb.TagNumber(1)
  set id($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasId() => $_has(0);
  @$pb.TagNumber(1)
  void clearId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get name => $_getSZ(1);
  @$pb.TagNumber(2)
  set name($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasName() => $_has(1);
  @$pb.TagNumber(2)
  void clearName() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get document => $_getSZ(2);
  @$pb.TagNumber(3)
  set document($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasDocument() => $_has(2);
  @$pb.TagNumber(3)
  void clearDocument() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get updatedAtUnixMs => $_getI64(3);
  @$pb.TagNumber(4)
  set updatedAtUnixMs($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasUpdatedAtUnixMs() => $_has(3);
  @$pb.TagNumber(4)
  void clearUpdatedAtUnixMs() => $_clearField(4);
}

class ApiCollectionList extends $pb.GeneratedMessage {
  factory ApiCollectionList({
    $core.Iterable<ApiCollectionDocument>? collections,
  }) {
    final result = ApiCollectionList._();
    if (collections != null) result.collections.addAll(collections);
    return result;
  }

  ApiCollectionList._();

  factory ApiCollectionList.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiCollectionList()..mergeFromBuffer(data, registry);
  factory ApiCollectionList.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiCollectionList()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiCollectionList',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiCollectionList.$_createMessage)
    ..pPM<ApiCollectionDocument>(1, _omitFieldNames ? '' : 'collections',
        subBuilder: ApiCollectionDocument.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiCollectionList clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiCollectionList copyWith(void Function(ApiCollectionList) updates) =>
      super.copyWith((message) => updates(message as ApiCollectionList))
          as ApiCollectionList;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ApiCollectionList() / ApiCollectionList.new instead')
  static ApiCollectionList create() => ApiCollectionList._();
  static $pb.GeneratedMessage $_createMessage() => ApiCollectionList._();
  @$core.override
  ApiCollectionList createEmptyInstance() => ApiCollectionList._();
  @$core.pragma('dart2js:noInline')
  static ApiCollectionList getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ApiCollectionList>(
          ApiCollectionList.$_createMessage);
  static ApiCollectionList? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<ApiCollectionDocument> get collections => $_getList(0);
}

/// `document` is a JSON RequestSpec (method, url, headers, body, settings).
class ApiSendRequest extends $pb.GeneratedMessage {
  factory ApiSendRequest({
    $core.String? document,
  }) {
    final result = ApiSendRequest._();
    if (document != null) result.document = document;
    return result;
  }

  ApiSendRequest._();

  factory ApiSendRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiSendRequest()..mergeFromBuffer(data, registry);
  factory ApiSendRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiSendRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiSendRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiSendRequest.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'document')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiSendRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiSendRequest copyWith(void Function(ApiSendRequest) updates) =>
      super.copyWith((message) => updates(message as ApiSendRequest))
          as ApiSendRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ApiSendRequest() / ApiSendRequest.new instead')
  static ApiSendRequest create() => ApiSendRequest._();
  static $pb.GeneratedMessage $_createMessage() => ApiSendRequest._();
  @$core.override
  ApiSendRequest createEmptyInstance() => ApiSendRequest._();
  @$core.pragma('dart2js:noInline')
  static ApiSendRequest getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ApiSendRequest>(
          ApiSendRequest.$_createMessage);
  static ApiSendRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get document => $_getSZ(0);
  @$pb.TagNumber(1)
  set document($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasDocument() => $_has(0);
  @$pb.TagNumber(1)
  void clearDocument() => $_clearField(1);
}

class ApiSendResponse extends $pb.GeneratedMessage {
  factory ApiSendResponse({
    $core.int? status,
    $core.Iterable<Header>? headers,
    $core.List<$core.int>? body,
    $core.Iterable<Header>? trailers,
    $fixnum.Int64? durationMs,
    $core.String? finalUrl,
    $core.int? redirectCount,
    $core.String? protocol,
    $core.String? error,
    $core.Iterable<Header>? redirectSetCookies,
  }) {
    final result = ApiSendResponse._();
    if (status != null) result.status = status;
    if (headers != null) result.headers.addAll(headers);
    if (body != null) result.body = body;
    if (trailers != null) result.trailers.addAll(trailers);
    if (durationMs != null) result.durationMs = durationMs;
    if (finalUrl != null) result.finalUrl = finalUrl;
    if (redirectCount != null) result.redirectCount = redirectCount;
    if (protocol != null) result.protocol = protocol;
    if (error != null) result.error = error;
    if (redirectSetCookies != null)
      result.redirectSetCookies.addAll(redirectSetCookies);
    return result;
  }

  ApiSendResponse._();

  factory ApiSendResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiSendResponse()..mergeFromBuffer(data, registry);
  factory ApiSendResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiSendResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiSendResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiSendResponse.$_createMessage)
    ..aI(1, _omitFieldNames ? '' : 'status', fieldType: $pb.PbFieldType.OU3)
    ..pPM<Header>(2, _omitFieldNames ? '' : 'headers',
        subBuilder: Header.$_createMessage)
    ..a<$core.List<$core.int>>(
        3, _omitFieldNames ? '' : 'body', $pb.PbFieldType.OY)
    ..pPM<Header>(4, _omitFieldNames ? '' : 'trailers',
        subBuilder: Header.$_createMessage)
    ..aInt64(5, _omitFieldNames ? '' : 'durationMs')
    ..aOS(6, _omitFieldNames ? '' : 'finalUrl')
    ..aI(7, _omitFieldNames ? '' : 'redirectCount',
        fieldType: $pb.PbFieldType.OU3)
    ..aOS(8, _omitFieldNames ? '' : 'protocol')
    ..aOS(9, _omitFieldNames ? '' : 'error')
    ..pPM<Header>(10, _omitFieldNames ? '' : 'redirectSetCookies',
        subBuilder: Header.$_createMessage)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiSendResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiSendResponse copyWith(void Function(ApiSendResponse) updates) =>
      super.copyWith((message) => updates(message as ApiSendResponse))
          as ApiSendResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ApiSendResponse() / ApiSendResponse.new instead')
  static ApiSendResponse create() => ApiSendResponse._();
  static $pb.GeneratedMessage $_createMessage() => ApiSendResponse._();
  @$core.override
  ApiSendResponse createEmptyInstance() => ApiSendResponse._();
  @$core.pragma('dart2js:noInline')
  static ApiSendResponse getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ApiSendResponse>(
          ApiSendResponse.$_createMessage);
  static ApiSendResponse? _defaultInstance;

  @$pb.TagNumber(1)
  $core.int get status => $_getIZ(0);
  @$pb.TagNumber(1)
  set status($core.int value) => $_setUnsignedInt32(0, value);
  @$pb.TagNumber(1)
  $core.bool hasStatus() => $_has(0);
  @$pb.TagNumber(1)
  void clearStatus() => $_clearField(1);

  @$pb.TagNumber(2)
  $pb.PbList<Header> get headers => $_getList(1);

  @$pb.TagNumber(3)
  $core.List<$core.int> get body => $_getN(2);
  @$pb.TagNumber(3)
  set body($core.List<$core.int> value) => $_setBytes(2, value);
  @$pb.TagNumber(3)
  $core.bool hasBody() => $_has(2);
  @$pb.TagNumber(3)
  void clearBody() => $_clearField(3);

  @$pb.TagNumber(4)
  $pb.PbList<Header> get trailers => $_getList(3);

  @$pb.TagNumber(5)
  $fixnum.Int64 get durationMs => $_getI64(4);
  @$pb.TagNumber(5)
  set durationMs($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasDurationMs() => $_has(4);
  @$pb.TagNumber(5)
  void clearDurationMs() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.String get finalUrl => $_getSZ(5);
  @$pb.TagNumber(6)
  set finalUrl($core.String value) => $_setString(5, value);
  @$pb.TagNumber(6)
  $core.bool hasFinalUrl() => $_has(5);
  @$pb.TagNumber(6)
  void clearFinalUrl() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.int get redirectCount => $_getIZ(6);
  @$pb.TagNumber(7)
  set redirectCount($core.int value) => $_setUnsignedInt32(6, value);
  @$pb.TagNumber(7)
  $core.bool hasRedirectCount() => $_has(6);
  @$pb.TagNumber(7)
  void clearRedirectCount() => $_clearField(7);

  @$pb.TagNumber(8)
  $core.String get protocol => $_getSZ(7);
  @$pb.TagNumber(8)
  set protocol($core.String value) => $_setString(7, value);
  @$pb.TagNumber(8)
  $core.bool hasProtocol() => $_has(7);
  @$pb.TagNumber(8)
  void clearProtocol() => $_clearField(8);

  /// Empty on success; transport/validation errors are returned with OK status
  /// so the client can show them inline (RPC errors remain for bad requests).
  @$pb.TagNumber(9)
  $core.String get error => $_getSZ(8);
  @$pb.TagNumber(9)
  set error($core.String value) => $_setString(8, value);
  @$pb.TagNumber(9)
  $core.bool hasError() => $_has(8);
  @$pb.TagNumber(9)
  void clearError() => $_clearField(9);

  /// Raw Set-Cookie headers from intermediate redirect responses, in hop
  /// order. The final response's headers stay in `headers`. Additive.
  @$pb.TagNumber(10)
  $pb.PbList<Header> get redirectSetCookies => $_getList(9);
}

/// One event in a server-streamed API response. `kind` is one of `headers`,
/// `data`, `trailers`, `complete` or `error`. Only the fields relevant to the
/// event kind are populated; `complete` always carries the final status,
/// duration and URL so a client can finalize history even after `error`.
class ApiStreamEvent extends $pb.GeneratedMessage {
  factory ApiStreamEvent({
    $core.String? kind,
    $core.int? status,
    $core.Iterable<Header>? headers,
    $core.List<$core.int>? data,
    $core.Iterable<Header>? trailers,
    $fixnum.Int64? durationMs,
    $core.String? finalUrl,
    $core.int? redirectCount,
    $core.String? protocol,
    $core.String? error,
  }) {
    final result = ApiStreamEvent._();
    if (kind != null) result.kind = kind;
    if (status != null) result.status = status;
    if (headers != null) result.headers.addAll(headers);
    if (data != null) result.data = data;
    if (trailers != null) result.trailers.addAll(trailers);
    if (durationMs != null) result.durationMs = durationMs;
    if (finalUrl != null) result.finalUrl = finalUrl;
    if (redirectCount != null) result.redirectCount = redirectCount;
    if (protocol != null) result.protocol = protocol;
    if (error != null) result.error = error;
    return result;
  }

  ApiStreamEvent._();

  factory ApiStreamEvent.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiStreamEvent()..mergeFromBuffer(data, registry);
  factory ApiStreamEvent.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiStreamEvent()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiStreamEvent',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiStreamEvent.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'kind')
    ..aI(2, _omitFieldNames ? '' : 'status', fieldType: $pb.PbFieldType.OU3)
    ..pPM<Header>(3, _omitFieldNames ? '' : 'headers',
        subBuilder: Header.$_createMessage)
    ..a<$core.List<$core.int>>(
        4, _omitFieldNames ? '' : 'data', $pb.PbFieldType.OY)
    ..pPM<Header>(5, _omitFieldNames ? '' : 'trailers',
        subBuilder: Header.$_createMessage)
    ..aInt64(6, _omitFieldNames ? '' : 'durationMs')
    ..aOS(7, _omitFieldNames ? '' : 'finalUrl')
    ..aI(8, _omitFieldNames ? '' : 'redirectCount',
        fieldType: $pb.PbFieldType.OU3)
    ..aOS(9, _omitFieldNames ? '' : 'protocol')
    ..aOS(10, _omitFieldNames ? '' : 'error')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiStreamEvent clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiStreamEvent copyWith(void Function(ApiStreamEvent) updates) =>
      super.copyWith((message) => updates(message as ApiStreamEvent))
          as ApiStreamEvent;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ApiStreamEvent() / ApiStreamEvent.new instead')
  static ApiStreamEvent create() => ApiStreamEvent._();
  static $pb.GeneratedMessage $_createMessage() => ApiStreamEvent._();
  @$core.override
  ApiStreamEvent createEmptyInstance() => ApiStreamEvent._();
  @$core.pragma('dart2js:noInline')
  static ApiStreamEvent getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ApiStreamEvent>(
          ApiStreamEvent.$_createMessage);
  static ApiStreamEvent? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get kind => $_getSZ(0);
  @$pb.TagNumber(1)
  set kind($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasKind() => $_has(0);
  @$pb.TagNumber(1)
  void clearKind() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.int get status => $_getIZ(1);
  @$pb.TagNumber(2)
  set status($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasStatus() => $_has(1);
  @$pb.TagNumber(2)
  void clearStatus() => $_clearField(2);

  @$pb.TagNumber(3)
  $pb.PbList<Header> get headers => $_getList(2);

  @$pb.TagNumber(4)
  $core.List<$core.int> get data => $_getN(3);
  @$pb.TagNumber(4)
  set data($core.List<$core.int> value) => $_setBytes(3, value);
  @$pb.TagNumber(4)
  $core.bool hasData() => $_has(3);
  @$pb.TagNumber(4)
  void clearData() => $_clearField(4);

  @$pb.TagNumber(5)
  $pb.PbList<Header> get trailers => $_getList(4);

  @$pb.TagNumber(6)
  $fixnum.Int64 get durationMs => $_getI64(5);
  @$pb.TagNumber(6)
  set durationMs($fixnum.Int64 value) => $_setInt64(5, value);
  @$pb.TagNumber(6)
  $core.bool hasDurationMs() => $_has(5);
  @$pb.TagNumber(6)
  void clearDurationMs() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.String get finalUrl => $_getSZ(6);
  @$pb.TagNumber(7)
  set finalUrl($core.String value) => $_setString(6, value);
  @$pb.TagNumber(7)
  $core.bool hasFinalUrl() => $_has(6);
  @$pb.TagNumber(7)
  void clearFinalUrl() => $_clearField(7);

  @$pb.TagNumber(8)
  $core.int get redirectCount => $_getIZ(7);
  @$pb.TagNumber(8)
  set redirectCount($core.int value) => $_setUnsignedInt32(7, value);
  @$pb.TagNumber(8)
  $core.bool hasRedirectCount() => $_has(7);
  @$pb.TagNumber(8)
  void clearRedirectCount() => $_clearField(8);

  @$pb.TagNumber(9)
  $core.String get protocol => $_getSZ(8);
  @$pb.TagNumber(9)
  set protocol($core.String value) => $_setString(8, value);
  @$pb.TagNumber(9)
  $core.bool hasProtocol() => $_has(8);
  @$pb.TagNumber(9)
  void clearProtocol() => $_clearField(9);

  @$pb.TagNumber(10)
  $core.String get error => $_getSZ(9);
  @$pb.TagNumber(10)
  set error($core.String value) => $_setString(9, value);
  @$pb.TagNumber(10)
  $core.bool hasError() => $_has(9);
  @$pb.TagNumber(10)
  void clearError() => $_clearField(10);
}

/// One client message of a bidirectional API request. The stream must start
/// with `open` (carrying the JSON RequestSpec in `document`), may then carry any
/// number of `data` messages (raw request-body bytes), and ends with `close`.
/// The daemon ends the request stream when the message stream ends, even
/// without an explicit `close`.
class ApiStreamClientMessage extends $pb.GeneratedMessage {
  factory ApiStreamClientMessage({
    $core.String? kind,
    $core.String? document,
    $core.List<$core.int>? data,
  }) {
    final result = ApiStreamClientMessage._();
    if (kind != null) result.kind = kind;
    if (document != null) result.document = document;
    if (data != null) result.data = data;
    return result;
  }

  ApiStreamClientMessage._();

  factory ApiStreamClientMessage.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiStreamClientMessage()..mergeFromBuffer(data, registry);
  factory ApiStreamClientMessage.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiStreamClientMessage()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiStreamClientMessage',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiStreamClientMessage.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'kind')
    ..aOS(2, _omitFieldNames ? '' : 'document')
    ..a<$core.List<$core.int>>(
        3, _omitFieldNames ? '' : 'data', $pb.PbFieldType.OY)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiStreamClientMessage clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiStreamClientMessage copyWith(
          void Function(ApiStreamClientMessage) updates) =>
      super.copyWith((message) => updates(message as ApiStreamClientMessage))
          as ApiStreamClientMessage;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated(
      'Use ApiStreamClientMessage() / ApiStreamClientMessage.new instead')
  static ApiStreamClientMessage create() => ApiStreamClientMessage._();
  static $pb.GeneratedMessage $_createMessage() => ApiStreamClientMessage._();
  @$core.override
  ApiStreamClientMessage createEmptyInstance() => ApiStreamClientMessage._();
  @$core.pragma('dart2js:noInline')
  static ApiStreamClientMessage getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ApiStreamClientMessage>(
          ApiStreamClientMessage.$_createMessage);
  static ApiStreamClientMessage? _defaultInstance;

  /// `open`, `data` or `close`.
  @$pb.TagNumber(1)
  $core.String get kind => $_getSZ(0);
  @$pb.TagNumber(1)
  set kind($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasKind() => $_has(0);
  @$pb.TagNumber(1)
  void clearKind() => $_clearField(1);

  /// JSON RequestSpec; only read for `open`.
  @$pb.TagNumber(2)
  $core.String get document => $_getSZ(1);
  @$pb.TagNumber(2)
  set document($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasDocument() => $_has(1);
  @$pb.TagNumber(2)
  void clearDocument() => $_clearField(2);

  /// Request-body bytes; only read for `data`.
  @$pb.TagNumber(3)
  $core.List<$core.int> get data => $_getN(2);
  @$pb.TagNumber(3)
  set data($core.List<$core.int> value) => $_setBytes(2, value);
  @$pb.TagNumber(3)
  $core.bool hasData() => $_has(2);
  @$pb.TagNumber(3)
  void clearData() => $_clearField(3);
}

class ApiHistoryRequest extends $pb.GeneratedMessage {
  factory ApiHistoryRequest({
    $core.int? offset,
    $core.int? limit,
  }) {
    final result = ApiHistoryRequest._();
    if (offset != null) result.offset = offset;
    if (limit != null) result.limit = limit;
    return result;
  }

  ApiHistoryRequest._();

  factory ApiHistoryRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiHistoryRequest()..mergeFromBuffer(data, registry);
  factory ApiHistoryRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiHistoryRequest()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiHistoryRequest',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiHistoryRequest.$_createMessage)
    ..aI(1, _omitFieldNames ? '' : 'offset', fieldType: $pb.PbFieldType.OU3)
    ..aI(2, _omitFieldNames ? '' : 'limit', fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiHistoryRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiHistoryRequest copyWith(void Function(ApiHistoryRequest) updates) =>
      super.copyWith((message) => updates(message as ApiHistoryRequest))
          as ApiHistoryRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ApiHistoryRequest() / ApiHistoryRequest.new instead')
  static ApiHistoryRequest create() => ApiHistoryRequest._();
  static $pb.GeneratedMessage $_createMessage() => ApiHistoryRequest._();
  @$core.override
  ApiHistoryRequest createEmptyInstance() => ApiHistoryRequest._();
  @$core.pragma('dart2js:noInline')
  static ApiHistoryRequest getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ApiHistoryRequest>(
          ApiHistoryRequest.$_createMessage);
  static ApiHistoryRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.int get offset => $_getIZ(0);
  @$pb.TagNumber(1)
  set offset($core.int value) => $_setUnsignedInt32(0, value);
  @$pb.TagNumber(1)
  $core.bool hasOffset() => $_has(0);
  @$pb.TagNumber(1)
  void clearOffset() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.int get limit => $_getIZ(1);
  @$pb.TagNumber(2)
  set limit($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasLimit() => $_has(1);
  @$pb.TagNumber(2)
  void clearLimit() => $_clearField(2);
}

class ApiHistoryEntry extends $pb.GeneratedMessage {
  factory ApiHistoryEntry({
    $core.String? id,
    $core.String? method,
    $core.String? url,
    $core.int? status,
    $fixnum.Int64? durationMs,
    $fixnum.Int64? startedAtUnixMs,
    $core.String? requestDocument,
  }) {
    final result = ApiHistoryEntry._();
    if (id != null) result.id = id;
    if (method != null) result.method = method;
    if (url != null) result.url = url;
    if (status != null) result.status = status;
    if (durationMs != null) result.durationMs = durationMs;
    if (startedAtUnixMs != null) result.startedAtUnixMs = startedAtUnixMs;
    if (requestDocument != null) result.requestDocument = requestDocument;
    return result;
  }

  ApiHistoryEntry._();

  factory ApiHistoryEntry.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiHistoryEntry()..mergeFromBuffer(data, registry);
  factory ApiHistoryEntry.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiHistoryEntry()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiHistoryEntry',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiHistoryEntry.$_createMessage)
    ..aOS(1, _omitFieldNames ? '' : 'id')
    ..aOS(2, _omitFieldNames ? '' : 'method')
    ..aOS(3, _omitFieldNames ? '' : 'url')
    ..aI(4, _omitFieldNames ? '' : 'status', fieldType: $pb.PbFieldType.OU3)
    ..aInt64(5, _omitFieldNames ? '' : 'durationMs')
    ..aInt64(6, _omitFieldNames ? '' : 'startedAtUnixMs')
    ..aOS(7, _omitFieldNames ? '' : 'requestDocument')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiHistoryEntry clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiHistoryEntry copyWith(void Function(ApiHistoryEntry) updates) =>
      super.copyWith((message) => updates(message as ApiHistoryEntry))
          as ApiHistoryEntry;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ApiHistoryEntry() / ApiHistoryEntry.new instead')
  static ApiHistoryEntry create() => ApiHistoryEntry._();
  static $pb.GeneratedMessage $_createMessage() => ApiHistoryEntry._();
  @$core.override
  ApiHistoryEntry createEmptyInstance() => ApiHistoryEntry._();
  @$core.pragma('dart2js:noInline')
  static ApiHistoryEntry getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ApiHistoryEntry>(
          ApiHistoryEntry.$_createMessage);
  static ApiHistoryEntry? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get id => $_getSZ(0);
  @$pb.TagNumber(1)
  set id($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasId() => $_has(0);
  @$pb.TagNumber(1)
  void clearId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get method => $_getSZ(1);
  @$pb.TagNumber(2)
  set method($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasMethod() => $_has(1);
  @$pb.TagNumber(2)
  void clearMethod() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get url => $_getSZ(2);
  @$pb.TagNumber(3)
  set url($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasUrl() => $_has(2);
  @$pb.TagNumber(3)
  void clearUrl() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.int get status => $_getIZ(3);
  @$pb.TagNumber(4)
  set status($core.int value) => $_setUnsignedInt32(3, value);
  @$pb.TagNumber(4)
  $core.bool hasStatus() => $_has(3);
  @$pb.TagNumber(4)
  void clearStatus() => $_clearField(4);

  @$pb.TagNumber(5)
  $fixnum.Int64 get durationMs => $_getI64(4);
  @$pb.TagNumber(5)
  set durationMs($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasDurationMs() => $_has(4);
  @$pb.TagNumber(5)
  void clearDurationMs() => $_clearField(5);

  @$pb.TagNumber(6)
  $fixnum.Int64 get startedAtUnixMs => $_getI64(5);
  @$pb.TagNumber(6)
  set startedAtUnixMs($fixnum.Int64 value) => $_setInt64(5, value);
  @$pb.TagNumber(6)
  $core.bool hasStartedAtUnixMs() => $_has(5);
  @$pb.TagNumber(6)
  void clearStartedAtUnixMs() => $_clearField(6);

  /// JSON RequestSpec, allowing a history row to be reopened in the builder.
  @$pb.TagNumber(7)
  $core.String get requestDocument => $_getSZ(6);
  @$pb.TagNumber(7)
  set requestDocument($core.String value) => $_setString(6, value);
  @$pb.TagNumber(7)
  $core.bool hasRequestDocument() => $_has(6);
  @$pb.TagNumber(7)
  void clearRequestDocument() => $_clearField(7);
}

class ApiHistoryResponse extends $pb.GeneratedMessage {
  factory ApiHistoryResponse({
    $core.Iterable<ApiHistoryEntry>? entries,
    $core.int? total,
  }) {
    final result = ApiHistoryResponse._();
    if (entries != null) result.entries.addAll(entries);
    if (total != null) result.total = total;
    return result;
  }

  ApiHistoryResponse._();

  factory ApiHistoryResponse.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiHistoryResponse()..mergeFromBuffer(data, registry);
  factory ApiHistoryResponse.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      ApiHistoryResponse()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ApiHistoryResponse',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: ApiHistoryResponse.$_createMessage)
    ..pPM<ApiHistoryEntry>(1, _omitFieldNames ? '' : 'entries',
        subBuilder: ApiHistoryEntry.$_createMessage)
    ..aI(2, _omitFieldNames ? '' : 'total', fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiHistoryResponse clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ApiHistoryResponse copyWith(void Function(ApiHistoryResponse) updates) =>
      super.copyWith((message) => updates(message as ApiHistoryResponse))
          as ApiHistoryResponse;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use ApiHistoryResponse() / ApiHistoryResponse.new instead')
  static ApiHistoryResponse create() => ApiHistoryResponse._();
  static $pb.GeneratedMessage $_createMessage() => ApiHistoryResponse._();
  @$core.override
  ApiHistoryResponse createEmptyInstance() => ApiHistoryResponse._();
  @$core.pragma('dart2js:noInline')
  static ApiHistoryResponse getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ApiHistoryResponse>(
          ApiHistoryResponse.$_createMessage);
  static ApiHistoryResponse? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<ApiHistoryEntry> get entries => $_getList(0);

  @$pb.TagNumber(2)
  $core.int get total => $_getIZ(1);
  @$pb.TagNumber(2)
  set total($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasTotal() => $_has(1);
  @$pb.TagNumber(2)
  void clearTotal() => $_clearField(2);
}

class TunnelData extends $pb.GeneratedMessage {
  factory TunnelData({
    $core.List<$core.int>? data,
  }) {
    final result = TunnelData._();
    if (data != null) result.data = data;
    return result;
  }

  TunnelData._();

  factory TunnelData.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      TunnelData()..mergeFromBuffer(data, registry);
  factory TunnelData.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      TunnelData()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'TunnelData',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: TunnelData.$_createMessage)
    ..a<$core.List<$core.int>>(
        1, _omitFieldNames ? '' : 'data', $pb.PbFieldType.OY)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  TunnelData clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  TunnelData copyWith(void Function(TunnelData) updates) =>
      super.copyWith((message) => updates(message as TunnelData)) as TunnelData;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use TunnelData() / TunnelData.new instead')
  static TunnelData create() => TunnelData._();
  static $pb.GeneratedMessage $_createMessage() => TunnelData._();
  @$core.override
  TunnelData createEmptyInstance() => TunnelData._();
  @$core.pragma('dart2js:noInline')
  static TunnelData getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<TunnelData>(TunnelData.$_createMessage);
  static TunnelData? _defaultInstance;

  @$pb.TagNumber(1)
  $core.List<$core.int> get data => $_getN(0);
  @$pb.TagNumber(1)
  set data($core.List<$core.int> value) => $_setBytes(0, value);
  @$pb.TagNumber(1)
  $core.bool hasData() => $_has(0);
  @$pb.TagNumber(1)
  void clearData() => $_clearField(1);
}

class CaCertificate extends $pb.GeneratedMessage {
  factory CaCertificate({
    $core.List<$core.int>? pem,
    $core.String? path,
  }) {
    final result = CaCertificate._();
    if (pem != null) result.pem = pem;
    if (path != null) result.path = path;
    return result;
  }

  CaCertificate._();

  factory CaCertificate.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      CaCertificate()..mergeFromBuffer(data, registry);
  factory CaCertificate.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      CaCertificate()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'CaCertificate',
      package: const $pb.PackageName(_omitMessageNames ? '' : 'htk.v1'),
      createEmptyInstance: CaCertificate.$_createMessage)
    ..a<$core.List<$core.int>>(
        1, _omitFieldNames ? '' : 'pem', $pb.PbFieldType.OY)
    ..aOS(2, _omitFieldNames ? '' : 'path')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaCertificate clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaCertificate copyWith(void Function(CaCertificate) updates) =>
      super.copyWith((message) => updates(message as CaCertificate))
          as CaCertificate;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  @$core.Deprecated('Use CaCertificate() / CaCertificate.new instead')
  static CaCertificate create() => CaCertificate._();
  static $pb.GeneratedMessage $_createMessage() => CaCertificate._();
  @$core.override
  CaCertificate createEmptyInstance() => CaCertificate._();
  @$core.pragma('dart2js:noInline')
  static CaCertificate getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<CaCertificate>(
          CaCertificate.$_createMessage);
  static CaCertificate? _defaultInstance;

  @$pb.TagNumber(1)
  $core.List<$core.int> get pem => $_getN(0);
  @$pb.TagNumber(1)
  set pem($core.List<$core.int> value) => $_setBytes(0, value);
  @$pb.TagNumber(1)
  $core.bool hasPem() => $_has(0);
  @$pb.TagNumber(1)
  void clearPem() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get path => $_getSZ(1);
  @$pb.TagNumber(2)
  set path($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasPath() => $_has(1);
  @$pb.TagNumber(2)
  void clearPath() => $_clearField(2);
}

const $core.bool _omitFieldNames =
    $core.bool.fromEnvironment('protobuf.omit_field_names');
const $core.bool _omitMessageNames =
    $core.bool.fromEnvironment('protobuf.omit_message_names');
