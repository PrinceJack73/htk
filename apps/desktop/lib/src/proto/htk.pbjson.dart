// This is a generated file - do not edit.
//
// Generated from htk.proto.

// @dart = 3.3

// ignore_for_file: annotate_overrides, camel_case_types, comment_references
// ignore_for_file: constant_identifier_names
// ignore_for_file: curly_braces_in_flow_control_structures
// ignore_for_file: deprecated_member_use_from_same_package, library_prefixes
// ignore_for_file: non_constant_identifier_names, prefer_relative_imports
// ignore_for_file: unused_import

import 'dart:convert' as $convert;
import 'dart:core' as $core;
import 'dart:typed_data' as $typed_data;

@$core.Deprecated('Use sessionStateDescriptor instead')
const SessionState$json = {
  '1': 'SessionState',
  '2': [
    {'1': 'SESSION_STATE_UNSPECIFIED', '2': 0},
    {'1': 'SESSION_STATE_RECORDING', '2': 1},
    {'1': 'SESSION_STATE_PAUSED', '2': 2},
    {'1': 'SESSION_STATE_CLOSED', '2': 3},
  ],
};

/// Descriptor for `SessionState`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List sessionStateDescriptor = $convert.base64Decode(
    'CgxTZXNzaW9uU3RhdGUSHQoZU0VTU0lPTl9TVEFURV9VTlNQRUNJRklFRBAAEhsKF1NFU1NJT0'
    '5fU1RBVEVfUkVDT1JESU5HEAESGAoUU0VTU0lPTl9TVEFURV9QQVVTRUQQAhIYChRTRVNTSU9O'
    'X1NUQVRFX0NMT1NFRBAD');

@$core.Deprecated('Use bodyKindDescriptor instead')
const BodyKind$json = {
  '1': 'BodyKind',
  '2': [
    {'1': 'BODY_KIND_UNSPECIFIED', '2': 0},
    {'1': 'BODY_KIND_REQUEST', '2': 1},
    {'1': 'BODY_KIND_RESPONSE', '2': 2},
    {'1': 'BODY_KIND_WEBSOCKET_FRAME', '2': 3},
    {'1': 'BODY_KIND_SSE_EVENT', '2': 4},
  ],
};

/// Descriptor for `BodyKind`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List bodyKindDescriptor = $convert.base64Decode(
    'CghCb2R5S2luZBIZChVCT0RZX0tJTkRfVU5TUEVDSUZJRUQQABIVChFCT0RZX0tJTkRfUkVRVU'
    'VTVBABEhYKEkJPRFlfS0lORF9SRVNQT05TRRACEh0KGUJPRFlfS0lORF9XRUJTT0NLRVRfRlJB'
    'TUUQAxIXChNCT0RZX0tJTkRfU1NFX0VWRU5UEAQ=');

@$core.Deprecated('Use pauseDirectionDescriptor instead')
const PauseDirection$json = {
  '1': 'PauseDirection',
  '2': [
    {'1': 'PAUSE_DIRECTION_UNSPECIFIED', '2': 0},
    {'1': 'PAUSE_DIRECTION_REQUEST', '2': 1},
    {'1': 'PAUSE_DIRECTION_RESPONSE', '2': 2},
  ],
};

/// Descriptor for `PauseDirection`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List pauseDirectionDescriptor = $convert.base64Decode(
    'Cg5QYXVzZURpcmVjdGlvbhIfChtQQVVTRV9ESVJFQ1RJT05fVU5TUEVDSUZJRUQQABIbChdQQV'
    'VTRV9ESVJFQ1RJT05fUkVRVUVTVBABEhwKGFBBVVNFX0RJUkVDVElPTl9SRVNQT05TRRAC');

@$core.Deprecated('Use pauseActionDescriptor instead')
const PauseAction$json = {
  '1': 'PauseAction',
  '2': [
    {'1': 'PAUSE_ACTION_UNSPECIFIED', '2': 0},
    {'1': 'PAUSE_ACTION_CONTINUE', '2': 1},
    {'1': 'PAUSE_ACTION_ABORT', '2': 2},
  ],
};

/// Descriptor for `PauseAction`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List pauseActionDescriptor = $convert.base64Decode(
    'CgtQYXVzZUFjdGlvbhIcChhQQVVTRV9BQ1RJT05fVU5TUEVDSUZJRUQQABIZChVQQVVTRV9BQ1'
    'RJT05fQ09OVElOVUUQARIWChJQQVVTRV9BQ1RJT05fQUJPUlQQAg==');

@$core.Deprecated('Use webSocketDirectionDescriptor instead')
const WebSocketDirection$json = {
  '1': 'WebSocketDirection',
  '2': [
    {'1': 'WEB_SOCKET_DIRECTION_UNSPECIFIED', '2': 0},
    {'1': 'WEB_SOCKET_DIRECTION_CLIENT_TO_SERVER', '2': 1},
    {'1': 'WEB_SOCKET_DIRECTION_SERVER_TO_CLIENT', '2': 2},
  ],
};

/// Descriptor for `WebSocketDirection`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List webSocketDirectionDescriptor = $convert.base64Decode(
    'ChJXZWJTb2NrZXREaXJlY3Rpb24SJAogV0VCX1NPQ0tFVF9ESVJFQ1RJT05fVU5TUEVDSUZJRU'
    'QQABIpCiVXRUJfU09DS0VUX0RJUkVDVElPTl9DTElFTlRfVE9fU0VSVkVSEAESKQolV0VCX1NP'
    'Q0tFVF9ESVJFQ1RJT05fU0VSVkVSX1RPX0NMSUVOVBAC');

@$core.Deprecated('Use exportFormatDescriptor instead')
const ExportFormat$json = {
  '1': 'ExportFormat',
  '2': [
    {'1': 'EXPORT_FORMAT_UNSPECIFIED', '2': 0},
    {'1': 'EXPORT_FORMAT_HAR', '2': 1},
  ],
};

/// Descriptor for `ExportFormat`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List exportFormatDescriptor = $convert.base64Decode(
    'CgxFeHBvcnRGb3JtYXQSHQoZRVhQT1JUX0ZPUk1BVF9VTlNQRUNJRklFRBAAEhUKEUVYUE9SVF'
    '9GT1JNQVRfSEFSEAE=');

@$core.Deprecated('Use daemonStatusDescriptor instead')
const DaemonStatus$json = {
  '1': 'DaemonStatus',
  '2': [
    {'1': 'proxy_host', '3': 1, '4': 1, '5': 9, '10': 'proxyHost'},
    {'1': 'proxy_port', '3': 2, '4': 1, '5': 13, '10': 'proxyPort'},
    {'1': 'ca_path', '3': 3, '4': 1, '5': 9, '10': 'caPath'},
    {'1': 'store_path', '3': 4, '4': 1, '5': 9, '10': 'storePath'},
    {'1': 'h3_address', '3': 5, '4': 1, '5': 9, '10': 'h3Address'},
  ],
};

/// Descriptor for `DaemonStatus`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List daemonStatusDescriptor = $convert.base64Decode(
    'CgxEYWVtb25TdGF0dXMSHQoKcHJveHlfaG9zdBgBIAEoCVIJcHJveHlIb3N0Eh0KCnByb3h5X3'
    'BvcnQYAiABKA1SCXByb3h5UG9ydBIXCgdjYV9wYXRoGAMgASgJUgZjYVBhdGgSHQoKc3RvcmVf'
    'cGF0aBgEIAEoCVIJc3RvcmVQYXRoEh0KCmgzX2FkZHJlc3MYBSABKAlSCWgzQWRkcmVzcw==');

@$core.Deprecated('Use sessionDescriptor instead')
const Session$json = {
  '1': 'Session',
  '2': [
    {'1': 'id', '3': 1, '4': 1, '5': 9, '10': 'id'},
    {'1': 'name', '3': 2, '4': 1, '5': 9, '10': 'name'},
    {
      '1': 'started_at_unix_ms',
      '3': 3,
      '4': 1,
      '5': 3,
      '10': 'startedAtUnixMs'
    },
    {'1': 'ended_at_unix_ms', '3': 4, '4': 1, '5': 3, '10': 'endedAtUnixMs'},
    {
      '1': 'state',
      '3': 5,
      '4': 1,
      '5': 14,
      '6': '.htk.v1.SessionState',
      '10': 'state'
    },
    {'1': 'request_count', '3': 6, '4': 1, '5': 4, '10': 'requestCount'},
    {'1': 'bytes_captured', '3': 7, '4': 1, '5': 4, '10': 'bytesCaptured'},
    {'1': 'capture_file', '3': 8, '4': 1, '5': 9, '10': 'captureFile'},
  ],
};

/// Descriptor for `Session`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sessionDescriptor = $convert.base64Decode(
    'CgdTZXNzaW9uEg4KAmlkGAEgASgJUgJpZBISCgRuYW1lGAIgASgJUgRuYW1lEisKEnN0YXJ0ZW'
    'RfYXRfdW5peF9tcxgDIAEoA1IPc3RhcnRlZEF0VW5peE1zEicKEGVuZGVkX2F0X3VuaXhfbXMY'
    'BCABKANSDWVuZGVkQXRVbml4TXMSKgoFc3RhdGUYBSABKA4yFC5odGsudjEuU2Vzc2lvblN0YX'
    'RlUgVzdGF0ZRIjCg1yZXF1ZXN0X2NvdW50GAYgASgEUgxyZXF1ZXN0Q291bnQSJQoOYnl0ZXNf'
    'Y2FwdHVyZWQYByABKARSDWJ5dGVzQ2FwdHVyZWQSIQoMY2FwdHVyZV9maWxlGAggASgJUgtjYX'
    'B0dXJlRmlsZQ==');

@$core.Deprecated('Use captureEventDescriptor instead')
const CaptureEvent$json = {
  '1': 'CaptureEvent',
  '2': [
    {'1': 'session_id', '3': 1, '4': 1, '5': 9, '10': 'sessionId'},
    {'1': 'sequence', '3': 2, '4': 1, '5': 4, '10': 'sequence'},
    {
      '1': 'started',
      '3': 10,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.ExchangeStarted',
      '9': 0,
      '10': 'started'
    },
    {
      '1': 'headers',
      '3': 11,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.ExchangeHeaders',
      '9': 0,
      '10': 'headers'
    },
    {
      '1': 'body',
      '3': 12,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.BodyAvailable',
      '9': 0,
      '10': 'body'
    },
    {
      '1': 'completed',
      '3': 13,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.ExchangeCompleted',
      '9': 0,
      '10': 'completed'
    },
    {
      '1': 'failed',
      '3': 14,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.ExchangeFailed',
      '9': 0,
      '10': 'failed'
    },
    {
      '1': 'stats',
      '3': 15,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.CaptureStats',
      '9': 0,
      '10': 'stats'
    },
    {
      '1': 'sse',
      '3': 16,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.SseEvent',
      '9': 0,
      '10': 'sse'
    },
  ],
  '8': [
    {'1': 'event'},
  ],
};

/// Descriptor for `CaptureEvent`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List captureEventDescriptor = $convert.base64Decode(
    'CgxDYXB0dXJlRXZlbnQSHQoKc2Vzc2lvbl9pZBgBIAEoCVIJc2Vzc2lvbklkEhoKCHNlcXVlbm'
    'NlGAIgASgEUghzZXF1ZW5jZRIzCgdzdGFydGVkGAogASgLMhcuaHRrLnYxLkV4Y2hhbmdlU3Rh'
    'cnRlZEgAUgdzdGFydGVkEjMKB2hlYWRlcnMYCyABKAsyFy5odGsudjEuRXhjaGFuZ2VIZWFkZX'
    'JzSABSB2hlYWRlcnMSKwoEYm9keRgMIAEoCzIVLmh0ay52MS5Cb2R5QXZhaWxhYmxlSABSBGJv'
    'ZHkSOQoJY29tcGxldGVkGA0gASgLMhkuaHRrLnYxLkV4Y2hhbmdlQ29tcGxldGVkSABSCWNvbX'
    'BsZXRlZBIwCgZmYWlsZWQYDiABKAsyFi5odGsudjEuRXhjaGFuZ2VGYWlsZWRIAFIGZmFpbGVk'
    'EiwKBXN0YXRzGA8gASgLMhQuaHRrLnYxLkNhcHR1cmVTdGF0c0gAUgVzdGF0cxIkCgNzc2UYEC'
    'ABKAsyEC5odGsudjEuU3NlRXZlbnRIAFIDc3NlQgcKBWV2ZW50');

@$core.Deprecated('Use exchangeStartedDescriptor instead')
const ExchangeStarted$json = {
  '1': 'ExchangeStarted',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {
      '1': 'started_at_unix_ms',
      '3': 2,
      '4': 1,
      '5': 3,
      '10': 'startedAtUnixMs'
    },
    {'1': 'method', '3': 3, '4': 1, '5': 9, '10': 'method'},
    {'1': 'url', '3': 4, '4': 1, '5': 9, '10': 'url'},
    {'1': 'http_version', '3': 5, '4': 1, '5': 9, '10': 'httpVersion'},
    {'1': 'tls', '3': 6, '4': 1, '5': 8, '10': 'tls'},
    {'1': 'client_address', '3': 7, '4': 1, '5': 9, '10': 'clientAddress'},
    {
      '1': 'parent_exchange_id',
      '3': 8,
      '4': 1,
      '5': 9,
      '10': 'parentExchangeId'
    },
  ],
};

/// Descriptor for `ExchangeStarted`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List exchangeStartedDescriptor = $convert.base64Decode(
    'Cg9FeGNoYW5nZVN0YXJ0ZWQSHwoLZXhjaGFuZ2VfaWQYASABKAlSCmV4Y2hhbmdlSWQSKwoSc3'
    'RhcnRlZF9hdF91bml4X21zGAIgASgDUg9zdGFydGVkQXRVbml4TXMSFgoGbWV0aG9kGAMgASgJ'
    'UgZtZXRob2QSEAoDdXJsGAQgASgJUgN1cmwSIQoMaHR0cF92ZXJzaW9uGAUgASgJUgtodHRwVm'
    'Vyc2lvbhIQCgN0bHMYBiABKAhSA3RscxIlCg5jbGllbnRfYWRkcmVzcxgHIAEoCVINY2xpZW50'
    'QWRkcmVzcxIsChJwYXJlbnRfZXhjaGFuZ2VfaWQYCCABKAlSEHBhcmVudEV4Y2hhbmdlSWQ=');

@$core.Deprecated('Use exchangeHeadersDescriptor instead')
const ExchangeHeaders$json = {
  '1': 'ExchangeHeaders',
  '2': [
    {
      '1': 'request_headers',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'requestHeaders'
    },
    {
      '1': 'response_headers',
      '3': 2,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'responseHeaders'
    },
    {'1': 'status_code', '3': 3, '4': 1, '5': 13, '10': 'statusCode'},
    {'1': 'exchange_id', '3': 4, '4': 1, '5': 9, '10': 'exchangeId'},
  ],
};

/// Descriptor for `ExchangeHeaders`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List exchangeHeadersDescriptor = $convert.base64Decode(
    'Cg9FeGNoYW5nZUhlYWRlcnMSNwoPcmVxdWVzdF9oZWFkZXJzGAEgAygLMg4uaHRrLnYxLkhlYW'
    'RlclIOcmVxdWVzdEhlYWRlcnMSOQoQcmVzcG9uc2VfaGVhZGVycxgCIAMoCzIOLmh0ay52MS5I'
    'ZWFkZXJSD3Jlc3BvbnNlSGVhZGVycxIfCgtzdGF0dXNfY29kZRgDIAEoDVIKc3RhdHVzQ29kZR'
    'IfCgtleGNoYW5nZV9pZBgEIAEoCVIKZXhjaGFuZ2VJZA==');

@$core.Deprecated('Use headerDescriptor instead')
const Header$json = {
  '1': 'Header',
  '2': [
    {'1': 'name', '3': 1, '4': 1, '5': 9, '10': 'name'},
    {'1': 'value', '3': 2, '4': 1, '5': 9, '10': 'value'},
    {'1': 'sensitive', '3': 3, '4': 1, '5': 8, '10': 'sensitive'},
  ],
};

/// Descriptor for `Header`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List headerDescriptor = $convert.base64Decode(
    'CgZIZWFkZXISEgoEbmFtZRgBIAEoCVIEbmFtZRIUCgV2YWx1ZRgCIAEoCVIFdmFsdWUSHAoJc2'
    'Vuc2l0aXZlGAMgASgIUglzZW5zaXRpdmU=');

@$core.Deprecated('Use bodyAvailableDescriptor instead')
const BodyAvailable$json = {
  '1': 'BodyAvailable',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {
      '1': 'kind',
      '3': 2,
      '4': 1,
      '5': 14,
      '6': '.htk.v1.BodyKind',
      '10': 'kind'
    },
    {
      '1': 'blob',
      '3': 3,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.BlobRef',
      '10': 'blob'
    },
    {'1': 'encoded_bytes', '3': 4, '4': 1, '5': 3, '10': 'encodedBytes'},
    {'1': 'decoded_bytes', '3': 5, '4': 1, '5': 3, '10': 'decodedBytes'},
    {'1': 'content_type', '3': 6, '4': 1, '5': 9, '10': 'contentType'},
    {'1': 'content_encoding', '3': 7, '4': 1, '5': 9, '10': 'contentEncoding'},
    {'1': 'truncated', '3': 8, '4': 1, '5': 8, '10': 'truncated'},
  ],
};

/// Descriptor for `BodyAvailable`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List bodyAvailableDescriptor = $convert.base64Decode(
    'Cg1Cb2R5QXZhaWxhYmxlEh8KC2V4Y2hhbmdlX2lkGAEgASgJUgpleGNoYW5nZUlkEiQKBGtpbm'
    'QYAiABKA4yEC5odGsudjEuQm9keUtpbmRSBGtpbmQSIwoEYmxvYhgDIAEoCzIPLmh0ay52MS5C'
    'bG9iUmVmUgRibG9iEiMKDWVuY29kZWRfYnl0ZXMYBCABKANSDGVuY29kZWRCeXRlcxIjCg1kZW'
    'NvZGVkX2J5dGVzGAUgASgDUgxkZWNvZGVkQnl0ZXMSIQoMY29udGVudF90eXBlGAYgASgJUgtj'
    'b250ZW50VHlwZRIpChBjb250ZW50X2VuY29kaW5nGAcgASgJUg9jb250ZW50RW5jb2RpbmcSHA'
    'oJdHJ1bmNhdGVkGAggASgIUgl0cnVuY2F0ZWQ=');

@$core.Deprecated('Use exchangeCompletedDescriptor instead')
const ExchangeCompleted$json = {
  '1': 'ExchangeCompleted',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {'1': 'ended_at_unix_ms', '3': 2, '4': 1, '5': 3, '10': 'endedAtUnixMs'},
    {'1': 'status_code', '3': 3, '4': 1, '5': 13, '10': 'statusCode'},
    {
      '1': 'response_body_bytes',
      '3': 4,
      '4': 1,
      '5': 4,
      '10': 'responseBodyBytes'
    },
    {
      '1': 'timing',
      '3': 5,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.Timing',
      '10': 'timing'
    },
    {
      '1': 'request_body',
      '3': 6,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.BlobRef',
      '10': 'requestBody'
    },
    {
      '1': 'response_body',
      '3': 7,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.BlobRef',
      '10': 'responseBody'
    },
    {
      '1': 'trailers',
      '3': 8,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'trailers'
    },
    {
      '1': 'request_trailers',
      '3': 9,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'requestTrailers'
    },
  ],
};

/// Descriptor for `ExchangeCompleted`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List exchangeCompletedDescriptor = $convert.base64Decode(
    'ChFFeGNoYW5nZUNvbXBsZXRlZBIfCgtleGNoYW5nZV9pZBgBIAEoCVIKZXhjaGFuZ2VJZBInCh'
    'BlbmRlZF9hdF91bml4X21zGAIgASgDUg1lbmRlZEF0VW5peE1zEh8KC3N0YXR1c19jb2RlGAMg'
    'ASgNUgpzdGF0dXNDb2RlEi4KE3Jlc3BvbnNlX2JvZHlfYnl0ZXMYBCABKARSEXJlc3BvbnNlQm'
    '9keUJ5dGVzEiYKBnRpbWluZxgFIAEoCzIOLmh0ay52MS5UaW1pbmdSBnRpbWluZxIyCgxyZXF1'
    'ZXN0X2JvZHkYBiABKAsyDy5odGsudjEuQmxvYlJlZlILcmVxdWVzdEJvZHkSNAoNcmVzcG9uc2'
    'VfYm9keRgHIAEoCzIPLmh0ay52MS5CbG9iUmVmUgxyZXNwb25zZUJvZHkSKgoIdHJhaWxlcnMY'
    'CCADKAsyDi5odGsudjEuSGVhZGVyUgh0cmFpbGVycxI5ChByZXF1ZXN0X3RyYWlsZXJzGAkgAy'
    'gLMg4uaHRrLnYxLkhlYWRlclIPcmVxdWVzdFRyYWlsZXJz');

@$core.Deprecated('Use timingDescriptor instead')
const Timing$json = {
  '1': 'Timing',
  '2': [
    {'1': 'dns_ms', '3': 1, '4': 1, '5': 13, '10': 'dnsMs'},
    {'1': 'connect_ms', '3': 2, '4': 1, '5': 13, '10': 'connectMs'},
    {'1': 'tls_ms', '3': 3, '4': 1, '5': 13, '10': 'tlsMs'},
    {'1': 'ttfb_ms', '3': 4, '4': 1, '5': 13, '10': 'ttfbMs'},
    {'1': 'download_ms', '3': 5, '4': 1, '5': 13, '10': 'downloadMs'},
  ],
};

/// Descriptor for `Timing`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List timingDescriptor = $convert.base64Decode(
    'CgZUaW1pbmcSFQoGZG5zX21zGAEgASgNUgVkbnNNcxIdCgpjb25uZWN0X21zGAIgASgNUgljb2'
    '5uZWN0TXMSFQoGdGxzX21zGAMgASgNUgV0bHNNcxIXCgd0dGZiX21zGAQgASgNUgZ0dGZiTXMS'
    'HwoLZG93bmxvYWRfbXMYBSABKA1SCmRvd25sb2FkTXM=');

@$core.Deprecated('Use exchangeFailedDescriptor instead')
const ExchangeFailed$json = {
  '1': 'ExchangeFailed',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {'1': 'code', '3': 2, '4': 1, '5': 9, '10': 'code'},
    {'1': 'message', '3': 3, '4': 1, '5': 9, '10': 'message'},
  ],
};

/// Descriptor for `ExchangeFailed`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List exchangeFailedDescriptor = $convert.base64Decode(
    'Cg5FeGNoYW5nZUZhaWxlZBIfCgtleGNoYW5nZV9pZBgBIAEoCVIKZXhjaGFuZ2VJZBISCgRjb2'
    'RlGAIgASgJUgRjb2RlEhgKB21lc3NhZ2UYAyABKAlSB21lc3NhZ2U=');

@$core.Deprecated('Use captureStatsDescriptor instead')
const CaptureStats$json = {
  '1': 'CaptureStats',
  '2': [
    {'1': 'total_requests', '3': 1, '4': 1, '5': 4, '10': 'totalRequests'},
    {'1': 'total_bytes', '3': 2, '4': 1, '5': 4, '10': 'totalBytes'},
    {
      '1': 'active_connections',
      '3': 3,
      '4': 1,
      '5': 13,
      '10': 'activeConnections'
    },
    {'1': 'dropped_events', '3': 4, '4': 1, '5': 13, '10': 'droppedEvents'},
  ],
};

/// Descriptor for `CaptureStats`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List captureStatsDescriptor = $convert.base64Decode(
    'CgxDYXB0dXJlU3RhdHMSJQoOdG90YWxfcmVxdWVzdHMYASABKARSDXRvdGFsUmVxdWVzdHMSHw'
    'oLdG90YWxfYnl0ZXMYAiABKARSCnRvdGFsQnl0ZXMSLQoSYWN0aXZlX2Nvbm5lY3Rpb25zGAMg'
    'ASgNUhFhY3RpdmVDb25uZWN0aW9ucxIlCg5kcm9wcGVkX2V2ZW50cxgEIAEoDVINZHJvcHBlZE'
    'V2ZW50cw==');

@$core.Deprecated('Use blobRefDescriptor instead')
const BlobRef$json = {
  '1': 'BlobRef',
  '2': [
    {'1': 'blob_id', '3': 1, '4': 1, '5': 9, '10': 'blobId'},
    {'1': 'size', '3': 2, '4': 1, '5': 4, '10': 'size'},
    {'1': 'compression', '3': 3, '4': 1, '5': 9, '10': 'compression'},
  ],
};

/// Descriptor for `BlobRef`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List blobRefDescriptor = $convert.base64Decode(
    'CgdCbG9iUmVmEhcKB2Jsb2JfaWQYASABKAlSBmJsb2JJZBISCgRzaXplGAIgASgEUgRzaXplEi'
    'AKC2NvbXByZXNzaW9uGAMgASgJUgtjb21wcmVzc2lvbg==');

@$core.Deprecated('Use blobChunkDescriptor instead')
const BlobChunk$json = {
  '1': 'BlobChunk',
  '2': [
    {'1': 'blob_id', '3': 1, '4': 1, '5': 9, '10': 'blobId'},
    {'1': 'offset', '3': 2, '4': 1, '5': 4, '10': 'offset'},
    {'1': 'data', '3': 3, '4': 1, '5': 12, '10': 'data'},
    {'1': 'last', '3': 4, '4': 1, '5': 8, '10': 'last'},
  ],
};

/// Descriptor for `BlobChunk`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List blobChunkDescriptor = $convert.base64Decode(
    'CglCbG9iQ2h1bmsSFwoHYmxvYl9pZBgBIAEoCVIGYmxvYklkEhYKBm9mZnNldBgCIAEoBFIGb2'
    'Zmc2V0EhIKBGRhdGEYAyABKAxSBGRhdGESEgoEbGFzdBgEIAEoCFIEbGFzdA==');

@$core.Deprecated('Use startSessionRequestDescriptor instead')
const StartSessionRequest$json = {
  '1': 'StartSessionRequest',
  '2': [
    {'1': 'name', '3': 1, '4': 1, '5': 9, '10': 'name'},
    {
      '1': 'retention',
      '3': 2,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.RetentionPolicy',
      '10': 'retention'
    },
  ],
};

/// Descriptor for `StartSessionRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List startSessionRequestDescriptor = $convert.base64Decode(
    'ChNTdGFydFNlc3Npb25SZXF1ZXN0EhIKBG5hbWUYASABKAlSBG5hbWUSNQoJcmV0ZW50aW9uGA'
    'IgASgLMhcuaHRrLnYxLlJldGVudGlvblBvbGljeVIJcmV0ZW50aW9u');

@$core.Deprecated('Use stopSessionRequestDescriptor instead')
const StopSessionRequest$json = {
  '1': 'StopSessionRequest',
  '2': [
    {'1': 'session_id', '3': 1, '4': 1, '5': 9, '10': 'sessionId'},
  ],
};

/// Descriptor for `StopSessionRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List stopSessionRequestDescriptor =
    $convert.base64Decode(
        'ChJTdG9wU2Vzc2lvblJlcXVlc3QSHQoKc2Vzc2lvbl9pZBgBIAEoCVIJc2Vzc2lvbklk');

@$core.Deprecated('Use sessionControlRequestDescriptor instead')
const SessionControlRequest$json = {
  '1': 'SessionControlRequest',
  '2': [
    {'1': 'session_id', '3': 1, '4': 1, '5': 9, '10': 'sessionId'},
  ],
};

/// Descriptor for `SessionControlRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sessionControlRequestDescriptor = $convert.base64Decode(
    'ChVTZXNzaW9uQ29udHJvbFJlcXVlc3QSHQoKc2Vzc2lvbl9pZBgBIAEoCVIJc2Vzc2lvbklk');

@$core.Deprecated('Use listSessionsRequestDescriptor instead')
const ListSessionsRequest$json = {
  '1': 'ListSessionsRequest',
  '2': [
    {'1': 'limit', '3': 1, '4': 1, '5': 13, '10': 'limit'},
  ],
};

/// Descriptor for `ListSessionsRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List listSessionsRequestDescriptor =
    $convert.base64Decode(
        'ChNMaXN0U2Vzc2lvbnNSZXF1ZXN0EhQKBWxpbWl0GAEgASgNUgVsaW1pdA==');

@$core.Deprecated('Use listSessionsResponseDescriptor instead')
const ListSessionsResponse$json = {
  '1': 'ListSessionsResponse',
  '2': [
    {
      '1': 'sessions',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Session',
      '10': 'sessions'
    },
  ],
};

/// Descriptor for `ListSessionsResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List listSessionsResponseDescriptor = $convert.base64Decode(
    'ChRMaXN0U2Vzc2lvbnNSZXNwb25zZRIrCghzZXNzaW9ucxgBIAMoCzIPLmh0ay52MS5TZXNzaW'
    '9uUghzZXNzaW9ucw==');

@$core.Deprecated('Use sessionExchangesRequestDescriptor instead')
const SessionExchangesRequest$json = {
  '1': 'SessionExchangesRequest',
  '2': [
    {'1': 'session_id', '3': 1, '4': 1, '5': 9, '10': 'sessionId'},
    {'1': 'limit', '3': 2, '4': 1, '5': 13, '10': 'limit'},
    {'1': 'offset', '3': 3, '4': 1, '5': 13, '10': 'offset'},
  ],
};

/// Descriptor for `SessionExchangesRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sessionExchangesRequestDescriptor =
    $convert.base64Decode(
        'ChdTZXNzaW9uRXhjaGFuZ2VzUmVxdWVzdBIdCgpzZXNzaW9uX2lkGAEgASgJUglzZXNzaW9uSW'
        'QSFAoFbGltaXQYAiABKA1SBWxpbWl0EhYKBm9mZnNldBgDIAEoDVIGb2Zmc2V0');

@$core.Deprecated('Use sessionExchangesResponseDescriptor instead')
const SessionExchangesResponse$json = {
  '1': 'SessionExchangesResponse',
  '2': [
    {
      '1': 'exchanges',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.StoredExchange',
      '10': 'exchanges'
    },
    {'1': 'total', '3': 2, '4': 1, '5': 4, '10': 'total'},
  ],
};

/// Descriptor for `SessionExchangesResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sessionExchangesResponseDescriptor =
    $convert.base64Decode(
        'ChhTZXNzaW9uRXhjaGFuZ2VzUmVzcG9uc2USNAoJZXhjaGFuZ2VzGAEgAygLMhYuaHRrLnYxLl'
        'N0b3JlZEV4Y2hhbmdlUglleGNoYW5nZXMSFAoFdG90YWwYAiABKARSBXRvdGFs');

@$core.Deprecated('Use searchExchangesRequestDescriptor instead')
const SearchExchangesRequest$json = {
  '1': 'SearchExchangesRequest',
  '2': [
    {'1': 'query', '3': 1, '4': 1, '5': 9, '10': 'query'},
    {'1': 'session_id', '3': 2, '4': 1, '5': 9, '10': 'sessionId'},
    {'1': 'limit', '3': 3, '4': 1, '5': 13, '10': 'limit'},
    {'1': 'method', '3': 4, '4': 1, '5': 9, '10': 'method'},
    {'1': 'status_class', '3': 5, '4': 1, '5': 13, '10': 'statusClass'},
    {'1': 'host_contains', '3': 6, '4': 1, '5': 9, '10': 'hostContains'},
    {'1': 'protocol', '3': 7, '4': 1, '5': 9, '10': 'protocol'},
    {'1': 'offset', '3': 8, '4': 1, '5': 13, '10': 'offset'},
  ],
};

/// Descriptor for `SearchExchangesRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List searchExchangesRequestDescriptor = $convert.base64Decode(
    'ChZTZWFyY2hFeGNoYW5nZXNSZXF1ZXN0EhQKBXF1ZXJ5GAEgASgJUgVxdWVyeRIdCgpzZXNzaW'
    '9uX2lkGAIgASgJUglzZXNzaW9uSWQSFAoFbGltaXQYAyABKA1SBWxpbWl0EhYKBm1ldGhvZBgE'
    'IAEoCVIGbWV0aG9kEiEKDHN0YXR1c19jbGFzcxgFIAEoDVILc3RhdHVzQ2xhc3MSIwoNaG9zdF'
    '9jb250YWlucxgGIAEoCVIMaG9zdENvbnRhaW5zEhoKCHByb3RvY29sGAcgASgJUghwcm90b2Nv'
    'bBIWCgZvZmZzZXQYCCABKA1SBm9mZnNldA==');

@$core.Deprecated('Use searchExchangesResponseDescriptor instead')
const SearchExchangesResponse$json = {
  '1': 'SearchExchangesResponse',
  '2': [
    {
      '1': 'exchanges',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.StoredExchange',
      '10': 'exchanges'
    },
    {'1': 'total', '3': 2, '4': 1, '5': 4, '10': 'total'},
  ],
};

/// Descriptor for `SearchExchangesResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List searchExchangesResponseDescriptor =
    $convert.base64Decode(
        'ChdTZWFyY2hFeGNoYW5nZXNSZXNwb25zZRI0CglleGNoYW5nZXMYASADKAsyFi5odGsudjEuU3'
        'RvcmVkRXhjaGFuZ2VSCWV4Y2hhbmdlcxIUCgV0b3RhbBgCIAEoBFIFdG90YWw=');

@$core.Deprecated('Use getRulesRequestDescriptor instead')
const GetRulesRequest$json = {
  '1': 'GetRulesRequest',
};

/// Descriptor for `GetRulesRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List getRulesRequestDescriptor =
    $convert.base64Decode('Cg9HZXRSdWxlc1JlcXVlc3Q=');

@$core.Deprecated('Use setRulesRequestDescriptor instead')
const SetRulesRequest$json = {
  '1': 'SetRulesRequest',
  '2': [
    {'1': 'json', '3': 1, '4': 1, '5': 9, '10': 'json'},
  ],
};

/// Descriptor for `SetRulesRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List setRulesRequestDescriptor = $convert
    .base64Decode('Cg9TZXRSdWxlc1JlcXVlc3QSEgoEanNvbhgBIAEoCVIEanNvbg==');

@$core.Deprecated('Use rulesDocumentDescriptor instead')
const RulesDocument$json = {
  '1': 'RulesDocument',
  '2': [
    {'1': 'json', '3': 1, '4': 1, '5': 9, '10': 'json'},
  ],
};

/// Descriptor for `RulesDocument`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List rulesDocumentDescriptor =
    $convert.base64Decode('Cg1SdWxlc0RvY3VtZW50EhIKBGpzb24YASABKAlSBGpzb24=');

@$core.Deprecated('Use getSettingsRequestDescriptor instead')
const GetSettingsRequest$json = {
  '1': 'GetSettingsRequest',
};

/// Descriptor for `GetSettingsRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List getSettingsRequestDescriptor =
    $convert.base64Decode('ChJHZXRTZXR0aW5nc1JlcXVlc3Q=');

@$core.Deprecated('Use setSettingsRequestDescriptor instead')
const SetSettingsRequest$json = {
  '1': 'SetSettingsRequest',
  '2': [
    {'1': 'json', '3': 1, '4': 1, '5': 9, '10': 'json'},
  ],
};

/// Descriptor for `SetSettingsRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List setSettingsRequestDescriptor = $convert
    .base64Decode('ChJTZXRTZXR0aW5nc1JlcXVlc3QSEgoEanNvbhgBIAEoCVIEanNvbg==');

@$core.Deprecated('Use settingsDocumentDescriptor instead')
const SettingsDocument$json = {
  '1': 'SettingsDocument',
  '2': [
    {'1': 'json', '3': 1, '4': 1, '5': 9, '10': 'json'},
  ],
};

/// Descriptor for `SettingsDocument`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List settingsDocumentDescriptor = $convert
    .base64Decode('ChBTZXR0aW5nc0RvY3VtZW50EhIKBGpzb24YASABKAlSBGpzb24=');

@$core.Deprecated('Use pausedRequestDescriptor instead')
const PausedRequest$json = {
  '1': 'PausedRequest',
  '2': [
    {'1': 'id', '3': 1, '4': 1, '5': 9, '10': 'id'},
    {'1': 'method', '3': 2, '4': 1, '5': 9, '10': 'method'},
    {'1': 'url', '3': 3, '4': 1, '5': 9, '10': 'url'},
    {
      '1': 'headers',
      '3': 4,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'headers'
    },
    {'1': 'body', '3': 5, '4': 1, '5': 12, '10': 'body'},
    {'1': 'body_bytes', '3': 6, '4': 1, '5': 4, '10': 'bodyBytes'},
    {'1': 'body_truncated', '3': 7, '4': 1, '5': 8, '10': 'bodyTruncated'},
    {'1': 'rule_name', '3': 8, '4': 1, '5': 9, '10': 'ruleName'},
    {'1': 'paused_at_unix_ms', '3': 9, '4': 1, '5': 3, '10': 'pausedAtUnixMs'},
    {
      '1': 'direction',
      '3': 10,
      '4': 1,
      '5': 14,
      '6': '.htk.v1.PauseDirection',
      '10': 'direction'
    },
    {'1': 'status', '3': 11, '4': 1, '5': 13, '10': 'status'},
    {'1': 'body_limit_bytes', '3': 12, '4': 1, '5': 4, '10': 'bodyLimitBytes'},
  ],
};

/// Descriptor for `PausedRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List pausedRequestDescriptor = $convert.base64Decode(
    'Cg1QYXVzZWRSZXF1ZXN0Eg4KAmlkGAEgASgJUgJpZBIWCgZtZXRob2QYAiABKAlSBm1ldGhvZB'
    'IQCgN1cmwYAyABKAlSA3VybBIoCgdoZWFkZXJzGAQgAygLMg4uaHRrLnYxLkhlYWRlclIHaGVh'
    'ZGVycxISCgRib2R5GAUgASgMUgRib2R5Eh0KCmJvZHlfYnl0ZXMYBiABKARSCWJvZHlCeXRlcx'
    'IlCg5ib2R5X3RydW5jYXRlZBgHIAEoCFINYm9keVRydW5jYXRlZBIbCglydWxlX25hbWUYCCAB'
    'KAlSCHJ1bGVOYW1lEikKEXBhdXNlZF9hdF91bml4X21zGAkgASgDUg5wYXVzZWRBdFVuaXhNcx'
    'I0CglkaXJlY3Rpb24YCiABKA4yFi5odGsudjEuUGF1c2VEaXJlY3Rpb25SCWRpcmVjdGlvbhIW'
    'CgZzdGF0dXMYCyABKA1SBnN0YXR1cxIoChBib2R5X2xpbWl0X2J5dGVzGAwgASgEUg5ib2R5TG'
    'ltaXRCeXRlcw==');

@$core.Deprecated('Use listPausedRequestDescriptor instead')
const ListPausedRequest$json = {
  '1': 'ListPausedRequest',
};

/// Descriptor for `ListPausedRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List listPausedRequestDescriptor =
    $convert.base64Decode('ChFMaXN0UGF1c2VkUmVxdWVzdA==');

@$core.Deprecated('Use listPausedResponseDescriptor instead')
const ListPausedResponse$json = {
  '1': 'ListPausedResponse',
  '2': [
    {
      '1': 'requests',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.PausedRequest',
      '10': 'requests'
    },
  ],
};

/// Descriptor for `ListPausedResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List listPausedResponseDescriptor = $convert.base64Decode(
    'ChJMaXN0UGF1c2VkUmVzcG9uc2USMQoIcmVxdWVzdHMYASADKAsyFS5odGsudjEuUGF1c2VkUm'
    'VxdWVzdFIIcmVxdWVzdHM=');

@$core.Deprecated('Use resolvePausedRequestDescriptor instead')
const ResolvePausedRequest$json = {
  '1': 'ResolvePausedRequest',
  '2': [
    {'1': 'id', '3': 1, '4': 1, '5': 9, '10': 'id'},
    {
      '1': 'action',
      '3': 2,
      '4': 1,
      '5': 14,
      '6': '.htk.v1.PauseAction',
      '10': 'action'
    },
    {
      '1': 'override_headers',
      '3': 3,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'overrideHeaders'
    },
    {
      '1': 'override_body',
      '3': 4,
      '4': 1,
      '5': 12,
      '9': 0,
      '10': 'overrideBody',
      '17': true
    },
    {
      '1': 'override_status',
      '3': 5,
      '4': 1,
      '5': 13,
      '9': 1,
      '10': 'overrideStatus',
      '17': true
    },
  ],
  '8': [
    {'1': '_override_body'},
    {'1': '_override_status'},
  ],
};

/// Descriptor for `ResolvePausedRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List resolvePausedRequestDescriptor = $convert.base64Decode(
    'ChRSZXNvbHZlUGF1c2VkUmVxdWVzdBIOCgJpZBgBIAEoCVICaWQSKwoGYWN0aW9uGAIgASgOMh'
    'MuaHRrLnYxLlBhdXNlQWN0aW9uUgZhY3Rpb24SOQoQb3ZlcnJpZGVfaGVhZGVycxgDIAMoCzIO'
    'Lmh0ay52MS5IZWFkZXJSD292ZXJyaWRlSGVhZGVycxIoCg1vdmVycmlkZV9ib2R5GAQgASgMSA'
    'BSDG92ZXJyaWRlQm9keYgBARIsCg9vdmVycmlkZV9zdGF0dXMYBSABKA1IAVIOb3ZlcnJpZGVT'
    'dGF0dXOIAQFCEAoOX292ZXJyaWRlX2JvZHlCEgoQX292ZXJyaWRlX3N0YXR1cw==');

@$core.Deprecated('Use webSocketFramesRequestDescriptor instead')
const WebSocketFramesRequest$json = {
  '1': 'WebSocketFramesRequest',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {'1': 'limit', '3': 2, '4': 1, '5': 13, '10': 'limit'},
    {'1': 'query', '3': 3, '4': 1, '5': 9, '10': 'query'},
  ],
};

/// Descriptor for `WebSocketFramesRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List webSocketFramesRequestDescriptor =
    $convert.base64Decode(
        'ChZXZWJTb2NrZXRGcmFtZXNSZXF1ZXN0Eh8KC2V4Y2hhbmdlX2lkGAEgASgJUgpleGNoYW5nZU'
        'lkEhQKBWxpbWl0GAIgASgNUgVsaW1pdBIUCgVxdWVyeRgDIAEoCVIFcXVlcnk=');

@$core.Deprecated('Use webSocketFrameDescriptor instead')
const WebSocketFrame$json = {
  '1': 'WebSocketFrame',
  '2': [
    {'1': 'sequence', '3': 1, '4': 1, '5': 4, '10': 'sequence'},
    {'1': 'client_to_server', '3': 2, '4': 1, '5': 8, '10': 'clientToServer'},
    {'1': 'opcode', '3': 3, '4': 1, '5': 13, '10': 'opcode'},
    {'1': 'length', '3': 4, '4': 1, '5': 4, '10': 'length'},
    {'1': 'timestamp_ms', '3': 5, '4': 1, '5': 3, '10': 'timestampMs'},
    {'1': 'preview', '3': 6, '4': 1, '5': 12, '10': 'preview'},
    {'1': 'truncated', '3': 7, '4': 1, '5': 8, '10': 'truncated'},
    {'1': 'payload_blob_id', '3': 8, '4': 1, '5': 9, '10': 'payloadBlobId'},
    {
      '1': 'payload_truncated',
      '3': 9,
      '4': 1,
      '5': 8,
      '10': 'payloadTruncated'
    },
    {'1': 'payload_size', '3': 10, '4': 1, '5': 4, '10': 'payloadSize'},
    {
      '1': 'message_first_sequence',
      '3': 11,
      '4': 1,
      '5': 4,
      '10': 'messageFirstSequence'
    },
    {'1': 'message_bytes', '3': 12, '4': 1, '5': 4, '10': 'messageBytes'},
    {'1': 'reassembled', '3': 13, '4': 1, '5': 8, '10': 'reassembled'},
    {
      '1': 'payload_hex_truncated',
      '3': 14,
      '4': 1,
      '5': 8,
      '10': 'payloadHexTruncated'
    },
    {'1': 'injected', '3': 15, '4': 1, '5': 8, '10': 'injected'},
  ],
};

/// Descriptor for `WebSocketFrame`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List webSocketFrameDescriptor = $convert.base64Decode(
    'Cg5XZWJTb2NrZXRGcmFtZRIaCghzZXF1ZW5jZRgBIAEoBFIIc2VxdWVuY2USKAoQY2xpZW50X3'
    'RvX3NlcnZlchgCIAEoCFIOY2xpZW50VG9TZXJ2ZXISFgoGb3Bjb2RlGAMgASgNUgZvcGNvZGUS'
    'FgoGbGVuZ3RoGAQgASgEUgZsZW5ndGgSIQoMdGltZXN0YW1wX21zGAUgASgDUgt0aW1lc3RhbX'
    'BNcxIYCgdwcmV2aWV3GAYgASgMUgdwcmV2aWV3EhwKCXRydW5jYXRlZBgHIAEoCFIJdHJ1bmNh'
    'dGVkEiYKD3BheWxvYWRfYmxvYl9pZBgIIAEoCVINcGF5bG9hZEJsb2JJZBIrChFwYXlsb2FkX3'
    'RydW5jYXRlZBgJIAEoCFIQcGF5bG9hZFRydW5jYXRlZBIhCgxwYXlsb2FkX3NpemUYCiABKARS'
    'C3BheWxvYWRTaXplEjQKFm1lc3NhZ2VfZmlyc3Rfc2VxdWVuY2UYCyABKARSFG1lc3NhZ2VGaX'
    'JzdFNlcXVlbmNlEiMKDW1lc3NhZ2VfYnl0ZXMYDCABKARSDG1lc3NhZ2VCeXRlcxIgCgtyZWFz'
    'c2VtYmxlZBgNIAEoCFILcmVhc3NlbWJsZWQSMgoVcGF5bG9hZF9oZXhfdHJ1bmNhdGVkGA4gAS'
    'gIUhNwYXlsb2FkSGV4VHJ1bmNhdGVkEhoKCGluamVjdGVkGA8gASgIUghpbmplY3RlZA==');

@$core.Deprecated('Use webSocketFramesResponseDescriptor instead')
const WebSocketFramesResponse$json = {
  '1': 'WebSocketFramesResponse',
  '2': [
    {
      '1': 'frames',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.WebSocketFrame',
      '10': 'frames'
    },
    {'1': 'matched', '3': 2, '4': 1, '5': 4, '10': 'matched'},
    {'1': 'total', '3': 3, '4': 1, '5': 4, '10': 'total'},
    {'1': 'live', '3': 4, '4': 1, '5': 8, '10': 'live'},
    {
      '1': 'max_frame_payload_bytes',
      '3': 5,
      '4': 1,
      '5': 13,
      '10': 'maxFramePayloadBytes'
    },
  ],
};

/// Descriptor for `WebSocketFramesResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List webSocketFramesResponseDescriptor = $convert.base64Decode(
    'ChdXZWJTb2NrZXRGcmFtZXNSZXNwb25zZRIuCgZmcmFtZXMYASADKAsyFi5odGsudjEuV2ViU2'
    '9ja2V0RnJhbWVSBmZyYW1lcxIYCgdtYXRjaGVkGAIgASgEUgdtYXRjaGVkEhQKBXRvdGFsGAMg'
    'ASgEUgV0b3RhbBISCgRsaXZlGAQgASgIUgRsaXZlEjUKF21heF9mcmFtZV9wYXlsb2FkX2J5dG'
    'VzGAUgASgNUhRtYXhGcmFtZVBheWxvYWRCeXRlcw==');

@$core.Deprecated('Use sendWebSocketFrameRequestDescriptor instead')
const SendWebSocketFrameRequest$json = {
  '1': 'SendWebSocketFrameRequest',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {
      '1': 'direction',
      '3': 2,
      '4': 1,
      '5': 14,
      '6': '.htk.v1.WebSocketDirection',
      '10': 'direction'
    },
    {'1': 'opcode', '3': 3, '4': 1, '5': 13, '10': 'opcode'},
    {'1': 'payload', '3': 4, '4': 1, '5': 12, '10': 'payload'},
    {'1': 'fin', '3': 5, '4': 1, '5': 8, '10': 'fin'},
    {'1': 'masked', '3': 6, '4': 1, '5': 8, '10': 'masked'},
  ],
};

/// Descriptor for `SendWebSocketFrameRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sendWebSocketFrameRequestDescriptor = $convert.base64Decode(
    'ChlTZW5kV2ViU29ja2V0RnJhbWVSZXF1ZXN0Eh8KC2V4Y2hhbmdlX2lkGAEgASgJUgpleGNoYW'
    '5nZUlkEjgKCWRpcmVjdGlvbhgCIAEoDjIaLmh0ay52MS5XZWJTb2NrZXREaXJlY3Rpb25SCWRp'
    'cmVjdGlvbhIWCgZvcGNvZGUYAyABKA1SBm9wY29kZRIYCgdwYXlsb2FkGAQgASgMUgdwYXlsb2'
    'FkEhAKA2ZpbhgFIAEoCFIDZmluEhYKBm1hc2tlZBgGIAEoCFIGbWFza2Vk');

@$core.Deprecated('Use sendWebSocketFrameResponseDescriptor instead')
const SendWebSocketFrameResponse$json = {
  '1': 'SendWebSocketFrameResponse',
  '2': [
    {
      '1': 'frame',
      '3': 1,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.WebSocketFrame',
      '10': 'frame'
    },
  ],
};

/// Descriptor for `SendWebSocketFrameResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sendWebSocketFrameResponseDescriptor =
    $convert.base64Decode(
        'ChpTZW5kV2ViU29ja2V0RnJhbWVSZXNwb25zZRIsCgVmcmFtZRgBIAEoCzIWLmh0ay52MS5XZW'
        'JTb2NrZXRGcmFtZVIFZnJhbWU=');

@$core.Deprecated('Use webSocketFrameSpecDescriptor instead')
const WebSocketFrameSpec$json = {
  '1': 'WebSocketFrameSpec',
  '2': [
    {'1': 'opcode', '3': 1, '4': 1, '5': 13, '10': 'opcode'},
    {'1': 'payload', '3': 2, '4': 1, '5': 12, '10': 'payload'},
    {'1': 'fin', '3': 3, '4': 1, '5': 8, '10': 'fin'},
  ],
};

/// Descriptor for `WebSocketFrameSpec`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List webSocketFrameSpecDescriptor = $convert.base64Decode(
    'ChJXZWJTb2NrZXRGcmFtZVNwZWMSFgoGb3Bjb2RlGAEgASgNUgZvcGNvZGUSGAoHcGF5bG9hZB'
    'gCIAEoDFIHcGF5bG9hZBIQCgNmaW4YAyABKAhSA2Zpbg==');

@$core.Deprecated('Use sendWebSocketFramesRequestDescriptor instead')
const SendWebSocketFramesRequest$json = {
  '1': 'SendWebSocketFramesRequest',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {
      '1': 'direction',
      '3': 2,
      '4': 1,
      '5': 14,
      '6': '.htk.v1.WebSocketDirection',
      '10': 'direction'
    },
    {
      '1': 'frames',
      '3': 3,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.WebSocketFrameSpec',
      '10': 'frames'
    },
  ],
};

/// Descriptor for `SendWebSocketFramesRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sendWebSocketFramesRequestDescriptor = $convert.base64Decode(
    'ChpTZW5kV2ViU29ja2V0RnJhbWVzUmVxdWVzdBIfCgtleGNoYW5nZV9pZBgBIAEoCVIKZXhjaG'
    'FuZ2VJZBI4CglkaXJlY3Rpb24YAiABKA4yGi5odGsudjEuV2ViU29ja2V0RGlyZWN0aW9uUglk'
    'aXJlY3Rpb24SMgoGZnJhbWVzGAMgAygLMhouaHRrLnYxLldlYlNvY2tldEZyYW1lU3BlY1IGZn'
    'JhbWVz');

@$core.Deprecated('Use sendWebSocketFramesResponseDescriptor instead')
const SendWebSocketFramesResponse$json = {
  '1': 'SendWebSocketFramesResponse',
  '2': [
    {
      '1': 'frames',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.WebSocketFrame',
      '10': 'frames'
    },
  ],
};

/// Descriptor for `SendWebSocketFramesResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sendWebSocketFramesResponseDescriptor =
    $convert.base64Decode(
        'ChtTZW5kV2ViU29ja2V0RnJhbWVzUmVzcG9uc2USLgoGZnJhbWVzGAEgAygLMhYuaHRrLnYxLl'
        'dlYlNvY2tldEZyYW1lUgZmcmFtZXM=');

@$core.Deprecated('Use sseEventDescriptor instead')
const SseEvent$json = {
  '1': 'SseEvent',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {'1': 'sequence', '3': 2, '4': 1, '5': 4, '10': 'sequence'},
    {'1': 'event', '3': 3, '4': 1, '5': 9, '10': 'event'},
    {'1': 'id', '3': 4, '4': 1, '5': 9, '10': 'id'},
    {'1': 'retry', '3': 5, '4': 1, '5': 4, '9': 0, '10': 'retry', '17': true},
    {'1': 'data_preview', '3': 6, '4': 1, '5': 12, '10': 'dataPreview'},
    {'1': 'data_blob_id', '3': 7, '4': 1, '5': 9, '10': 'dataBlobId'},
    {'1': 'data_size', '3': 8, '4': 1, '5': 4, '10': 'dataSize'},
    {'1': 'data_bytes', '3': 9, '4': 1, '5': 4, '10': 'dataBytes'},
    {'1': 'truncated', '3': 10, '4': 1, '5': 8, '10': 'truncated'},
    {'1': 'timestamp_ms', '3': 11, '4': 1, '5': 3, '10': 'timestampMs'},
    {'1': 'data', '3': 12, '4': 1, '5': 12, '10': 'data'},
  ],
  '8': [
    {'1': '_retry'},
  ],
};

/// Descriptor for `SseEvent`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sseEventDescriptor = $convert.base64Decode(
    'CghTc2VFdmVudBIfCgtleGNoYW5nZV9pZBgBIAEoCVIKZXhjaGFuZ2VJZBIaCghzZXF1ZW5jZR'
    'gCIAEoBFIIc2VxdWVuY2USFAoFZXZlbnQYAyABKAlSBWV2ZW50Eg4KAmlkGAQgASgJUgJpZBIZ'
    'CgVyZXRyeRgFIAEoBEgAUgVyZXRyeYgBARIhCgxkYXRhX3ByZXZpZXcYBiABKAxSC2RhdGFQcm'
    'V2aWV3EiAKDGRhdGFfYmxvYl9pZBgHIAEoCVIKZGF0YUJsb2JJZBIbCglkYXRhX3NpemUYCCAB'
    'KARSCGRhdGFTaXplEh0KCmRhdGFfYnl0ZXMYCSABKARSCWRhdGFCeXRlcxIcCgl0cnVuY2F0ZW'
    'QYCiABKAhSCXRydW5jYXRlZBIhCgx0aW1lc3RhbXBfbXMYCyABKANSC3RpbWVzdGFtcE1zEhIK'
    'BGRhdGEYDCABKAxSBGRhdGFCCAoGX3JldHJ5');

@$core.Deprecated('Use getSseEventsRequestDescriptor instead')
const GetSseEventsRequest$json = {
  '1': 'GetSseEventsRequest',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {'1': 'offset', '3': 2, '4': 1, '5': 13, '10': 'offset'},
    {'1': 'limit', '3': 3, '4': 1, '5': 13, '10': 'limit'},
  ],
};

/// Descriptor for `GetSseEventsRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List getSseEventsRequestDescriptor = $convert.base64Decode(
    'ChNHZXRTc2VFdmVudHNSZXF1ZXN0Eh8KC2V4Y2hhbmdlX2lkGAEgASgJUgpleGNoYW5nZUlkEh'
    'YKBm9mZnNldBgCIAEoDVIGb2Zmc2V0EhQKBWxpbWl0GAMgASgNUgVsaW1pdA==');

@$core.Deprecated('Use getSseEventsResponseDescriptor instead')
const GetSseEventsResponse$json = {
  '1': 'GetSseEventsResponse',
  '2': [
    {
      '1': 'events',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.SseEvent',
      '10': 'events'
    },
    {'1': 'total', '3': 2, '4': 1, '5': 4, '10': 'total'},
  ],
};

/// Descriptor for `GetSseEventsResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List getSseEventsResponseDescriptor = $convert.base64Decode(
    'ChRHZXRTc2VFdmVudHNSZXNwb25zZRIoCgZldmVudHMYASADKAsyEC5odGsudjEuU3NlRXZlbn'
    'RSBmV2ZW50cxIUCgV0b3RhbBgCIAEoBFIFdG90YWw=');

@$core.Deprecated('Use storedExchangeDescriptor instead')
const StoredExchange$json = {
  '1': 'StoredExchange',
  '2': [
    {'1': 'id', '3': 1, '4': 1, '5': 9, '10': 'id'},
    {
      '1': 'started_at_unix_ms',
      '3': 2,
      '4': 1,
      '5': 3,
      '10': 'startedAtUnixMs'
    },
    {'1': 'method', '3': 3, '4': 1, '5': 9, '10': 'method'},
    {'1': 'url', '3': 4, '4': 1, '5': 9, '10': 'url'},
    {'1': 'status', '3': 5, '4': 1, '5': 13, '10': 'status'},
    {'1': 'duration_ms', '3': 6, '4': 1, '5': 4, '10': 'durationMs'},
    {
      '1': 'request_body_bytes',
      '3': 7,
      '4': 1,
      '5': 4,
      '10': 'requestBodyBytes'
    },
    {
      '1': 'response_body_bytes',
      '3': 8,
      '4': 1,
      '5': 4,
      '10': 'responseBodyBytes'
    },
    {'1': 'tls', '3': 9, '4': 1, '5': 8, '10': 'tls'},
    {
      '1': 'request_headers',
      '3': 10,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'requestHeaders'
    },
    {
      '1': 'response_headers',
      '3': 11,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'responseHeaders'
    },
    {
      '1': 'request_body',
      '3': 12,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.BlobRef',
      '10': 'requestBody'
    },
    {
      '1': 'response_body',
      '3': 13,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.BlobRef',
      '10': 'responseBody'
    },
    {'1': 'http_version', '3': 14, '4': 1, '5': 9, '10': 'httpVersion'},
    {
      '1': 'trailers',
      '3': 15,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'trailers'
    },
    {
      '1': 'request_trailers',
      '3': 16,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'requestTrailers'
    },
    {
      '1': 'parent_exchange_id',
      '3': 17,
      '4': 1,
      '5': 9,
      '10': 'parentExchangeId'
    },
  ],
};

/// Descriptor for `StoredExchange`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List storedExchangeDescriptor = $convert.base64Decode(
    'Cg5TdG9yZWRFeGNoYW5nZRIOCgJpZBgBIAEoCVICaWQSKwoSc3RhcnRlZF9hdF91bml4X21zGA'
    'IgASgDUg9zdGFydGVkQXRVbml4TXMSFgoGbWV0aG9kGAMgASgJUgZtZXRob2QSEAoDdXJsGAQg'
    'ASgJUgN1cmwSFgoGc3RhdHVzGAUgASgNUgZzdGF0dXMSHwoLZHVyYXRpb25fbXMYBiABKARSCm'
    'R1cmF0aW9uTXMSLAoScmVxdWVzdF9ib2R5X2J5dGVzGAcgASgEUhByZXF1ZXN0Qm9keUJ5dGVz'
    'Ei4KE3Jlc3BvbnNlX2JvZHlfYnl0ZXMYCCABKARSEXJlc3BvbnNlQm9keUJ5dGVzEhAKA3Rscx'
    'gJIAEoCFIDdGxzEjcKD3JlcXVlc3RfaGVhZGVycxgKIAMoCzIOLmh0ay52MS5IZWFkZXJSDnJl'
    'cXVlc3RIZWFkZXJzEjkKEHJlc3BvbnNlX2hlYWRlcnMYCyADKAsyDi5odGsudjEuSGVhZGVyUg'
    '9yZXNwb25zZUhlYWRlcnMSMgoMcmVxdWVzdF9ib2R5GAwgASgLMg8uaHRrLnYxLkJsb2JSZWZS'
    'C3JlcXVlc3RCb2R5EjQKDXJlc3BvbnNlX2JvZHkYDSABKAsyDy5odGsudjEuQmxvYlJlZlIMcm'
    'VzcG9uc2VCb2R5EiEKDGh0dHBfdmVyc2lvbhgOIAEoCVILaHR0cFZlcnNpb24SKgoIdHJhaWxl'
    'cnMYDyADKAsyDi5odGsudjEuSGVhZGVyUgh0cmFpbGVycxI5ChByZXF1ZXN0X3RyYWlsZXJzGB'
    'AgAygLMg4uaHRrLnYxLkhlYWRlclIPcmVxdWVzdFRyYWlsZXJzEiwKEnBhcmVudF9leGNoYW5n'
    'ZV9pZBgRIAEoCVIQcGFyZW50RXhjaGFuZ2VJZA==');

@$core.Deprecated('Use streamEventsRequestDescriptor instead')
const StreamEventsRequest$json = {
  '1': 'StreamEventsRequest',
  '2': [
    {'1': 'session_id', '3': 1, '4': 1, '5': 9, '10': 'sessionId'},
    {'1': 'from_sequence', '3': 2, '4': 1, '5': 4, '10': 'fromSequence'},
    {
      '1': 'filter',
      '3': 3,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.Filter',
      '10': 'filter'
    },
  ],
};

/// Descriptor for `StreamEventsRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List streamEventsRequestDescriptor = $convert.base64Decode(
    'ChNTdHJlYW1FdmVudHNSZXF1ZXN0Eh0KCnNlc3Npb25faWQYASABKAlSCXNlc3Npb25JZBIjCg'
    '1mcm9tX3NlcXVlbmNlGAIgASgEUgxmcm9tU2VxdWVuY2USJgoGZmlsdGVyGAMgASgLMg4uaHRr'
    'LnYxLkZpbHRlclIGZmlsdGVy');

@$core.Deprecated('Use getBlobRangeRequestDescriptor instead')
const GetBlobRangeRequest$json = {
  '1': 'GetBlobRangeRequest',
  '2': [
    {'1': 'blob_id', '3': 1, '4': 1, '5': 9, '10': 'blobId'},
    {'1': 'offset', '3': 2, '4': 1, '5': 4, '10': 'offset'},
    {'1': 'length', '3': 3, '4': 1, '5': 4, '10': 'length'},
  ],
};

/// Descriptor for `GetBlobRangeRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List getBlobRangeRequestDescriptor = $convert.base64Decode(
    'ChNHZXRCbG9iUmFuZ2VSZXF1ZXN0EhcKB2Jsb2JfaWQYASABKAlSBmJsb2JJZBIWCgZvZmZzZX'
    'QYAiABKARSBm9mZnNldBIWCgZsZW5ndGgYAyABKARSBmxlbmd0aA==');

@$core.Deprecated('Use updateFilterRequestDescriptor instead')
const UpdateFilterRequest$json = {
  '1': 'UpdateFilterRequest',
  '2': [
    {'1': 'session_id', '3': 1, '4': 1, '5': 9, '10': 'sessionId'},
    {
      '1': 'filter',
      '3': 2,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.Filter',
      '10': 'filter'
    },
  ],
};

/// Descriptor for `UpdateFilterRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List updateFilterRequestDescriptor = $convert.base64Decode(
    'ChNVcGRhdGVGaWx0ZXJSZXF1ZXN0Eh0KCnNlc3Npb25faWQYASABKAlSCXNlc3Npb25JZBImCg'
    'ZmaWx0ZXIYAiABKAsyDi5odGsudjEuRmlsdGVyUgZmaWx0ZXI=');

@$core.Deprecated('Use filterDescriptor instead')
const Filter$json = {
  '1': 'Filter',
  '2': [
    {'1': 'include_hosts', '3': 1, '4': 3, '5': 9, '10': 'includeHosts'},
    {'1': 'exclude_hosts', '3': 2, '4': 3, '5': 9, '10': 'excludeHosts'},
    {'1': 'methods', '3': 3, '4': 3, '5': 9, '10': 'methods'},
    {'1': 'status_classes', '3': 4, '4': 3, '5': 13, '10': 'statusClasses'},
    {'1': 'text', '3': 5, '4': 1, '5': 9, '10': 'text'},
  ],
};

/// Descriptor for `Filter`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List filterDescriptor = $convert.base64Decode(
    'CgZGaWx0ZXISIwoNaW5jbHVkZV9ob3N0cxgBIAMoCVIMaW5jbHVkZUhvc3RzEiMKDWV4Y2x1ZG'
    'VfaG9zdHMYAiADKAlSDGV4Y2x1ZGVIb3N0cxIYCgdtZXRob2RzGAMgAygJUgdtZXRob2RzEiUK'
    'DnN0YXR1c19jbGFzc2VzGAQgAygNUg1zdGF0dXNDbGFzc2VzEhIKBHRleHQYBSABKAlSBHRleH'
    'Q=');

@$core.Deprecated('Use retentionPolicyDescriptor instead')
const RetentionPolicy$json = {
  '1': 'RetentionPolicy',
  '2': [
    {'1': 'max_bytes', '3': 1, '4': 1, '5': 4, '10': 'maxBytes'},
    {'1': 'max_age_seconds', '3': 2, '4': 1, '5': 4, '10': 'maxAgeSeconds'},
    {'1': 'max_body_bytes', '3': 3, '4': 1, '5': 4, '10': 'maxBodyBytes'},
  ],
};

/// Descriptor for `RetentionPolicy`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List retentionPolicyDescriptor = $convert.base64Decode(
    'Cg9SZXRlbnRpb25Qb2xpY3kSGwoJbWF4X2J5dGVzGAEgASgEUghtYXhCeXRlcxImCg9tYXhfYW'
    'dlX3NlY29uZHMYAiABKARSDW1heEFnZVNlY29uZHMSJAoObWF4X2JvZHlfYnl0ZXMYAyABKARS'
    'DG1heEJvZHlCeXRlcw==');

@$core.Deprecated('Use replayExchangeRequestDescriptor instead')
const ReplayExchangeRequest$json = {
  '1': 'ReplayExchangeRequest',
  '2': [
    {'1': 'exchange_id', '3': 1, '4': 1, '5': 9, '10': 'exchangeId'},
    {
      '1': 'override_headers',
      '3': 2,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'overrideHeaders'
    },
    {
      '1': 'override_body',
      '3': 3,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.BlobRef',
      '10': 'overrideBody'
    },
    {
      '1': 'override_body_bytes',
      '3': 4,
      '4': 1,
      '5': 12,
      '9': 0,
      '10': 'overrideBodyBytes',
      '17': true
    },
    {'1': 'remove_headers', '3': 5, '4': 3, '5': 9, '10': 'removeHeaders'},
  ],
  '8': [
    {'1': '_override_body_bytes'},
  ],
};

/// Descriptor for `ReplayExchangeRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List replayExchangeRequestDescriptor = $convert.base64Decode(
    'ChVSZXBsYXlFeGNoYW5nZVJlcXVlc3QSHwoLZXhjaGFuZ2VfaWQYASABKAlSCmV4Y2hhbmdlSW'
    'QSOQoQb3ZlcnJpZGVfaGVhZGVycxgCIAMoCzIOLmh0ay52MS5IZWFkZXJSD292ZXJyaWRlSGVh'
    'ZGVycxI0Cg1vdmVycmlkZV9ib2R5GAMgASgLMg8uaHRrLnYxLkJsb2JSZWZSDG92ZXJyaWRlQm'
    '9keRIzChNvdmVycmlkZV9ib2R5X2J5dGVzGAQgASgMSABSEW92ZXJyaWRlQm9keUJ5dGVziAEB'
    'EiUKDnJlbW92ZV9oZWFkZXJzGAUgAygJUg1yZW1vdmVIZWFkZXJzQhYKFF9vdmVycmlkZV9ib2'
    'R5X2J5dGVz');

@$core.Deprecated('Use replayResultDescriptor instead')
const ReplayResult$json = {
  '1': 'ReplayResult',
  '2': [
    {
      '1': 'started',
      '3': 1,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.ExchangeStarted',
      '10': 'started'
    },
    {
      '1': 'completed',
      '3': 2,
      '4': 1,
      '5': 11,
      '6': '.htk.v1.ExchangeCompleted',
      '10': 'completed'
    },
    {'1': 'redirect_count', '3': 3, '4': 1, '5': 13, '10': 'redirectCount'},
    {
      '1': 'trailers',
      '3': 4,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'trailers'
    },
  ],
};

/// Descriptor for `ReplayResult`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List replayResultDescriptor = $convert.base64Decode(
    'CgxSZXBsYXlSZXN1bHQSMQoHc3RhcnRlZBgBIAEoCzIXLmh0ay52MS5FeGNoYW5nZVN0YXJ0ZW'
    'RSB3N0YXJ0ZWQSNwoJY29tcGxldGVkGAIgASgLMhkuaHRrLnYxLkV4Y2hhbmdlQ29tcGxldGVk'
    'Ugljb21wbGV0ZWQSJQoOcmVkaXJlY3RfY291bnQYAyABKA1SDXJlZGlyZWN0Q291bnQSKgoIdH'
    'JhaWxlcnMYBCADKAsyDi5odGsudjEuSGVhZGVyUgh0cmFpbGVycw==');

@$core.Deprecated('Use exportSessionRequestDescriptor instead')
const ExportSessionRequest$json = {
  '1': 'ExportSessionRequest',
  '2': [
    {'1': 'session_id', '3': 1, '4': 1, '5': 9, '10': 'sessionId'},
    {
      '1': 'format',
      '3': 2,
      '4': 1,
      '5': 14,
      '6': '.htk.v1.ExportFormat',
      '10': 'format'
    },
  ],
};

/// Descriptor for `ExportSessionRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List exportSessionRequestDescriptor = $convert.base64Decode(
    'ChRFeHBvcnRTZXNzaW9uUmVxdWVzdBIdCgpzZXNzaW9uX2lkGAEgASgJUglzZXNzaW9uSWQSLA'
    'oGZm9ybWF0GAIgASgOMhQuaHRrLnYxLkV4cG9ydEZvcm1hdFIGZm9ybWF0');

@$core.Deprecated('Use importHarRequestDescriptor instead')
const ImportHarRequest$json = {
  '1': 'ImportHarRequest',
  '2': [
    {'1': 'json', '3': 1, '4': 1, '5': 12, '10': 'json'},
    {'1': 'name', '3': 2, '4': 1, '5': 9, '10': 'name'},
  ],
};

/// Descriptor for `ImportHarRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List importHarRequestDescriptor = $convert.base64Decode(
    'ChBJbXBvcnRIYXJSZXF1ZXN0EhIKBGpzb24YASABKAxSBGpzb24SEgoEbmFtZRgCIAEoCVIEbm'
    'FtZQ==');

@$core.Deprecated('Use exportSessionResponseDescriptor instead')
const ExportSessionResponse$json = {
  '1': 'ExportSessionResponse',
  '2': [
    {'1': 'blob_id', '3': 1, '4': 1, '5': 9, '10': 'blobId'},
    {'1': 'size', '3': 2, '4': 1, '5': 4, '10': 'size'},
  ],
};

/// Descriptor for `ExportSessionResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List exportSessionResponseDescriptor = $convert.base64Decode(
    'ChVFeHBvcnRTZXNzaW9uUmVzcG9uc2USFwoHYmxvYl9pZBgBIAEoCVIGYmxvYklkEhIKBHNpem'
    'UYAiABKARSBHNpemU=');

@$core.Deprecated('Use renameSessionRequestDescriptor instead')
const RenameSessionRequest$json = {
  '1': 'RenameSessionRequest',
  '2': [
    {'1': 'session_id', '3': 1, '4': 1, '5': 9, '10': 'sessionId'},
    {'1': 'name', '3': 2, '4': 1, '5': 9, '10': 'name'},
  ],
};

/// Descriptor for `RenameSessionRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List renameSessionRequestDescriptor = $convert.base64Decode(
    'ChRSZW5hbWVTZXNzaW9uUmVxdWVzdBIdCgpzZXNzaW9uX2lkGAEgASgJUglzZXNzaW9uSWQSEg'
    'oEbmFtZRgCIAEoCVIEbmFtZQ==');

@$core.Deprecated('Use deleteSessionRequestDescriptor instead')
const DeleteSessionRequest$json = {
  '1': 'DeleteSessionRequest',
  '2': [
    {'1': 'session_id', '3': 1, '4': 1, '5': 9, '10': 'sessionId'},
  ],
};

/// Descriptor for `DeleteSessionRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List deleteSessionRequestDescriptor = $convert.base64Decode(
    'ChREZWxldGVTZXNzaW9uUmVxdWVzdBIdCgpzZXNzaW9uX2lkGAEgASgJUglzZXNzaW9uSWQ=');

@$core.Deprecated('Use beginPairingRequestDescriptor instead')
const BeginPairingRequest$json = {
  '1': 'BeginPairingRequest',
  '2': [
    {'1': 'device_name', '3': 1, '4': 1, '5': 9, '10': 'deviceName'},
    {'1': 'device_kind', '3': 2, '4': 1, '5': 9, '10': 'deviceKind'},
  ],
};

/// Descriptor for `BeginPairingRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List beginPairingRequestDescriptor = $convert.base64Decode(
    'ChNCZWdpblBhaXJpbmdSZXF1ZXN0Eh8KC2RldmljZV9uYW1lGAEgASgJUgpkZXZpY2VOYW1lEh'
    '8KC2RldmljZV9raW5kGAIgASgJUgpkZXZpY2VLaW5k');

@$core.Deprecated('Use pairingOfferDescriptor instead')
const PairingOffer$json = {
  '1': 'PairingOffer',
  '2': [
    {'1': 'pairing_id', '3': 1, '4': 1, '5': 9, '10': 'pairingId'},
    {'1': 'code', '3': 2, '4': 1, '5': 9, '10': 'code'},
    {
      '1': 'expires_at_unix_ms',
      '3': 3,
      '4': 1,
      '5': 3,
      '10': 'expiresAtUnixMs'
    },
    {
      '1': 'host_certificate_fingerprint',
      '3': 4,
      '4': 1,
      '5': 12,
      '10': 'hostCertificateFingerprint'
    },
    {'1': 'host', '3': 5, '4': 1, '5': 9, '10': 'host'},
    {'1': 'port', '3': 6, '4': 1, '5': 13, '10': 'port'},
    {'1': 'host_certificate', '3': 7, '4': 1, '5': 12, '10': 'hostCertificate'},
  ],
};

/// Descriptor for `PairingOffer`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List pairingOfferDescriptor = $convert.base64Decode(
    'CgxQYWlyaW5nT2ZmZXISHQoKcGFpcmluZ19pZBgBIAEoCVIJcGFpcmluZ0lkEhIKBGNvZGUYAi'
    'ABKAlSBGNvZGUSKwoSZXhwaXJlc19hdF91bml4X21zGAMgASgDUg9leHBpcmVzQXRVbml4TXMS'
    'QAocaG9zdF9jZXJ0aWZpY2F0ZV9maW5nZXJwcmludBgEIAEoDFIaaG9zdENlcnRpZmljYXRlRm'
    'luZ2VycHJpbnQSEgoEaG9zdBgFIAEoCVIEaG9zdBISCgRwb3J0GAYgASgNUgRwb3J0EikKEGhv'
    'c3RfY2VydGlmaWNhdGUYByABKAxSD2hvc3RDZXJ0aWZpY2F0ZQ==');

@$core.Deprecated('Use claimPairingRequestDescriptor instead')
const ClaimPairingRequest$json = {
  '1': 'ClaimPairingRequest',
  '2': [
    {'1': 'pairing_id', '3': 1, '4': 1, '5': 9, '10': 'pairingId'},
    {'1': 'code', '3': 2, '4': 1, '5': 9, '10': 'code'},
    {'1': 'device_public_key', '3': 3, '4': 1, '5': 9, '10': 'devicePublicKey'},
  ],
};

/// Descriptor for `ClaimPairingRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List claimPairingRequestDescriptor = $convert.base64Decode(
    'ChNDbGFpbVBhaXJpbmdSZXF1ZXN0Eh0KCnBhaXJpbmdfaWQYASABKAlSCXBhaXJpbmdJZBISCg'
    'Rjb2RlGAIgASgJUgRjb2RlEioKEWRldmljZV9wdWJsaWNfa2V5GAMgASgJUg9kZXZpY2VQdWJs'
    'aWNLZXk=');

@$core.Deprecated('Use pairingResultDescriptor instead')
const PairingResult$json = {
  '1': 'PairingResult',
  '2': [
    {'1': 'device_id', '3': 1, '4': 1, '5': 9, '10': 'deviceId'},
    {'1': 'access_token', '3': 2, '4': 1, '5': 9, '10': 'accessToken'},
    {'1': 'host', '3': 3, '4': 1, '5': 9, '10': 'host'},
    {'1': 'port', '3': 4, '4': 1, '5': 13, '10': 'port'},
    {
      '1': 'host_certificate_fingerprint',
      '3': 5,
      '4': 1,
      '5': 12,
      '10': 'hostCertificateFingerprint'
    },
    {'1': 'host_certificate', '3': 6, '4': 1, '5': 12, '10': 'hostCertificate'},
  ],
};

/// Descriptor for `PairingResult`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List pairingResultDescriptor = $convert.base64Decode(
    'Cg1QYWlyaW5nUmVzdWx0EhsKCWRldmljZV9pZBgBIAEoCVIIZGV2aWNlSWQSIQoMYWNjZXNzX3'
    'Rva2VuGAIgASgJUgthY2Nlc3NUb2tlbhISCgRob3N0GAMgASgJUgRob3N0EhIKBHBvcnQYBCAB'
    'KA1SBHBvcnQSQAocaG9zdF9jZXJ0aWZpY2F0ZV9maW5nZXJwcmludBgFIAEoDFIaaG9zdENlcn'
    'RpZmljYXRlRmluZ2VycHJpbnQSKQoQaG9zdF9jZXJ0aWZpY2F0ZRgGIAEoDFIPaG9zdENlcnRp'
    'ZmljYXRl');

@$core.Deprecated('Use revokeDeviceRequestDescriptor instead')
const RevokeDeviceRequest$json = {
  '1': 'RevokeDeviceRequest',
  '2': [
    {'1': 'device_id', '3': 1, '4': 1, '5': 9, '10': 'deviceId'},
  ],
};

/// Descriptor for `RevokeDeviceRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List revokeDeviceRequestDescriptor =
    $convert.base64Decode(
        'ChNSZXZva2VEZXZpY2VSZXF1ZXN0EhsKCWRldmljZV9pZBgBIAEoCVIIZGV2aWNlSWQ=');

@$core.Deprecated('Use pairedDeviceDescriptor instead')
const PairedDevice$json = {
  '1': 'PairedDevice',
  '2': [
    {'1': 'id', '3': 1, '4': 1, '5': 9, '10': 'id'},
    {'1': 'name', '3': 2, '4': 1, '5': 9, '10': 'name'},
    {'1': 'kind', '3': 3, '4': 1, '5': 9, '10': 'kind'},
    {
      '1': 'created_at_unix_ms',
      '3': 4,
      '4': 1,
      '5': 3,
      '10': 'createdAtUnixMs'
    },
    {'1': 'last_seen_unix_ms', '3': 5, '4': 1, '5': 3, '10': 'lastSeenUnixMs'},
  ],
};

/// Descriptor for `PairedDevice`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List pairedDeviceDescriptor = $convert.base64Decode(
    'CgxQYWlyZWREZXZpY2USDgoCaWQYASABKAlSAmlkEhIKBG5hbWUYAiABKAlSBG5hbWUSEgoEa2'
    'luZBgDIAEoCVIEa2luZBIrChJjcmVhdGVkX2F0X3VuaXhfbXMYBCABKANSD2NyZWF0ZWRBdFVu'
    'aXhNcxIpChFsYXN0X3NlZW5fdW5peF9tcxgFIAEoA1IObGFzdFNlZW5Vbml4TXM=');

@$core.Deprecated('Use pairedDeviceListDescriptor instead')
const PairedDeviceList$json = {
  '1': 'PairedDeviceList',
  '2': [
    {
      '1': 'devices',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.PairedDevice',
      '10': 'devices'
    },
  ],
};

/// Descriptor for `PairedDeviceList`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List pairedDeviceListDescriptor = $convert.base64Decode(
    'ChBQYWlyZWREZXZpY2VMaXN0Ei4KB2RldmljZXMYASADKAsyFC5odGsudjEuUGFpcmVkRGV2aW'
    'NlUgdkZXZpY2Vz');

@$core.Deprecated('Use remoteAccessRequestDescriptor instead')
const RemoteAccessRequest$json = {
  '1': 'RemoteAccessRequest',
  '2': [
    {'1': 'enabled', '3': 1, '4': 1, '5': 8, '10': 'enabled'},
    {'1': 'listen', '3': 2, '4': 1, '5': 9, '10': 'listen'},
  ],
};

/// Descriptor for `RemoteAccessRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List remoteAccessRequestDescriptor = $convert.base64Decode(
    'ChNSZW1vdGVBY2Nlc3NSZXF1ZXN0EhgKB2VuYWJsZWQYASABKAhSB2VuYWJsZWQSFgoGbGlzdG'
    'VuGAIgASgJUgZsaXN0ZW4=');

@$core.Deprecated('Use remoteStatusDescriptor instead')
const RemoteStatus$json = {
  '1': 'RemoteStatus',
  '2': [
    {'1': 'enabled', '3': 1, '4': 1, '5': 8, '10': 'enabled'},
    {'1': 'listen', '3': 2, '4': 1, '5': 9, '10': 'listen'},
    {
      '1': 'certificate_fingerprint',
      '3': 3,
      '4': 1,
      '5': 12,
      '10': 'certificateFingerprint'
    },
    {'1': 'certificate', '3': 4, '4': 1, '5': 12, '10': 'certificate'},
    {'1': 'paired_devices', '3': 5, '4': 1, '5': 13, '10': 'pairedDevices'},
    {'1': 'error', '3': 6, '4': 1, '5': 9, '10': 'error'},
  ],
};

/// Descriptor for `RemoteStatus`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List remoteStatusDescriptor = $convert.base64Decode(
    'CgxSZW1vdGVTdGF0dXMSGAoHZW5hYmxlZBgBIAEoCFIHZW5hYmxlZBIWCgZsaXN0ZW4YAiABKA'
    'lSBmxpc3RlbhI3ChdjZXJ0aWZpY2F0ZV9maW5nZXJwcmludBgDIAEoDFIWY2VydGlmaWNhdGVG'
    'aW5nZXJwcmludBIgCgtjZXJ0aWZpY2F0ZRgEIAEoDFILY2VydGlmaWNhdGUSJQoOcGFpcmVkX2'
    'RldmljZXMYBSABKA1SDXBhaXJlZERldmljZXMSFAoFZXJyb3IYBiABKAlSBWVycm9y');

@$core.Deprecated('Use emptyDescriptor instead')
const Empty$json = {
  '1': 'Empty',
};

/// Descriptor for `Empty`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List emptyDescriptor =
    $convert.base64Decode('CgVFbXB0eQ==');

@$core.Deprecated('Use apiDocumentIdDescriptor instead')
const ApiDocumentId$json = {
  '1': 'ApiDocumentId',
  '2': [
    {'1': 'id', '3': 1, '4': 1, '5': 9, '10': 'id'},
  ],
};

/// Descriptor for `ApiDocumentId`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiDocumentIdDescriptor =
    $convert.base64Decode('Cg1BcGlEb2N1bWVudElkEg4KAmlkGAEgASgJUgJpZA==');

@$core.Deprecated('Use apiCollectionDocumentDescriptor instead')
const ApiCollectionDocument$json = {
  '1': 'ApiCollectionDocument',
  '2': [
    {'1': 'id', '3': 1, '4': 1, '5': 9, '10': 'id'},
    {'1': 'name', '3': 2, '4': 1, '5': 9, '10': 'name'},
    {'1': 'document', '3': 3, '4': 1, '5': 9, '10': 'document'},
    {
      '1': 'updated_at_unix_ms',
      '3': 4,
      '4': 1,
      '5': 3,
      '10': 'updatedAtUnixMs'
    },
  ],
};

/// Descriptor for `ApiCollectionDocument`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiCollectionDocumentDescriptor = $convert.base64Decode(
    'ChVBcGlDb2xsZWN0aW9uRG9jdW1lbnQSDgoCaWQYASABKAlSAmlkEhIKBG5hbWUYAiABKAlSBG'
    '5hbWUSGgoIZG9jdW1lbnQYAyABKAlSCGRvY3VtZW50EisKEnVwZGF0ZWRfYXRfdW5peF9tcxgE'
    'IAEoA1IPdXBkYXRlZEF0VW5peE1z');

@$core.Deprecated('Use apiCollectionListDescriptor instead')
const ApiCollectionList$json = {
  '1': 'ApiCollectionList',
  '2': [
    {
      '1': 'collections',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.ApiCollectionDocument',
      '10': 'collections'
    },
  ],
};

/// Descriptor for `ApiCollectionList`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiCollectionListDescriptor = $convert.base64Decode(
    'ChFBcGlDb2xsZWN0aW9uTGlzdBI/Cgtjb2xsZWN0aW9ucxgBIAMoCzIdLmh0ay52MS5BcGlDb2'
    'xsZWN0aW9uRG9jdW1lbnRSC2NvbGxlY3Rpb25z');

@$core.Deprecated('Use apiSendRequestDescriptor instead')
const ApiSendRequest$json = {
  '1': 'ApiSendRequest',
  '2': [
    {'1': 'document', '3': 1, '4': 1, '5': 9, '10': 'document'},
  ],
};

/// Descriptor for `ApiSendRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiSendRequestDescriptor = $convert.base64Decode(
    'Cg5BcGlTZW5kUmVxdWVzdBIaCghkb2N1bWVudBgBIAEoCVIIZG9jdW1lbnQ=');

@$core.Deprecated('Use apiSendResponseDescriptor instead')
const ApiSendResponse$json = {
  '1': 'ApiSendResponse',
  '2': [
    {'1': 'status', '3': 1, '4': 1, '5': 13, '10': 'status'},
    {
      '1': 'headers',
      '3': 2,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'headers'
    },
    {'1': 'body', '3': 3, '4': 1, '5': 12, '10': 'body'},
    {
      '1': 'trailers',
      '3': 4,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'trailers'
    },
    {'1': 'duration_ms', '3': 5, '4': 1, '5': 3, '10': 'durationMs'},
    {'1': 'final_url', '3': 6, '4': 1, '5': 9, '10': 'finalUrl'},
    {'1': 'redirect_count', '3': 7, '4': 1, '5': 13, '10': 'redirectCount'},
    {'1': 'protocol', '3': 8, '4': 1, '5': 9, '10': 'protocol'},
    {'1': 'error', '3': 9, '4': 1, '5': 9, '10': 'error'},
    {
      '1': 'redirect_set_cookies',
      '3': 10,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'redirectSetCookies'
    },
  ],
};

/// Descriptor for `ApiSendResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiSendResponseDescriptor = $convert.base64Decode(
    'Cg9BcGlTZW5kUmVzcG9uc2USFgoGc3RhdHVzGAEgASgNUgZzdGF0dXMSKAoHaGVhZGVycxgCIA'
    'MoCzIOLmh0ay52MS5IZWFkZXJSB2hlYWRlcnMSEgoEYm9keRgDIAEoDFIEYm9keRIqCgh0cmFp'
    'bGVycxgEIAMoCzIOLmh0ay52MS5IZWFkZXJSCHRyYWlsZXJzEh8KC2R1cmF0aW9uX21zGAUgAS'
    'gDUgpkdXJhdGlvbk1zEhsKCWZpbmFsX3VybBgGIAEoCVIIZmluYWxVcmwSJQoOcmVkaXJlY3Rf'
    'Y291bnQYByABKA1SDXJlZGlyZWN0Q291bnQSGgoIcHJvdG9jb2wYCCABKAlSCHByb3RvY29sEh'
    'QKBWVycm9yGAkgASgJUgVlcnJvchJAChRyZWRpcmVjdF9zZXRfY29va2llcxgKIAMoCzIOLmh0'
    'ay52MS5IZWFkZXJSEnJlZGlyZWN0U2V0Q29va2llcw==');

@$core.Deprecated('Use apiStreamEventDescriptor instead')
const ApiStreamEvent$json = {
  '1': 'ApiStreamEvent',
  '2': [
    {'1': 'kind', '3': 1, '4': 1, '5': 9, '10': 'kind'},
    {'1': 'status', '3': 2, '4': 1, '5': 13, '10': 'status'},
    {
      '1': 'headers',
      '3': 3,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'headers'
    },
    {'1': 'data', '3': 4, '4': 1, '5': 12, '10': 'data'},
    {
      '1': 'trailers',
      '3': 5,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.Header',
      '10': 'trailers'
    },
    {'1': 'duration_ms', '3': 6, '4': 1, '5': 3, '10': 'durationMs'},
    {'1': 'final_url', '3': 7, '4': 1, '5': 9, '10': 'finalUrl'},
    {'1': 'redirect_count', '3': 8, '4': 1, '5': 13, '10': 'redirectCount'},
    {'1': 'protocol', '3': 9, '4': 1, '5': 9, '10': 'protocol'},
    {'1': 'error', '3': 10, '4': 1, '5': 9, '10': 'error'},
  ],
};

/// Descriptor for `ApiStreamEvent`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiStreamEventDescriptor = $convert.base64Decode(
    'Cg5BcGlTdHJlYW1FdmVudBISCgRraW5kGAEgASgJUgRraW5kEhYKBnN0YXR1cxgCIAEoDVIGc3'
    'RhdHVzEigKB2hlYWRlcnMYAyADKAsyDi5odGsudjEuSGVhZGVyUgdoZWFkZXJzEhIKBGRhdGEY'
    'BCABKAxSBGRhdGESKgoIdHJhaWxlcnMYBSADKAsyDi5odGsudjEuSGVhZGVyUgh0cmFpbGVycx'
    'IfCgtkdXJhdGlvbl9tcxgGIAEoA1IKZHVyYXRpb25NcxIbCglmaW5hbF91cmwYByABKAlSCGZp'
    'bmFsVXJsEiUKDnJlZGlyZWN0X2NvdW50GAggASgNUg1yZWRpcmVjdENvdW50EhoKCHByb3RvY2'
    '9sGAkgASgJUghwcm90b2NvbBIUCgVlcnJvchgKIAEoCVIFZXJyb3I=');

@$core.Deprecated('Use apiStreamClientMessageDescriptor instead')
const ApiStreamClientMessage$json = {
  '1': 'ApiStreamClientMessage',
  '2': [
    {'1': 'kind', '3': 1, '4': 1, '5': 9, '10': 'kind'},
    {'1': 'document', '3': 2, '4': 1, '5': 9, '10': 'document'},
    {'1': 'data', '3': 3, '4': 1, '5': 12, '10': 'data'},
  ],
};

/// Descriptor for `ApiStreamClientMessage`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiStreamClientMessageDescriptor =
    $convert.base64Decode(
        'ChZBcGlTdHJlYW1DbGllbnRNZXNzYWdlEhIKBGtpbmQYASABKAlSBGtpbmQSGgoIZG9jdW1lbn'
        'QYAiABKAlSCGRvY3VtZW50EhIKBGRhdGEYAyABKAxSBGRhdGE=');

@$core.Deprecated('Use apiHistoryRequestDescriptor instead')
const ApiHistoryRequest$json = {
  '1': 'ApiHistoryRequest',
  '2': [
    {'1': 'offset', '3': 1, '4': 1, '5': 13, '10': 'offset'},
    {'1': 'limit', '3': 2, '4': 1, '5': 13, '10': 'limit'},
  ],
};

/// Descriptor for `ApiHistoryRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiHistoryRequestDescriptor = $convert.base64Decode(
    'ChFBcGlIaXN0b3J5UmVxdWVzdBIWCgZvZmZzZXQYASABKA1SBm9mZnNldBIUCgVsaW1pdBgCIA'
    'EoDVIFbGltaXQ=');

@$core.Deprecated('Use apiHistoryEntryDescriptor instead')
const ApiHistoryEntry$json = {
  '1': 'ApiHistoryEntry',
  '2': [
    {'1': 'id', '3': 1, '4': 1, '5': 9, '10': 'id'},
    {'1': 'method', '3': 2, '4': 1, '5': 9, '10': 'method'},
    {'1': 'url', '3': 3, '4': 1, '5': 9, '10': 'url'},
    {'1': 'status', '3': 4, '4': 1, '5': 13, '10': 'status'},
    {'1': 'duration_ms', '3': 5, '4': 1, '5': 3, '10': 'durationMs'},
    {
      '1': 'started_at_unix_ms',
      '3': 6,
      '4': 1,
      '5': 3,
      '10': 'startedAtUnixMs'
    },
    {'1': 'request_document', '3': 7, '4': 1, '5': 9, '10': 'requestDocument'},
  ],
};

/// Descriptor for `ApiHistoryEntry`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiHistoryEntryDescriptor = $convert.base64Decode(
    'Cg9BcGlIaXN0b3J5RW50cnkSDgoCaWQYASABKAlSAmlkEhYKBm1ldGhvZBgCIAEoCVIGbWV0aG'
    '9kEhAKA3VybBgDIAEoCVIDdXJsEhYKBnN0YXR1cxgEIAEoDVIGc3RhdHVzEh8KC2R1cmF0aW9u'
    'X21zGAUgASgDUgpkdXJhdGlvbk1zEisKEnN0YXJ0ZWRfYXRfdW5peF9tcxgGIAEoA1IPc3Rhcn'
    'RlZEF0VW5peE1zEikKEHJlcXVlc3RfZG9jdW1lbnQYByABKAlSD3JlcXVlc3REb2N1bWVudA==');

@$core.Deprecated('Use apiHistoryResponseDescriptor instead')
const ApiHistoryResponse$json = {
  '1': 'ApiHistoryResponse',
  '2': [
    {
      '1': 'entries',
      '3': 1,
      '4': 3,
      '5': 11,
      '6': '.htk.v1.ApiHistoryEntry',
      '10': 'entries'
    },
    {'1': 'total', '3': 2, '4': 1, '5': 13, '10': 'total'},
  ],
};

/// Descriptor for `ApiHistoryResponse`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List apiHistoryResponseDescriptor = $convert.base64Decode(
    'ChJBcGlIaXN0b3J5UmVzcG9uc2USMQoHZW50cmllcxgBIAMoCzIXLmh0ay52MS5BcGlIaXN0b3'
    'J5RW50cnlSB2VudHJpZXMSFAoFdG90YWwYAiABKA1SBXRvdGFs');

@$core.Deprecated('Use tunnelDataDescriptor instead')
const TunnelData$json = {
  '1': 'TunnelData',
  '2': [
    {'1': 'data', '3': 1, '4': 1, '5': 12, '10': 'data'},
  ],
};

/// Descriptor for `TunnelData`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List tunnelDataDescriptor =
    $convert.base64Decode('CgpUdW5uZWxEYXRhEhIKBGRhdGEYASABKAxSBGRhdGE=');

@$core.Deprecated('Use caCertificateDescriptor instead')
const CaCertificate$json = {
  '1': 'CaCertificate',
  '2': [
    {'1': 'pem', '3': 1, '4': 1, '5': 12, '10': 'pem'},
    {'1': 'path', '3': 2, '4': 1, '5': 9, '10': 'path'},
  ],
};

/// Descriptor for `CaCertificate`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List caCertificateDescriptor = $convert.base64Decode(
    'Cg1DYUNlcnRpZmljYXRlEhAKA3BlbRgBIAEoDFIDcGVtEhIKBHBhdGgYAiABKAlSBHBhdGg=');
