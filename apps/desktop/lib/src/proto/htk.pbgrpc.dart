// This is a generated file - do not edit.
//
// Generated from htk.proto.

// @dart = 3.3

// ignore_for_file: annotate_overrides, camel_case_types, comment_references
// ignore_for_file: constant_identifier_names
// ignore_for_file: curly_braces_in_flow_control_structures
// ignore_for_file: deprecated_member_use_from_same_package, library_prefixes
// ignore_for_file: non_constant_identifier_names, prefer_relative_imports

import 'dart:async' as $async;
import 'dart:core' as $core;

import 'package:grpc/service_api.dart' as $grpc;
import 'package:protobuf/protobuf.dart' as $pb;

import 'htk.pb.dart' as $0;

export 'htk.pb.dart';

@$pb.GrpcServiceName('htk.v1.CaptureService')
class CaptureServiceClient extends $grpc.Client {
  /// The hostname for this service.
  static const $core.String defaultHost = '';

  /// OAuth scopes needed for the client.
  static const $core.List<$core.String> oauthScopes = [
    '',
  ];

  CaptureServiceClient(super.channel, {super.options, super.interceptors});

  $grpc.ResponseFuture<$0.DaemonStatus> getStatus(
    $0.Empty request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$getStatus, request, options: options);
  }

  $grpc.ResponseFuture<$0.Session> startSession(
    $0.StartSessionRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$startSession, request, options: options);
  }

  $grpc.ResponseFuture<$0.Session> stopSession(
    $0.StopSessionRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$stopSession, request, options: options);
  }

  /// Pause keeps the session open (state PAUSED); resume continues it.
  $grpc.ResponseFuture<$0.Session> pauseSession(
    $0.SessionControlRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$pauseSession, request, options: options);
  }

  $grpc.ResponseFuture<$0.Session> resumeSession(
    $0.SessionControlRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$resumeSession, request, options: options);
  }

  $grpc.ResponseFuture<$0.ListSessionsResponse> listSessions(
    $0.ListSessionsRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$listSessions, request, options: options);
  }

  $grpc.ResponseFuture<$0.SessionExchangesResponse> getSessionExchanges(
    $0.SessionExchangesRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$getSessionExchanges, request, options: options);
  }

  /// Full-text search over captured exchanges (method, URL, host, status and
  /// headers), newest first.
  $grpc.ResponseFuture<$0.SearchExchangesResponse> searchExchanges(
    $0.SearchExchangesRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$searchExchanges, request, options: options);
  }

  /// Interception rules (JSON document) shared by the desktop app and CLI.
  $grpc.ResponseFuture<$0.RulesDocument> getRules(
    $0.GetRulesRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$getRules, request, options: options);
  }

  $grpc.ResponseFuture<$0.RulesDocument> setRules(
    $0.SetRulesRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$setRules, request, options: options);
  }

  /// Daemon settings (JSON document) persisted at ~/.htk/config.json. Changes
  /// take effect on the next daemon restart.
  $grpc.ResponseFuture<$0.SettingsDocument> getSettings(
    $0.GetSettingsRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$getSettings, request, options: options);
  }

  $grpc.ResponseFuture<$0.SettingsDocument> setSettings(
    $0.SetSettingsRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$setSettings, request, options: options);
  }

  /// Request breakpoints: list paused requests and resolve them.
  $grpc.ResponseFuture<$0.ListPausedResponse> listPaused(
    $0.ListPausedRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$listPaused, request, options: options);
  }

  $grpc.ResponseFuture<$0.Empty> resolvePaused(
    $0.ResolvePausedRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$resolvePaused, request, options: options);
  }

  $grpc.ResponseFuture<$0.WebSocketFramesResponse> getWebSocketFrames(
    $0.WebSocketFramesRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$getWebSocketFrames, request, options: options);
  }

  /// Inject one WebSocket frame into a *live* tunnelled socket, identified by
  /// the captured handshake exchange id. Fails with FAILED_PRECONDITION when the
  /// tunnel is unknown or already closed. Additive.
  $grpc.ResponseFuture<$0.SendWebSocketFrameResponse> sendWebSocketFrame(
    $0.SendWebSocketFrameRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$sendWebSocketFrame, request, options: options);
  }

  /// Inject exactly one WebSocket message, optionally fragmented, into a *live*
  /// tunnelled socket. All frames are written as one atomic unit (a relayed
  /// frame can never land between fragments) and captured through the normal
  /// reassembly/search pipeline with `injected` set. Additive.
  $grpc.ResponseFuture<$0.SendWebSocketFramesResponse> sendWebSocketFrames(
    $0.SendWebSocketFramesRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$sendWebSocketFrames, request, options: options);
  }

  /// Stored Server-Sent Events for one exchange, oldest first. Additive.
  $grpc.ResponseFuture<$0.GetSseEventsResponse> getSseEvents(
    $0.GetSseEventsRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$getSseEvents, request, options: options);
  }

  $grpc.ResponseStream<$0.CaptureEvent> streamEvents(
    $0.StreamEventsRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createStreamingCall(
        _$streamEvents, $async.Stream.fromIterable([request]),
        options: options);
  }

  $grpc.ResponseFuture<$0.BlobChunk> getBlobRange(
    $0.GetBlobRangeRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$getBlobRange, request, options: options);
  }

  $grpc.ResponseFuture<$0.Filter> updateFilter(
    $0.UpdateFilterRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$updateFilter, request, options: options);
  }

  $grpc.ResponseFuture<$0.ReplayResult> replayExchange(
    $0.ReplayExchangeRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$replayExchange, request, options: options);
  }

  $grpc.ResponseFuture<$0.ExportSessionResponse> exportSession(
    $0.ExportSessionRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$exportSession, request, options: options);
  }

  /// Parse a HAR 1.2 document into a new closed session. Additive.
  $grpc.ResponseFuture<$0.Session> importHar(
    $0.ImportHarRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$importHar, request, options: options);
  }

  /// Rename any stored session, including the active one.
  $grpc.ResponseFuture<$0.Session> renameSession(
    $0.RenameSessionRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$renameSession, request, options: options);
  }

  /// Delete a historical session, its exchanges, frames and unreferenced
  /// bodies. The active session is rejected with FAILED_PRECONDITION.
  $grpc.ResponseFuture<$0.Empty> deleteSession(
    $0.DeleteSessionRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$deleteSession, request, options: options);
  }

  /// API testing client (Phase 1). Additive. Documents are JSON owned by the
  /// desktop client; the daemon stores/validates and executes requests.
  $grpc.ResponseFuture<$0.ApiSendResponse> sendApiRequest(
    $0.ApiSendRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$sendApiRequest, request, options: options);
  }

  /// Execute one unary request and stream a server-streamed response body.
  /// First slice: HTTP/2 over HTTPS only; the request body is still buffered.
  /// Additive.
  $grpc.ResponseStream<$0.ApiStreamEvent> streamApiRequest(
    $0.ApiSendRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createStreamingCall(
        _$streamApiRequest, $async.Stream.fromIterable([request]),
        options: options);
  }

  /// Execute a bidirectional-streaming request: the client opens the request
  /// with a RequestSpec document, sends DATA messages, then closes its half;
  /// the daemon streams response events as they arrive. First slice: HTTP/2
  /// over HTTPS only. Additive.
  $grpc.ResponseStream<$0.ApiStreamEvent> bidiApiRequest(
    $async.Stream<$0.ApiStreamClientMessage> request, {
    $grpc.CallOptions? options,
  }) {
    return $createStreamingCall(_$bidiApiRequest, request, options: options);
  }

  $grpc.ResponseFuture<$0.ApiCollectionList> listApiCollections(
    $0.Empty request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$listApiCollections, request, options: options);
  }

  $grpc.ResponseFuture<$0.ApiCollectionDocument> saveApiCollection(
    $0.ApiCollectionDocument request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$saveApiCollection, request, options: options);
  }

  $grpc.ResponseFuture<$0.Empty> deleteApiCollection(
    $0.ApiDocumentId request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$deleteApiCollection, request, options: options);
  }

  /// Clear the daemon API cookie jar context for a collection/environment id.
  /// Additive.
  $grpc.ResponseFuture<$0.Empty> clearApiCookies(
    $0.ApiDocumentId request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$clearApiCookies, request, options: options);
  }

  $grpc.ResponseFuture<$0.ApiHistoryResponse> listApiHistory(
    $0.ApiHistoryRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$listApiHistory, request, options: options);
  }

  $grpc.ResponseFuture<$0.Empty> clearApiHistory(
    $0.Empty request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$clearApiHistory, request, options: options);
  }

  /// Mobile on-device capture: raw proxy bytes tunnelled over the authenticated
  /// TLS gRPC connection. Additive.
  $grpc.ResponseStream<$0.TunnelData> proxyTunnel(
    $async.Stream<$0.TunnelData> request, {
    $grpc.CallOptions? options,
  }) {
    return $createStreamingCall(_$proxyTunnel, request, options: options);
  }

  /// CA certificate for on-device trust installation. Additive.
  $grpc.ResponseFuture<$0.CaCertificate> getCaCertificate(
    $0.Empty request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$getCaCertificate, request, options: options);
  }

  // method descriptors

  static final _$getStatus = $grpc.ClientMethod<$0.Empty, $0.DaemonStatus>(
      '/htk.v1.CaptureService/GetStatus',
      ($0.Empty value) => value.writeToBuffer(),
      $0.DaemonStatus.fromBuffer);
  static final _$startSession =
      $grpc.ClientMethod<$0.StartSessionRequest, $0.Session>(
          '/htk.v1.CaptureService/StartSession',
          ($0.StartSessionRequest value) => value.writeToBuffer(),
          $0.Session.fromBuffer);
  static final _$stopSession =
      $grpc.ClientMethod<$0.StopSessionRequest, $0.Session>(
          '/htk.v1.CaptureService/StopSession',
          ($0.StopSessionRequest value) => value.writeToBuffer(),
          $0.Session.fromBuffer);
  static final _$pauseSession =
      $grpc.ClientMethod<$0.SessionControlRequest, $0.Session>(
          '/htk.v1.CaptureService/PauseSession',
          ($0.SessionControlRequest value) => value.writeToBuffer(),
          $0.Session.fromBuffer);
  static final _$resumeSession =
      $grpc.ClientMethod<$0.SessionControlRequest, $0.Session>(
          '/htk.v1.CaptureService/ResumeSession',
          ($0.SessionControlRequest value) => value.writeToBuffer(),
          $0.Session.fromBuffer);
  static final _$listSessions =
      $grpc.ClientMethod<$0.ListSessionsRequest, $0.ListSessionsResponse>(
          '/htk.v1.CaptureService/ListSessions',
          ($0.ListSessionsRequest value) => value.writeToBuffer(),
          $0.ListSessionsResponse.fromBuffer);
  static final _$getSessionExchanges = $grpc.ClientMethod<
          $0.SessionExchangesRequest, $0.SessionExchangesResponse>(
      '/htk.v1.CaptureService/GetSessionExchanges',
      ($0.SessionExchangesRequest value) => value.writeToBuffer(),
      $0.SessionExchangesResponse.fromBuffer);
  static final _$searchExchanges =
      $grpc.ClientMethod<$0.SearchExchangesRequest, $0.SearchExchangesResponse>(
          '/htk.v1.CaptureService/SearchExchanges',
          ($0.SearchExchangesRequest value) => value.writeToBuffer(),
          $0.SearchExchangesResponse.fromBuffer);
  static final _$getRules =
      $grpc.ClientMethod<$0.GetRulesRequest, $0.RulesDocument>(
          '/htk.v1.CaptureService/GetRules',
          ($0.GetRulesRequest value) => value.writeToBuffer(),
          $0.RulesDocument.fromBuffer);
  static final _$setRules =
      $grpc.ClientMethod<$0.SetRulesRequest, $0.RulesDocument>(
          '/htk.v1.CaptureService/SetRules',
          ($0.SetRulesRequest value) => value.writeToBuffer(),
          $0.RulesDocument.fromBuffer);
  static final _$getSettings =
      $grpc.ClientMethod<$0.GetSettingsRequest, $0.SettingsDocument>(
          '/htk.v1.CaptureService/GetSettings',
          ($0.GetSettingsRequest value) => value.writeToBuffer(),
          $0.SettingsDocument.fromBuffer);
  static final _$setSettings =
      $grpc.ClientMethod<$0.SetSettingsRequest, $0.SettingsDocument>(
          '/htk.v1.CaptureService/SetSettings',
          ($0.SetSettingsRequest value) => value.writeToBuffer(),
          $0.SettingsDocument.fromBuffer);
  static final _$listPaused =
      $grpc.ClientMethod<$0.ListPausedRequest, $0.ListPausedResponse>(
          '/htk.v1.CaptureService/ListPaused',
          ($0.ListPausedRequest value) => value.writeToBuffer(),
          $0.ListPausedResponse.fromBuffer);
  static final _$resolvePaused =
      $grpc.ClientMethod<$0.ResolvePausedRequest, $0.Empty>(
          '/htk.v1.CaptureService/ResolvePaused',
          ($0.ResolvePausedRequest value) => value.writeToBuffer(),
          $0.Empty.fromBuffer);
  static final _$getWebSocketFrames =
      $grpc.ClientMethod<$0.WebSocketFramesRequest, $0.WebSocketFramesResponse>(
          '/htk.v1.CaptureService/GetWebSocketFrames',
          ($0.WebSocketFramesRequest value) => value.writeToBuffer(),
          $0.WebSocketFramesResponse.fromBuffer);
  static final _$sendWebSocketFrame = $grpc.ClientMethod<
          $0.SendWebSocketFrameRequest, $0.SendWebSocketFrameResponse>(
      '/htk.v1.CaptureService/SendWebSocketFrame',
      ($0.SendWebSocketFrameRequest value) => value.writeToBuffer(),
      $0.SendWebSocketFrameResponse.fromBuffer);
  static final _$sendWebSocketFrames = $grpc.ClientMethod<
          $0.SendWebSocketFramesRequest, $0.SendWebSocketFramesResponse>(
      '/htk.v1.CaptureService/SendWebSocketFrames',
      ($0.SendWebSocketFramesRequest value) => value.writeToBuffer(),
      $0.SendWebSocketFramesResponse.fromBuffer);
  static final _$getSseEvents =
      $grpc.ClientMethod<$0.GetSseEventsRequest, $0.GetSseEventsResponse>(
          '/htk.v1.CaptureService/GetSseEvents',
          ($0.GetSseEventsRequest value) => value.writeToBuffer(),
          $0.GetSseEventsResponse.fromBuffer);
  static final _$streamEvents =
      $grpc.ClientMethod<$0.StreamEventsRequest, $0.CaptureEvent>(
          '/htk.v1.CaptureService/StreamEvents',
          ($0.StreamEventsRequest value) => value.writeToBuffer(),
          $0.CaptureEvent.fromBuffer);
  static final _$getBlobRange =
      $grpc.ClientMethod<$0.GetBlobRangeRequest, $0.BlobChunk>(
          '/htk.v1.CaptureService/GetBlobRange',
          ($0.GetBlobRangeRequest value) => value.writeToBuffer(),
          $0.BlobChunk.fromBuffer);
  static final _$updateFilter =
      $grpc.ClientMethod<$0.UpdateFilterRequest, $0.Filter>(
          '/htk.v1.CaptureService/UpdateFilter',
          ($0.UpdateFilterRequest value) => value.writeToBuffer(),
          $0.Filter.fromBuffer);
  static final _$replayExchange =
      $grpc.ClientMethod<$0.ReplayExchangeRequest, $0.ReplayResult>(
          '/htk.v1.CaptureService/ReplayExchange',
          ($0.ReplayExchangeRequest value) => value.writeToBuffer(),
          $0.ReplayResult.fromBuffer);
  static final _$exportSession =
      $grpc.ClientMethod<$0.ExportSessionRequest, $0.ExportSessionResponse>(
          '/htk.v1.CaptureService/ExportSession',
          ($0.ExportSessionRequest value) => value.writeToBuffer(),
          $0.ExportSessionResponse.fromBuffer);
  static final _$importHar =
      $grpc.ClientMethod<$0.ImportHarRequest, $0.Session>(
          '/htk.v1.CaptureService/ImportHar',
          ($0.ImportHarRequest value) => value.writeToBuffer(),
          $0.Session.fromBuffer);
  static final _$renameSession =
      $grpc.ClientMethod<$0.RenameSessionRequest, $0.Session>(
          '/htk.v1.CaptureService/RenameSession',
          ($0.RenameSessionRequest value) => value.writeToBuffer(),
          $0.Session.fromBuffer);
  static final _$deleteSession =
      $grpc.ClientMethod<$0.DeleteSessionRequest, $0.Empty>(
          '/htk.v1.CaptureService/DeleteSession',
          ($0.DeleteSessionRequest value) => value.writeToBuffer(),
          $0.Empty.fromBuffer);
  static final _$sendApiRequest =
      $grpc.ClientMethod<$0.ApiSendRequest, $0.ApiSendResponse>(
          '/htk.v1.CaptureService/SendApiRequest',
          ($0.ApiSendRequest value) => value.writeToBuffer(),
          $0.ApiSendResponse.fromBuffer);
  static final _$streamApiRequest =
      $grpc.ClientMethod<$0.ApiSendRequest, $0.ApiStreamEvent>(
          '/htk.v1.CaptureService/StreamApiRequest',
          ($0.ApiSendRequest value) => value.writeToBuffer(),
          $0.ApiStreamEvent.fromBuffer);
  static final _$bidiApiRequest =
      $grpc.ClientMethod<$0.ApiStreamClientMessage, $0.ApiStreamEvent>(
          '/htk.v1.CaptureService/BidiApiRequest',
          ($0.ApiStreamClientMessage value) => value.writeToBuffer(),
          $0.ApiStreamEvent.fromBuffer);
  static final _$listApiCollections =
      $grpc.ClientMethod<$0.Empty, $0.ApiCollectionList>(
          '/htk.v1.CaptureService/ListApiCollections',
          ($0.Empty value) => value.writeToBuffer(),
          $0.ApiCollectionList.fromBuffer);
  static final _$saveApiCollection =
      $grpc.ClientMethod<$0.ApiCollectionDocument, $0.ApiCollectionDocument>(
          '/htk.v1.CaptureService/SaveApiCollection',
          ($0.ApiCollectionDocument value) => value.writeToBuffer(),
          $0.ApiCollectionDocument.fromBuffer);
  static final _$deleteApiCollection =
      $grpc.ClientMethod<$0.ApiDocumentId, $0.Empty>(
          '/htk.v1.CaptureService/DeleteApiCollection',
          ($0.ApiDocumentId value) => value.writeToBuffer(),
          $0.Empty.fromBuffer);
  static final _$clearApiCookies =
      $grpc.ClientMethod<$0.ApiDocumentId, $0.Empty>(
          '/htk.v1.CaptureService/ClearApiCookies',
          ($0.ApiDocumentId value) => value.writeToBuffer(),
          $0.Empty.fromBuffer);
  static final _$listApiHistory =
      $grpc.ClientMethod<$0.ApiHistoryRequest, $0.ApiHistoryResponse>(
          '/htk.v1.CaptureService/ListApiHistory',
          ($0.ApiHistoryRequest value) => value.writeToBuffer(),
          $0.ApiHistoryResponse.fromBuffer);
  static final _$clearApiHistory = $grpc.ClientMethod<$0.Empty, $0.Empty>(
      '/htk.v1.CaptureService/ClearApiHistory',
      ($0.Empty value) => value.writeToBuffer(),
      $0.Empty.fromBuffer);
  static final _$proxyTunnel = $grpc.ClientMethod<$0.TunnelData, $0.TunnelData>(
      '/htk.v1.CaptureService/ProxyTunnel',
      ($0.TunnelData value) => value.writeToBuffer(),
      $0.TunnelData.fromBuffer);
  static final _$getCaCertificate =
      $grpc.ClientMethod<$0.Empty, $0.CaCertificate>(
          '/htk.v1.CaptureService/GetCaCertificate',
          ($0.Empty value) => value.writeToBuffer(),
          $0.CaCertificate.fromBuffer);
}

@$pb.GrpcServiceName('htk.v1.CaptureService')
abstract class CaptureServiceBase extends $grpc.Service {
  $core.String get $name => 'htk.v1.CaptureService';

  CaptureServiceBase() {
    $addMethod($grpc.ServiceMethod<$0.Empty, $0.DaemonStatus>(
        'GetStatus',
        getStatus_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.Empty.fromBuffer(value),
        ($0.DaemonStatus value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.StartSessionRequest, $0.Session>(
        'StartSession',
        startSession_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.StartSessionRequest.fromBuffer(value),
        ($0.Session value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.StopSessionRequest, $0.Session>(
        'StopSession',
        stopSession_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.StopSessionRequest.fromBuffer(value),
        ($0.Session value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.SessionControlRequest, $0.Session>(
        'PauseSession',
        pauseSession_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.SessionControlRequest.fromBuffer(value),
        ($0.Session value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.SessionControlRequest, $0.Session>(
        'ResumeSession',
        resumeSession_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.SessionControlRequest.fromBuffer(value),
        ($0.Session value) => value.writeToBuffer()));
    $addMethod(
        $grpc.ServiceMethod<$0.ListSessionsRequest, $0.ListSessionsResponse>(
            'ListSessions',
            listSessions_Pre,
            false,
            false,
            ($core.List<$core.int> value) =>
                $0.ListSessionsRequest.fromBuffer(value),
            ($0.ListSessionsResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.SessionExchangesRequest,
            $0.SessionExchangesResponse>(
        'GetSessionExchanges',
        getSessionExchanges_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.SessionExchangesRequest.fromBuffer(value),
        ($0.SessionExchangesResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.SearchExchangesRequest,
            $0.SearchExchangesResponse>(
        'SearchExchanges',
        searchExchanges_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.SearchExchangesRequest.fromBuffer(value),
        ($0.SearchExchangesResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.GetRulesRequest, $0.RulesDocument>(
        'GetRules',
        getRules_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.GetRulesRequest.fromBuffer(value),
        ($0.RulesDocument value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.SetRulesRequest, $0.RulesDocument>(
        'SetRules',
        setRules_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.SetRulesRequest.fromBuffer(value),
        ($0.RulesDocument value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.GetSettingsRequest, $0.SettingsDocument>(
        'GetSettings',
        getSettings_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.GetSettingsRequest.fromBuffer(value),
        ($0.SettingsDocument value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.SetSettingsRequest, $0.SettingsDocument>(
        'SetSettings',
        setSettings_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.SetSettingsRequest.fromBuffer(value),
        ($0.SettingsDocument value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ListPausedRequest, $0.ListPausedResponse>(
        'ListPaused',
        listPaused_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.ListPausedRequest.fromBuffer(value),
        ($0.ListPausedResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ResolvePausedRequest, $0.Empty>(
        'ResolvePaused',
        resolvePaused_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.ResolvePausedRequest.fromBuffer(value),
        ($0.Empty value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.WebSocketFramesRequest,
            $0.WebSocketFramesResponse>(
        'GetWebSocketFrames',
        getWebSocketFrames_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.WebSocketFramesRequest.fromBuffer(value),
        ($0.WebSocketFramesResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.SendWebSocketFrameRequest,
            $0.SendWebSocketFrameResponse>(
        'SendWebSocketFrame',
        sendWebSocketFrame_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.SendWebSocketFrameRequest.fromBuffer(value),
        ($0.SendWebSocketFrameResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.SendWebSocketFramesRequest,
            $0.SendWebSocketFramesResponse>(
        'SendWebSocketFrames',
        sendWebSocketFrames_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.SendWebSocketFramesRequest.fromBuffer(value),
        ($0.SendWebSocketFramesResponse value) => value.writeToBuffer()));
    $addMethod(
        $grpc.ServiceMethod<$0.GetSseEventsRequest, $0.GetSseEventsResponse>(
            'GetSseEvents',
            getSseEvents_Pre,
            false,
            false,
            ($core.List<$core.int> value) =>
                $0.GetSseEventsRequest.fromBuffer(value),
            ($0.GetSseEventsResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.StreamEventsRequest, $0.CaptureEvent>(
        'StreamEvents',
        streamEvents_Pre,
        false,
        true,
        ($core.List<$core.int> value) =>
            $0.StreamEventsRequest.fromBuffer(value),
        ($0.CaptureEvent value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.GetBlobRangeRequest, $0.BlobChunk>(
        'GetBlobRange',
        getBlobRange_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.GetBlobRangeRequest.fromBuffer(value),
        ($0.BlobChunk value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.UpdateFilterRequest, $0.Filter>(
        'UpdateFilter',
        updateFilter_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.UpdateFilterRequest.fromBuffer(value),
        ($0.Filter value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ReplayExchangeRequest, $0.ReplayResult>(
        'ReplayExchange',
        replayExchange_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.ReplayExchangeRequest.fromBuffer(value),
        ($0.ReplayResult value) => value.writeToBuffer()));
    $addMethod(
        $grpc.ServiceMethod<$0.ExportSessionRequest, $0.ExportSessionResponse>(
            'ExportSession',
            exportSession_Pre,
            false,
            false,
            ($core.List<$core.int> value) =>
                $0.ExportSessionRequest.fromBuffer(value),
            ($0.ExportSessionResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ImportHarRequest, $0.Session>(
        'ImportHar',
        importHar_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.ImportHarRequest.fromBuffer(value),
        ($0.Session value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.RenameSessionRequest, $0.Session>(
        'RenameSession',
        renameSession_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.RenameSessionRequest.fromBuffer(value),
        ($0.Session value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.DeleteSessionRequest, $0.Empty>(
        'DeleteSession',
        deleteSession_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.DeleteSessionRequest.fromBuffer(value),
        ($0.Empty value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ApiSendRequest, $0.ApiSendResponse>(
        'SendApiRequest',
        sendApiRequest_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.ApiSendRequest.fromBuffer(value),
        ($0.ApiSendResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ApiSendRequest, $0.ApiStreamEvent>(
        'StreamApiRequest',
        streamApiRequest_Pre,
        false,
        true,
        ($core.List<$core.int> value) => $0.ApiSendRequest.fromBuffer(value),
        ($0.ApiStreamEvent value) => value.writeToBuffer()));
    $addMethod(
        $grpc.ServiceMethod<$0.ApiStreamClientMessage, $0.ApiStreamEvent>(
            'BidiApiRequest',
            bidiApiRequest,
            true,
            true,
            ($core.List<$core.int> value) =>
                $0.ApiStreamClientMessage.fromBuffer(value),
            ($0.ApiStreamEvent value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.Empty, $0.ApiCollectionList>(
        'ListApiCollections',
        listApiCollections_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.Empty.fromBuffer(value),
        ($0.ApiCollectionList value) => value.writeToBuffer()));
    $addMethod(
        $grpc.ServiceMethod<$0.ApiCollectionDocument, $0.ApiCollectionDocument>(
            'SaveApiCollection',
            saveApiCollection_Pre,
            false,
            false,
            ($core.List<$core.int> value) =>
                $0.ApiCollectionDocument.fromBuffer(value),
            ($0.ApiCollectionDocument value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ApiDocumentId, $0.Empty>(
        'DeleteApiCollection',
        deleteApiCollection_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.ApiDocumentId.fromBuffer(value),
        ($0.Empty value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ApiDocumentId, $0.Empty>(
        'ClearApiCookies',
        clearApiCookies_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.ApiDocumentId.fromBuffer(value),
        ($0.Empty value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ApiHistoryRequest, $0.ApiHistoryResponse>(
        'ListApiHistory',
        listApiHistory_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.ApiHistoryRequest.fromBuffer(value),
        ($0.ApiHistoryResponse value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.Empty, $0.Empty>(
        'ClearApiHistory',
        clearApiHistory_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.Empty.fromBuffer(value),
        ($0.Empty value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.TunnelData, $0.TunnelData>(
        'ProxyTunnel',
        proxyTunnel,
        true,
        true,
        ($core.List<$core.int> value) => $0.TunnelData.fromBuffer(value),
        ($0.TunnelData value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.Empty, $0.CaCertificate>(
        'GetCaCertificate',
        getCaCertificate_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.Empty.fromBuffer(value),
        ($0.CaCertificate value) => value.writeToBuffer()));
  }

  $async.Future<$0.DaemonStatus> getStatus_Pre(
      $grpc.ServiceCall $call, $async.Future<$0.Empty> $request) async {
    return getStatus($call, await $request);
  }

  $async.Future<$0.DaemonStatus> getStatus(
      $grpc.ServiceCall call, $0.Empty request);

  $async.Future<$0.Session> startSession_Pre($grpc.ServiceCall $call,
      $async.Future<$0.StartSessionRequest> $request) async {
    return startSession($call, await $request);
  }

  $async.Future<$0.Session> startSession(
      $grpc.ServiceCall call, $0.StartSessionRequest request);

  $async.Future<$0.Session> stopSession_Pre($grpc.ServiceCall $call,
      $async.Future<$0.StopSessionRequest> $request) async {
    return stopSession($call, await $request);
  }

  $async.Future<$0.Session> stopSession(
      $grpc.ServiceCall call, $0.StopSessionRequest request);

  $async.Future<$0.Session> pauseSession_Pre($grpc.ServiceCall $call,
      $async.Future<$0.SessionControlRequest> $request) async {
    return pauseSession($call, await $request);
  }

  $async.Future<$0.Session> pauseSession(
      $grpc.ServiceCall call, $0.SessionControlRequest request);

  $async.Future<$0.Session> resumeSession_Pre($grpc.ServiceCall $call,
      $async.Future<$0.SessionControlRequest> $request) async {
    return resumeSession($call, await $request);
  }

  $async.Future<$0.Session> resumeSession(
      $grpc.ServiceCall call, $0.SessionControlRequest request);

  $async.Future<$0.ListSessionsResponse> listSessions_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.ListSessionsRequest> $request) async {
    return listSessions($call, await $request);
  }

  $async.Future<$0.ListSessionsResponse> listSessions(
      $grpc.ServiceCall call, $0.ListSessionsRequest request);

  $async.Future<$0.SessionExchangesResponse> getSessionExchanges_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.SessionExchangesRequest> $request) async {
    return getSessionExchanges($call, await $request);
  }

  $async.Future<$0.SessionExchangesResponse> getSessionExchanges(
      $grpc.ServiceCall call, $0.SessionExchangesRequest request);

  $async.Future<$0.SearchExchangesResponse> searchExchanges_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.SearchExchangesRequest> $request) async {
    return searchExchanges($call, await $request);
  }

  $async.Future<$0.SearchExchangesResponse> searchExchanges(
      $grpc.ServiceCall call, $0.SearchExchangesRequest request);

  $async.Future<$0.RulesDocument> getRules_Pre($grpc.ServiceCall $call,
      $async.Future<$0.GetRulesRequest> $request) async {
    return getRules($call, await $request);
  }

  $async.Future<$0.RulesDocument> getRules(
      $grpc.ServiceCall call, $0.GetRulesRequest request);

  $async.Future<$0.RulesDocument> setRules_Pre($grpc.ServiceCall $call,
      $async.Future<$0.SetRulesRequest> $request) async {
    return setRules($call, await $request);
  }

  $async.Future<$0.RulesDocument> setRules(
      $grpc.ServiceCall call, $0.SetRulesRequest request);

  $async.Future<$0.SettingsDocument> getSettings_Pre($grpc.ServiceCall $call,
      $async.Future<$0.GetSettingsRequest> $request) async {
    return getSettings($call, await $request);
  }

  $async.Future<$0.SettingsDocument> getSettings(
      $grpc.ServiceCall call, $0.GetSettingsRequest request);

  $async.Future<$0.SettingsDocument> setSettings_Pre($grpc.ServiceCall $call,
      $async.Future<$0.SetSettingsRequest> $request) async {
    return setSettings($call, await $request);
  }

  $async.Future<$0.SettingsDocument> setSettings(
      $grpc.ServiceCall call, $0.SetSettingsRequest request);

  $async.Future<$0.ListPausedResponse> listPaused_Pre($grpc.ServiceCall $call,
      $async.Future<$0.ListPausedRequest> $request) async {
    return listPaused($call, await $request);
  }

  $async.Future<$0.ListPausedResponse> listPaused(
      $grpc.ServiceCall call, $0.ListPausedRequest request);

  $async.Future<$0.Empty> resolvePaused_Pre($grpc.ServiceCall $call,
      $async.Future<$0.ResolvePausedRequest> $request) async {
    return resolvePaused($call, await $request);
  }

  $async.Future<$0.Empty> resolvePaused(
      $grpc.ServiceCall call, $0.ResolvePausedRequest request);

  $async.Future<$0.WebSocketFramesResponse> getWebSocketFrames_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.WebSocketFramesRequest> $request) async {
    return getWebSocketFrames($call, await $request);
  }

  $async.Future<$0.WebSocketFramesResponse> getWebSocketFrames(
      $grpc.ServiceCall call, $0.WebSocketFramesRequest request);

  $async.Future<$0.SendWebSocketFrameResponse> sendWebSocketFrame_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.SendWebSocketFrameRequest> $request) async {
    return sendWebSocketFrame($call, await $request);
  }

  $async.Future<$0.SendWebSocketFrameResponse> sendWebSocketFrame(
      $grpc.ServiceCall call, $0.SendWebSocketFrameRequest request);

  $async.Future<$0.SendWebSocketFramesResponse> sendWebSocketFrames_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.SendWebSocketFramesRequest> $request) async {
    return sendWebSocketFrames($call, await $request);
  }

  $async.Future<$0.SendWebSocketFramesResponse> sendWebSocketFrames(
      $grpc.ServiceCall call, $0.SendWebSocketFramesRequest request);

  $async.Future<$0.GetSseEventsResponse> getSseEvents_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.GetSseEventsRequest> $request) async {
    return getSseEvents($call, await $request);
  }

  $async.Future<$0.GetSseEventsResponse> getSseEvents(
      $grpc.ServiceCall call, $0.GetSseEventsRequest request);

  $async.Stream<$0.CaptureEvent> streamEvents_Pre($grpc.ServiceCall $call,
      $async.Future<$0.StreamEventsRequest> $request) async* {
    yield* streamEvents($call, await $request);
  }

  $async.Stream<$0.CaptureEvent> streamEvents(
      $grpc.ServiceCall call, $0.StreamEventsRequest request);

  $async.Future<$0.BlobChunk> getBlobRange_Pre($grpc.ServiceCall $call,
      $async.Future<$0.GetBlobRangeRequest> $request) async {
    return getBlobRange($call, await $request);
  }

  $async.Future<$0.BlobChunk> getBlobRange(
      $grpc.ServiceCall call, $0.GetBlobRangeRequest request);

  $async.Future<$0.Filter> updateFilter_Pre($grpc.ServiceCall $call,
      $async.Future<$0.UpdateFilterRequest> $request) async {
    return updateFilter($call, await $request);
  }

  $async.Future<$0.Filter> updateFilter(
      $grpc.ServiceCall call, $0.UpdateFilterRequest request);

  $async.Future<$0.ReplayResult> replayExchange_Pre($grpc.ServiceCall $call,
      $async.Future<$0.ReplayExchangeRequest> $request) async {
    return replayExchange($call, await $request);
  }

  $async.Future<$0.ReplayResult> replayExchange(
      $grpc.ServiceCall call, $0.ReplayExchangeRequest request);

  $async.Future<$0.ExportSessionResponse> exportSession_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.ExportSessionRequest> $request) async {
    return exportSession($call, await $request);
  }

  $async.Future<$0.ExportSessionResponse> exportSession(
      $grpc.ServiceCall call, $0.ExportSessionRequest request);

  $async.Future<$0.Session> importHar_Pre($grpc.ServiceCall $call,
      $async.Future<$0.ImportHarRequest> $request) async {
    return importHar($call, await $request);
  }

  $async.Future<$0.Session> importHar(
      $grpc.ServiceCall call, $0.ImportHarRequest request);

  $async.Future<$0.Session> renameSession_Pre($grpc.ServiceCall $call,
      $async.Future<$0.RenameSessionRequest> $request) async {
    return renameSession($call, await $request);
  }

  $async.Future<$0.Session> renameSession(
      $grpc.ServiceCall call, $0.RenameSessionRequest request);

  $async.Future<$0.Empty> deleteSession_Pre($grpc.ServiceCall $call,
      $async.Future<$0.DeleteSessionRequest> $request) async {
    return deleteSession($call, await $request);
  }

  $async.Future<$0.Empty> deleteSession(
      $grpc.ServiceCall call, $0.DeleteSessionRequest request);

  $async.Future<$0.ApiSendResponse> sendApiRequest_Pre($grpc.ServiceCall $call,
      $async.Future<$0.ApiSendRequest> $request) async {
    return sendApiRequest($call, await $request);
  }

  $async.Future<$0.ApiSendResponse> sendApiRequest(
      $grpc.ServiceCall call, $0.ApiSendRequest request);

  $async.Stream<$0.ApiStreamEvent> streamApiRequest_Pre($grpc.ServiceCall $call,
      $async.Future<$0.ApiSendRequest> $request) async* {
    yield* streamApiRequest($call, await $request);
  }

  $async.Stream<$0.ApiStreamEvent> streamApiRequest(
      $grpc.ServiceCall call, $0.ApiSendRequest request);

  $async.Stream<$0.ApiStreamEvent> bidiApiRequest(
      $grpc.ServiceCall call, $async.Stream<$0.ApiStreamClientMessage> request);

  $async.Future<$0.ApiCollectionList> listApiCollections_Pre(
      $grpc.ServiceCall $call, $async.Future<$0.Empty> $request) async {
    return listApiCollections($call, await $request);
  }

  $async.Future<$0.ApiCollectionList> listApiCollections(
      $grpc.ServiceCall call, $0.Empty request);

  $async.Future<$0.ApiCollectionDocument> saveApiCollection_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.ApiCollectionDocument> $request) async {
    return saveApiCollection($call, await $request);
  }

  $async.Future<$0.ApiCollectionDocument> saveApiCollection(
      $grpc.ServiceCall call, $0.ApiCollectionDocument request);

  $async.Future<$0.Empty> deleteApiCollection_Pre(
      $grpc.ServiceCall $call, $async.Future<$0.ApiDocumentId> $request) async {
    return deleteApiCollection($call, await $request);
  }

  $async.Future<$0.Empty> deleteApiCollection(
      $grpc.ServiceCall call, $0.ApiDocumentId request);

  $async.Future<$0.Empty> clearApiCookies_Pre(
      $grpc.ServiceCall $call, $async.Future<$0.ApiDocumentId> $request) async {
    return clearApiCookies($call, await $request);
  }

  $async.Future<$0.Empty> clearApiCookies(
      $grpc.ServiceCall call, $0.ApiDocumentId request);

  $async.Future<$0.ApiHistoryResponse> listApiHistory_Pre(
      $grpc.ServiceCall $call,
      $async.Future<$0.ApiHistoryRequest> $request) async {
    return listApiHistory($call, await $request);
  }

  $async.Future<$0.ApiHistoryResponse> listApiHistory(
      $grpc.ServiceCall call, $0.ApiHistoryRequest request);

  $async.Future<$0.Empty> clearApiHistory_Pre(
      $grpc.ServiceCall $call, $async.Future<$0.Empty> $request) async {
    return clearApiHistory($call, await $request);
  }

  $async.Future<$0.Empty> clearApiHistory(
      $grpc.ServiceCall call, $0.Empty request);

  $async.Stream<$0.TunnelData> proxyTunnel(
      $grpc.ServiceCall call, $async.Stream<$0.TunnelData> request);

  $async.Future<$0.CaCertificate> getCaCertificate_Pre(
      $grpc.ServiceCall $call, $async.Future<$0.Empty> $request) async {
    return getCaCertificate($call, await $request);
  }

  $async.Future<$0.CaCertificate> getCaCertificate(
      $grpc.ServiceCall call, $0.Empty request);
}

@$pb.GrpcServiceName('htk.v1.PairingService')
class PairingServiceClient extends $grpc.Client {
  /// The hostname for this service.
  static const $core.String defaultHost = '';

  /// OAuth scopes needed for the client.
  static const $core.List<$core.String> oauthScopes = [
    '',
  ];

  PairingServiceClient(super.channel, {super.options, super.interceptors});

  $grpc.ResponseFuture<$0.PairingOffer> beginPairing(
    $0.BeginPairingRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$beginPairing, request, options: options);
  }

  $grpc.ResponseFuture<$0.PairingResult> claimPairing(
    $0.ClaimPairingRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$claimPairing, request, options: options);
  }

  $grpc.ResponseFuture<$0.Empty> revokeDevice(
    $0.RevokeDeviceRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$revokeDevice, request, options: options);
  }

  /// Companion management (desktop UI). Additive.
  $grpc.ResponseFuture<$0.PairedDeviceList> listDevices(
    $0.Empty request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$listDevices, request, options: options);
  }

  $grpc.ResponseFuture<$0.RemoteStatus> getRemoteStatus(
    $0.Empty request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$getRemoteStatus, request, options: options);
  }

  $grpc.ResponseFuture<$0.RemoteStatus> setRemoteAccess(
    $0.RemoteAccessRequest request, {
    $grpc.CallOptions? options,
  }) {
    return $createUnaryCall(_$setRemoteAccess, request, options: options);
  }

  // method descriptors

  static final _$beginPairing =
      $grpc.ClientMethod<$0.BeginPairingRequest, $0.PairingOffer>(
          '/htk.v1.PairingService/BeginPairing',
          ($0.BeginPairingRequest value) => value.writeToBuffer(),
          $0.PairingOffer.fromBuffer);
  static final _$claimPairing =
      $grpc.ClientMethod<$0.ClaimPairingRequest, $0.PairingResult>(
          '/htk.v1.PairingService/ClaimPairing',
          ($0.ClaimPairingRequest value) => value.writeToBuffer(),
          $0.PairingResult.fromBuffer);
  static final _$revokeDevice =
      $grpc.ClientMethod<$0.RevokeDeviceRequest, $0.Empty>(
          '/htk.v1.PairingService/RevokeDevice',
          ($0.RevokeDeviceRequest value) => value.writeToBuffer(),
          $0.Empty.fromBuffer);
  static final _$listDevices =
      $grpc.ClientMethod<$0.Empty, $0.PairedDeviceList>(
          '/htk.v1.PairingService/ListDevices',
          ($0.Empty value) => value.writeToBuffer(),
          $0.PairedDeviceList.fromBuffer);
  static final _$getRemoteStatus =
      $grpc.ClientMethod<$0.Empty, $0.RemoteStatus>(
          '/htk.v1.PairingService/GetRemoteStatus',
          ($0.Empty value) => value.writeToBuffer(),
          $0.RemoteStatus.fromBuffer);
  static final _$setRemoteAccess =
      $grpc.ClientMethod<$0.RemoteAccessRequest, $0.RemoteStatus>(
          '/htk.v1.PairingService/SetRemoteAccess',
          ($0.RemoteAccessRequest value) => value.writeToBuffer(),
          $0.RemoteStatus.fromBuffer);
}

@$pb.GrpcServiceName('htk.v1.PairingService')
abstract class PairingServiceBase extends $grpc.Service {
  $core.String get $name => 'htk.v1.PairingService';

  PairingServiceBase() {
    $addMethod($grpc.ServiceMethod<$0.BeginPairingRequest, $0.PairingOffer>(
        'BeginPairing',
        beginPairing_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.BeginPairingRequest.fromBuffer(value),
        ($0.PairingOffer value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.ClaimPairingRequest, $0.PairingResult>(
        'ClaimPairing',
        claimPairing_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.ClaimPairingRequest.fromBuffer(value),
        ($0.PairingResult value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.RevokeDeviceRequest, $0.Empty>(
        'RevokeDevice',
        revokeDevice_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.RevokeDeviceRequest.fromBuffer(value),
        ($0.Empty value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.Empty, $0.PairedDeviceList>(
        'ListDevices',
        listDevices_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.Empty.fromBuffer(value),
        ($0.PairedDeviceList value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.Empty, $0.RemoteStatus>(
        'GetRemoteStatus',
        getRemoteStatus_Pre,
        false,
        false,
        ($core.List<$core.int> value) => $0.Empty.fromBuffer(value),
        ($0.RemoteStatus value) => value.writeToBuffer()));
    $addMethod($grpc.ServiceMethod<$0.RemoteAccessRequest, $0.RemoteStatus>(
        'SetRemoteAccess',
        setRemoteAccess_Pre,
        false,
        false,
        ($core.List<$core.int> value) =>
            $0.RemoteAccessRequest.fromBuffer(value),
        ($0.RemoteStatus value) => value.writeToBuffer()));
  }

  $async.Future<$0.PairingOffer> beginPairing_Pre($grpc.ServiceCall $call,
      $async.Future<$0.BeginPairingRequest> $request) async {
    return beginPairing($call, await $request);
  }

  $async.Future<$0.PairingOffer> beginPairing(
      $grpc.ServiceCall call, $0.BeginPairingRequest request);

  $async.Future<$0.PairingResult> claimPairing_Pre($grpc.ServiceCall $call,
      $async.Future<$0.ClaimPairingRequest> $request) async {
    return claimPairing($call, await $request);
  }

  $async.Future<$0.PairingResult> claimPairing(
      $grpc.ServiceCall call, $0.ClaimPairingRequest request);

  $async.Future<$0.Empty> revokeDevice_Pre($grpc.ServiceCall $call,
      $async.Future<$0.RevokeDeviceRequest> $request) async {
    return revokeDevice($call, await $request);
  }

  $async.Future<$0.Empty> revokeDevice(
      $grpc.ServiceCall call, $0.RevokeDeviceRequest request);

  $async.Future<$0.PairedDeviceList> listDevices_Pre(
      $grpc.ServiceCall $call, $async.Future<$0.Empty> $request) async {
    return listDevices($call, await $request);
  }

  $async.Future<$0.PairedDeviceList> listDevices(
      $grpc.ServiceCall call, $0.Empty request);

  $async.Future<$0.RemoteStatus> getRemoteStatus_Pre(
      $grpc.ServiceCall $call, $async.Future<$0.Empty> $request) async {
    return getRemoteStatus($call, await $request);
  }

  $async.Future<$0.RemoteStatus> getRemoteStatus(
      $grpc.ServiceCall call, $0.Empty request);

  $async.Future<$0.RemoteStatus> setRemoteAccess_Pre($grpc.ServiceCall $call,
      $async.Future<$0.RemoteAccessRequest> $request) async {
    return setRemoteAccess($call, await $request);
  }

  $async.Future<$0.RemoteStatus> setRemoteAccess(
      $grpc.ServiceCall call, $0.RemoteAccessRequest request);
}
