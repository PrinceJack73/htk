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

import 'package:protobuf/protobuf.dart' as $pb;

class SessionState extends $pb.ProtobufEnum {
  static const SessionState SESSION_STATE_UNSPECIFIED =
      SessionState._(0, _omitEnumNames ? '' : 'SESSION_STATE_UNSPECIFIED');
  static const SessionState SESSION_STATE_RECORDING =
      SessionState._(1, _omitEnumNames ? '' : 'SESSION_STATE_RECORDING');
  static const SessionState SESSION_STATE_PAUSED =
      SessionState._(2, _omitEnumNames ? '' : 'SESSION_STATE_PAUSED');
  static const SessionState SESSION_STATE_CLOSED =
      SessionState._(3, _omitEnumNames ? '' : 'SESSION_STATE_CLOSED');

  static const $core.List<SessionState> values = <SessionState>[
    SESSION_STATE_UNSPECIFIED,
    SESSION_STATE_RECORDING,
    SESSION_STATE_PAUSED,
    SESSION_STATE_CLOSED,
  ];

  static final $core.List<SessionState?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 3);
  static SessionState? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const SessionState._(super.value, super.name);
}

class BodyKind extends $pb.ProtobufEnum {
  static const BodyKind BODY_KIND_UNSPECIFIED =
      BodyKind._(0, _omitEnumNames ? '' : 'BODY_KIND_UNSPECIFIED');
  static const BodyKind BODY_KIND_REQUEST =
      BodyKind._(1, _omitEnumNames ? '' : 'BODY_KIND_REQUEST');
  static const BodyKind BODY_KIND_RESPONSE =
      BodyKind._(2, _omitEnumNames ? '' : 'BODY_KIND_RESPONSE');
  static const BodyKind BODY_KIND_WEBSOCKET_FRAME =
      BodyKind._(3, _omitEnumNames ? '' : 'BODY_KIND_WEBSOCKET_FRAME');
  static const BodyKind BODY_KIND_SSE_EVENT =
      BodyKind._(4, _omitEnumNames ? '' : 'BODY_KIND_SSE_EVENT');

  static const $core.List<BodyKind> values = <BodyKind>[
    BODY_KIND_UNSPECIFIED,
    BODY_KIND_REQUEST,
    BODY_KIND_RESPONSE,
    BODY_KIND_WEBSOCKET_FRAME,
    BODY_KIND_SSE_EVENT,
  ];

  static final $core.List<BodyKind?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 4);
  static BodyKind? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const BodyKind._(super.value, super.name);
}

class PauseDirection extends $pb.ProtobufEnum {
  static const PauseDirection PAUSE_DIRECTION_UNSPECIFIED =
      PauseDirection._(0, _omitEnumNames ? '' : 'PAUSE_DIRECTION_UNSPECIFIED');
  static const PauseDirection PAUSE_DIRECTION_REQUEST =
      PauseDirection._(1, _omitEnumNames ? '' : 'PAUSE_DIRECTION_REQUEST');
  static const PauseDirection PAUSE_DIRECTION_RESPONSE =
      PauseDirection._(2, _omitEnumNames ? '' : 'PAUSE_DIRECTION_RESPONSE');

  static const $core.List<PauseDirection> values = <PauseDirection>[
    PAUSE_DIRECTION_UNSPECIFIED,
    PAUSE_DIRECTION_REQUEST,
    PAUSE_DIRECTION_RESPONSE,
  ];

  static final $core.List<PauseDirection?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 2);
  static PauseDirection? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const PauseDirection._(super.value, super.name);
}

class PauseAction extends $pb.ProtobufEnum {
  static const PauseAction PAUSE_ACTION_UNSPECIFIED =
      PauseAction._(0, _omitEnumNames ? '' : 'PAUSE_ACTION_UNSPECIFIED');
  static const PauseAction PAUSE_ACTION_CONTINUE =
      PauseAction._(1, _omitEnumNames ? '' : 'PAUSE_ACTION_CONTINUE');
  static const PauseAction PAUSE_ACTION_ABORT =
      PauseAction._(2, _omitEnumNames ? '' : 'PAUSE_ACTION_ABORT');

  static const $core.List<PauseAction> values = <PauseAction>[
    PAUSE_ACTION_UNSPECIFIED,
    PAUSE_ACTION_CONTINUE,
    PAUSE_ACTION_ABORT,
  ];

  static final $core.List<PauseAction?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 2);
  static PauseAction? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const PauseAction._(super.value, super.name);
}

/// Which peer an injected frame is addressed to.
class WebSocketDirection extends $pb.ProtobufEnum {
  static const WebSocketDirection WEB_SOCKET_DIRECTION_UNSPECIFIED =
      WebSocketDirection._(
          0, _omitEnumNames ? '' : 'WEB_SOCKET_DIRECTION_UNSPECIFIED');

  /// Written to the origin (the proxy acts as the browser).
  static const WebSocketDirection WEB_SOCKET_DIRECTION_CLIENT_TO_SERVER =
      WebSocketDirection._(
          1, _omitEnumNames ? '' : 'WEB_SOCKET_DIRECTION_CLIENT_TO_SERVER');

  /// Written to the browser/client (the proxy acts as the server).
  static const WebSocketDirection WEB_SOCKET_DIRECTION_SERVER_TO_CLIENT =
      WebSocketDirection._(
          2, _omitEnumNames ? '' : 'WEB_SOCKET_DIRECTION_SERVER_TO_CLIENT');

  static const $core.List<WebSocketDirection> values = <WebSocketDirection>[
    WEB_SOCKET_DIRECTION_UNSPECIFIED,
    WEB_SOCKET_DIRECTION_CLIENT_TO_SERVER,
    WEB_SOCKET_DIRECTION_SERVER_TO_CLIENT,
  ];

  static final $core.List<WebSocketDirection?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 2);
  static WebSocketDirection? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const WebSocketDirection._(super.value, super.name);
}

class ExportFormat extends $pb.ProtobufEnum {
  static const ExportFormat EXPORT_FORMAT_UNSPECIFIED =
      ExportFormat._(0, _omitEnumNames ? '' : 'EXPORT_FORMAT_UNSPECIFIED');
  static const ExportFormat EXPORT_FORMAT_HAR =
      ExportFormat._(1, _omitEnumNames ? '' : 'EXPORT_FORMAT_HAR');

  static const $core.List<ExportFormat> values = <ExportFormat>[
    EXPORT_FORMAT_UNSPECIFIED,
    EXPORT_FORMAT_HAR,
  ];

  static final $core.List<ExportFormat?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 1);
  static ExportFormat? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const ExportFormat._(super.value, super.name);
}

const $core.bool _omitEnumNames =
    $core.bool.fromEnvironment('protobuf.omit_enum_names');
