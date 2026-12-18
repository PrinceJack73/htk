/// cURL command import.
///
/// Parses pasted `curl` / `curl.exe` commands (including shell prompts, line
/// continuations, comments and multiple commands in one script) into the API
/// collection model. No command is ever executed: parsing is pure Dart except
/// for explicitly referenced local data/form files, which are read up to a
/// 5 MB safety cap.
library;

import 'dart:convert';
import 'dart:io';

import 'api_models.dart';

/// Collection name used when the caller does not supply one.
const String defaultCurlCollectionName = 'Imported cURL requests';

class CurlImportResult {
  CurlImportResult({required this.collection, List<String>? warnings})
    : warnings = warnings ?? [];

  final ApiCollection collection;
  final List<String> warnings;

  int get requestCount => collection.requests.length;
}

/// True when [source] looks like pasted cURL text rather than another format.
///
/// Never throws: malformed quoting simply produces false or a best-effort
/// result when a `curl` command starts a line or statement.
bool looksLikeCurlDocument(String source) {
  if (source.trim().isEmpty) return false;
  final normalized = source
      .replaceFirst('\uFEFF', '')
      .replaceAll('\r\n', '\n')
      .replaceAll('\r', '\n');
  final tokens = _tokenizeCurl(normalized);
  var atStatementStart = true;
  for (final token in tokens) {
    switch (token.kind) {
      case _CurlTokenKind.newline:
      case _CurlTokenKind.separator:
        atStatementStart = true;
      case _CurlTokenKind.comment:
        break;
      case _CurlTokenKind.word:
        if (atStatementStart) {
          final base = _baseName(token.value);
          if (base == 'curl' || base == 'curl.exe') return true;
        }
        atStatementStart = false;
    }
  }
  return false;
}

/// Parse one or more cURL commands into an [ApiCollection].
///
/// Throws [FormatException] when the input is empty or contains no importable
/// request. Individual malformed commands/options become warnings.
CurlImportResult importCurlCommands(
  String document, {
  String fallbackName = defaultCurlCollectionName,
}) {
  final normalized = document
      .replaceFirst('\uFEFF', '')
      .replaceAll('\r\n', '\n')
      .replaceAll('\r', '\n');
  if (normalized.trim().isEmpty) {
    throw const FormatException(
      'The cURL input is empty. Paste one or more "curl ..." commands.',
    );
  }

  final warnings = <String>[];
  final commands = _splitCurlCommands(normalized);
  final requests = <ApiRequest>[];

  for (final command in commands) {
    final parsed = _parseCommand(command, warnings);
    for (final rawUrl in parsed.urls) {
      final url = rawUrl.trim();
      if (!_isSupportedCurlUrl(url)) {
        warnings.add(
          'Skipped unsupported URL "$url" '
          '(only http:// and https:// URLs are supported).',
        );
        continue;
      }
      var effectiveUrl = url;
      if (parsed.getFlag && parsed.queryData.isNotEmpty) {
        effectiveUrl = _appendRawQuery(url, parsed.queryData);
      }
      final requestIndex = requests.length + 1;
      final suggestedName = command.suggestedName?.trim() ?? '';
      final name = suggestedName.isNotEmpty && parsed.urls.length == 1
          ? suggestedName
          : _deriveRequestName(url, requestIndex);
      requests.add(
        ApiRequest(
          name: name,
          spec: ApiRequestSpec(
            method: parsed.method,
            url: effectiveUrl,
            headers: [for (final header in parsed.headers) header.copy()],
            body: parsed.body.copy(),
            settings: parsed.settings.copy(),
          ),
          params: [],
          auth: parsed.auth.copy(),
        ),
      );
    }
  }

  if (requests.isEmpty) {
    final detail = warnings.isEmpty ? '' : ' ${warnings.first}';
    throw FormatException(
      'No importable cURL requests were found. Paste one or more '
      '"curl ..." commands with an http:// or https:// URL.$detail',
    );
  }

  final trimmedFallback = fallbackName.trim();
  final collectionName = trimmedFallback.isEmpty
      ? defaultCurlCollectionName
      : trimmedFallback;
  return CurlImportResult(
    collection: ApiCollection(name: collectionName, items: requests),
    warnings: warnings,
  );
}

// ---------------------------------------------------------------------------
// Tokenization
// ---------------------------------------------------------------------------

enum _CurlTokenKind { word, newline, separator, comment }

class _CurlToken {
  const _CurlToken(this.kind, [this.value = '']);

  final _CurlTokenKind kind;
  final String value;
}

List<_CurlToken> _tokenizeCurl(String source) {
  final tokens = <_CurlToken>[];
  final buffer = StringBuffer();
  var inWord = false;
  var atStatementStart = true;
  final length = source.length;
  var index = 0;

  void flushWord() {
    if (!inWord) return;
    tokens.add(_CurlToken(_CurlTokenKind.word, buffer.toString()));
    buffer.clear();
    inWord = false;
  }

  while (index < length) {
    final char = source[index];

    if (char == '\n') {
      flushWord();
      tokens.add(const _CurlToken(_CurlTokenKind.newline));
      atStatementStart = true;
      index++;
      continue;
    }
    if (char == ' ' || char == '\t' || char == '\r') {
      flushWord();
      index++;
      continue;
    }
    if (char == '\\' && index + 1 < length && source[index + 1] == '\n') {
      // Backslash-newline line continuation.
      index += 2;
      continue;
    }
    if (!inWord &&
        atStatementStart &&
        char == r'$' &&
        index + 1 < length &&
        (source[index + 1] == ' ' ||
            source[index + 1] == '\t' ||
            source[index + 1] == '\n')) {
      // Shell prompt.
      index++;
      continue;
    }
    if (!inWord && char == '#') {
      var cursor = index + 1;
      final comment = StringBuffer();
      while (cursor < length && source[cursor] != '\n') {
        comment.write(source[cursor]);
        cursor++;
      }
      var text = comment.toString().trim();
      text = text.replaceFirst(RegExp(r'^#+\s*'), '').trim();
      tokens.add(_CurlToken(_CurlTokenKind.comment, text));
      atStatementStart = false;
      index = cursor;
      continue;
    }
    if (char == ';') {
      flushWord();
      tokens.add(const _CurlToken(_CurlTokenKind.separator));
      atStatementStart = true;
      index++;
      continue;
    }
    if (char == '|' || char == '&') {
      final isDouble =
          index + 1 < length &&
          source[index + 1] == char &&
          (char == '&' || char == '|');
      final nextIsWhitespace =
          index + 1 >= length ||
          source[index + 1] == ' ' ||
          source[index + 1] == '\t' ||
          source[index + 1] == '\n' ||
          source[index + 1] == '\r';
      if (char == '&' && !isDouble) {
        // Keep unquoted query separators such as `?a=1&b=2` inside URLs.
        if (inWord && !nextIsWhitespace) {
          buffer.write(char);
          index++;
          continue;
        }
      }
      flushWord();
      index += isDouble ? 2 : 1;
      tokens.add(const _CurlToken(_CurlTokenKind.separator));
      atStatementStart = true;
      continue;
    }

    if (!inWord) {
      inWord = true;
      atStatementStart = false;
    }

    if (char == "'") {
      index++;
      while (index < length && source[index] != "'") {
        buffer.write(source[index]);
        index++;
      }
      if (index < length) index++;
      continue;
    }
    if (char == '"') {
      index++;
      while (index < length && source[index] != '"') {
        final current = source[index];
        if (current == '\\' && index + 1 < length) {
          final next = source[index + 1];
          if (next == '\n') {
            index += 2;
            continue;
          }
          if (next == '"' || next == '\\' || next == r'$' || next == '`') {
            buffer.write(next);
            index += 2;
            continue;
          }
          buffer.write('\\');
          index++;
          continue;
        }
        buffer.write(current);
        index++;
      }
      if (index < length) index++;
      continue;
    }
    if (char == '\\') {
      if (index + 1 < length) {
        final next = source[index + 1];
        if (next == '\n') {
          index += 2;
          continue;
        }
        buffer.write(next);
        index += 2;
        continue;
      }
      index++;
      continue;
    }

    buffer.write(char);
    index++;
  }
  flushWord();
  return tokens;
}

// ---------------------------------------------------------------------------
// Command splitting
// ---------------------------------------------------------------------------

class _CurlCommand {
  const _CurlCommand({required this.args, this.suggestedName});

  final List<String> args;
  final String? suggestedName;
}

List<_CurlCommand> _splitCurlCommands(String source) {
  final tokens = _tokenizeCurl(source);
  final commands = <_CurlCommand>[];
  var words = <String>[];
  String? pendingComment;
  var previousWasComment = false;

  void flush() {
    if (words.isEmpty) return;
    final base = _baseName(words.first);
    if (base == 'curl' || base == 'curl.exe') {
      commands.add(
        _CurlCommand(args: words.sublist(1), suggestedName: pendingComment),
      );
    }
    words = <String>[];
    pendingComment = null;
    previousWasComment = false;
  }

  for (final token in tokens) {
    switch (token.kind) {
      case _CurlTokenKind.word:
        words.add(token.value);
        previousWasComment = false;
      case _CurlTokenKind.comment:
        if (words.isEmpty) {
          final text = token.value.trim();
          pendingComment = text.isEmpty ? null : text;
          previousWasComment = true;
        } else {
          previousWasComment = false;
        }
      case _CurlTokenKind.newline:
        if (words.isNotEmpty) {
          flush();
        } else if (previousWasComment) {
          // Preserve the comment for the command on the next line.
          previousWasComment = false;
        } else {
          // A blank line breaks the "directly preceding comment" link.
          pendingComment = null;
        }
      case _CurlTokenKind.separator:
        if (words.isNotEmpty) {
          flush();
        } else {
          pendingComment = null;
          previousWasComment = false;
        }
    }
  }
  flush();
  return commands;
}

String _baseName(String word) {
  final parts = word.split(RegExp(r'[/\\]'));
  return (parts.isEmpty ? word : parts.last).toLowerCase();
}

// ---------------------------------------------------------------------------
// Per-command option parsing
// ---------------------------------------------------------------------------

class _ParsedCurlCommand {
  _ParsedCurlCommand({
    required this.method,
    required this.urls,
    required this.headers,
    required this.body,
    required this.auth,
    required this.settings,
    required this.getFlag,
    required this.queryData,
  });

  final String method;
  final List<String> urls;
  final List<ApiKeyValue> headers;
  final ApiBody body;
  final ApiAuth auth;
  final ApiSettings settings;
  final bool getFlag;
  final String queryData;
}

_ParsedCurlCommand _parseCommand(_CurlCommand command, List<String> warnings) {
  final args = command.args;
  final urls = <String>[];
  final headers = <ApiKeyValue>[];
  final dataParts = <String>[];
  final formFields = <ApiMultipartField>[];
  final cookieParts = <String>[];
  var hasDataOption = false;
  var hasFormOption = false;
  var jsonFlag = false;
  var getFlag = false;
  var headFlag = false;
  var insecure = false;
  var compressed = false;
  var followRedirects = false;
  int? maxRedirects;
  int? maxTimeMs;
  String? httpVersion;
  String? explicitMethod;
  String? userAgent;
  String? referer;
  var auth = ApiAuth(type: ApiAuthType.none);
  var endOfOptions = false;

  void addUnknown(String display) {
    warnings.add('Skipped unknown cURL option "$display".');
  }

  void addHeader(String raw) {
    final colon = raw.indexOf(':');
    if (colon <= 0) {
      warnings.add('Skipped malformed cURL header "$raw".');
      return;
    }
    final name = raw.substring(0, colon).trim();
    if (name.isEmpty) {
      warnings.add('Skipped malformed cURL header "$raw".');
      return;
    }
    if (_skippedCurlHeaders.contains(name.toLowerCase())) return;
    headers.add(ApiKeyValue(key: name, value: raw.substring(colon + 1).trim()));
  }

  void addData(String? value) {
    if (value != null) dataParts.add(value);
  }

  void handleUser(String value) {
    final colon = value.indexOf(':');
    if (colon < 0) {
      warnings.add(
        'cURL -u "$value" has no password; using an empty password.',
      );
      auth = ApiAuth(type: ApiAuthType.basic, username: value, password: '');
      return;
    }
    auth = ApiAuth(
      type: ApiAuthType.basic,
      username: value.substring(0, colon),
      password: value.substring(colon + 1),
    );
  }

  void handleCookie(String value) {
    final trimmed = value.trim();
    if (trimmed.isEmpty) return;
    if (!trimmed.contains('=')) {
      warnings.add(
        'Skipped cURL cookie file "$trimmed"; pass cookies as "name=value".',
      );
      return;
    }
    cookieParts.add(trimmed);
  }

  void handleMaxRedirs(String value) {
    final parsed = int.tryParse(value.trim());
    if (parsed == null) {
      warnings.add('Ignored invalid cURL --max-redirs value "$value".');
      return;
    }
    maxRedirects = parsed < 0 ? 50 : parsed.clamp(0, 50);
  }

  void handleMaxTime(String value) {
    final parsed = double.tryParse(value.trim());
    if (parsed == null || parsed <= 0) {
      warnings.add('Ignored invalid cURL --max-time value "$value".');
      return;
    }
    maxTimeMs = (parsed * 1000).round().clamp(1, 600000);
  }

  void handleShortValue(String option, String value) {
    switch (option) {
      case 'X':
        final method = value.trim().toUpperCase();
        if (method.isNotEmpty) explicitMethod = method;
      case 'H':
        addHeader(value);
      case 'd':
        hasDataOption = true;
        addData(_resolveDataValue(value, allowFile: true, warnings: warnings));
      case 'F':
        hasFormOption = true;
        _addFormField(
          value,
          allowFileSyntax: true,
          fields: formFields,
          warnings: warnings,
        );
      case 'u':
        handleUser(value);
      case 'A':
        userAgent = value;
      case 'e':
        referer = value;
      case 'b':
        handleCookie(value);
      case 'm':
        handleMaxTime(value);
      default:
        // Known data/file options that are accepted but ignored.
        break;
    }
  }

  void handleShortFlag(String option) {
    switch (option) {
      case 'G':
        getFlag = true;
      case 'I':
        headFlag = true;
      case 'L':
        followRedirects = true;
      case 'k':
        insecure = true;
      default:
        break;
    }
  }

  var index = 0;
  while (index < args.length) {
    final arg = args[index];

    if (!endOfOptions && arg == '--') {
      endOfOptions = true;
      index++;
      continue;
    }

    if (!endOfOptions && arg.startsWith('--') && arg.length > 2) {
      final equals = arg.indexOf('=');
      final name = equals >= 0 ? arg.substring(0, equals) : arg;
      final inlineValue = equals >= 0 ? arg.substring(equals + 1) : null;

      String? takeValue(String display) {
        if (inlineValue != null) return inlineValue;
        if (index + 1 < args.length) {
          index++;
          return args[index];
        }
        warnings.add('cURL option "$display" is missing a value; skipped.');
        return null;
      }

      switch (name) {
        case '--request':
          final value = takeValue(name);
          if (value != null) {
            final method = value.trim().toUpperCase();
            if (method.isNotEmpty) explicitMethod = method;
          }
        case '--header':
          final value = takeValue(name);
          if (value != null) addHeader(value);
        case '--data':
        case '--data-ascii':
        case '--data-binary':
          hasDataOption = true;
          final value = takeValue(name);
          if (value != null) {
            addData(
              _resolveDataValue(value, allowFile: true, warnings: warnings),
            );
          }
        case '--data-raw':
          hasDataOption = true;
          final value = takeValue(name);
          if (value != null) addData(value);
        case '--data-urlencode':
          hasDataOption = true;
          final value = takeValue(name);
          if (value != null) {
            addData(_encodeDataUrlencode(value, warnings));
          }
        case '--json':
          hasDataOption = true;
          jsonFlag = true;
          final value = takeValue(name);
          if (value != null) {
            addData(
              _resolveDataValue(value, allowFile: true, warnings: warnings),
            );
          }
        case '--form':
          hasFormOption = true;
          final value = takeValue(name);
          if (value != null) {
            _addFormField(
              value,
              allowFileSyntax: true,
              fields: formFields,
              warnings: warnings,
            );
          }
        case '--form-string':
          hasFormOption = true;
          final value = takeValue(name);
          if (value != null) {
            _addFormField(
              value,
              allowFileSyntax: false,
              fields: formFields,
              warnings: warnings,
            );
          }
        case '--user':
          final value = takeValue(name);
          if (value != null) handleUser(value);
        case '--oauth2-bearer':
        case '--bearer':
          final value = takeValue(name);
          if (value != null) {
            auth = ApiAuth(type: ApiAuthType.bearer, token: value.trim());
          }
        case '--url':
          final value = takeValue(name);
          if (value != null) urls.add(value);
        case '--user-agent':
          final value = takeValue(name);
          if (value != null) userAgent = value;
        case '--referer':
          final value = takeValue(name);
          if (value != null) referer = value;
        case '--cookie':
          final value = takeValue(name);
          if (value != null) handleCookie(value);
        case '--max-redirs':
          final value = takeValue(name);
          if (value != null) handleMaxRedirs(value);
        case '--max-time':
          final value = takeValue(name);
          if (value != null) handleMaxTime(value);
        case '--get':
          getFlag = true;
        case '--head':
          headFlag = true;
        case '--location':
        case '--location-trusted':
          followRedirects = true;
        case '--insecure':
          insecure = true;
        case '--compressed':
          compressed = true;
        case '--http1.0':
        case '--http1.1':
          httpVersion = 'h1';
        case '--http2':
        case '--http2-prior-knowledge':
          httpVersion = 'h2';
        case '--http3':
        case '--http3-only':
          httpVersion = 'h3';
        default:
          if (_longIgnoredValueOptions.contains(name)) {
            takeValue(name);
          } else if (_longIgnoredFlagOptions.contains(name)) {
            // Accepted and ignored.
          } else {
            addUnknown(name);
          }
      }
      index++;
      continue;
    }

    if (!endOfOptions && arg.startsWith('-') && arg.length > 1 && arg != '-') {
      var cursor = 1;
      while (cursor < arg.length) {
        final option = arg[cursor];
        final takesValue =
            _shortHandledValueOptions.contains(option) ||
            _shortIgnoredValueOptions.contains(option);
        if (takesValue) {
          String? value;
          final rest = arg.substring(cursor + 1);
          if (rest.isNotEmpty) {
            value = rest;
          } else if (index + 1 < args.length) {
            index++;
            value = args[index];
          } else {
            warnings.add('cURL option "-$option" is missing a value; skipped.');
          }
          if (value != null) {
            if (_shortHandledValueOptions.contains(option)) {
              handleShortValue(option, value);
            }
            // Ignored value-taking options consume their value and do nothing.
          }
          break;
        }
        if (_shortHandledFlagOptions.contains(option)) {
          handleShortFlag(option);
        } else if (_shortIgnoredFlagOptions.contains(option)) {
          // Accepted and ignored.
        } else {
          addUnknown('-$option');
        }
        cursor++;
      }
      index++;
      continue;
    }

    urls.add(arg);
    index++;
  }

  if (userAgent != null) _ensureHeader(headers, 'User-Agent', userAgent!);
  if (referer != null) _ensureHeader(headers, 'Referer', referer!);
  if (cookieParts.isNotEmpty) {
    _ensureHeader(headers, 'Cookie', cookieParts.join('; '));
  }
  if (compressed) {
    _ensureHeader(headers, 'Accept-Encoding', 'gzip, deflate, br');
  }
  if (jsonFlag) {
    _ensureHeader(headers, 'Content-Type', 'application/json');
    _ensureHeader(headers, 'Accept', 'application/json');
  }

  final settings = ApiSettings();
  if (insecure) settings.verifyTls = false;
  if (followRedirects) settings.followRedirects = true;
  if (maxRedirects != null) settings.maxRedirects = maxRedirects!;
  if (maxTimeMs != null) settings.timeoutMs = maxTimeMs!;
  if (httpVersion != null) settings.httpVersion = httpVersion;

  final queryData = getFlag ? dataParts.join('&') : '';

  ApiBody body;
  if (formFields.isNotEmpty && !getFlag) {
    body = ApiBody(mode: ApiBodyMode.multipart, multipart: formFields);
  } else if (dataParts.isNotEmpty && !getFlag) {
    final text = dataParts.join('&');
    final contentType = _headerValue(headers, 'content-type')?.toLowerCase();
    final isJson =
        jsonFlag ||
        (contentType != null && contentType.contains('json')) ||
        _isValidJsonContainer(text);
    body = ApiBody(
      mode: isJson ? ApiBodyMode.json : ApiBodyMode.raw,
      text: text,
    );
  } else {
    body = ApiBody();
  }

  String method;
  if (explicitMethod != null) {
    method = explicitMethod!;
  } else if (headFlag) {
    method = 'HEAD';
  } else if (getFlag) {
    method = 'GET';
  } else if (hasDataOption || hasFormOption) {
    method = 'POST';
  } else {
    method = 'GET';
  }

  if (urls.isEmpty) {
    warnings.add('Skipped a cURL command with no URL.');
  }

  return _ParsedCurlCommand(
    method: method,
    urls: urls,
    headers: headers,
    body: body,
    auth: auth,
    settings: settings,
    getFlag: getFlag,
    queryData: queryData,
  );
}

// ---------------------------------------------------------------------------
// Option tables
// ---------------------------------------------------------------------------

const Set<String> _shortHandledValueOptions = {
  'X',
  'H',
  'd',
  'F',
  'u',
  'A',
  'e',
  'b',
  'm',
};

const Set<String> _shortHandledFlagOptions = {'G', 'I', 'L', 'k'};

const Set<String> _shortIgnoredValueOptions = {
  'o',
  'x',
  'U',
  'w',
  'c',
  'D',
  'T',
  'K',
  'E',
  'Y',
  'y',
  'z',
  'r',
  'C',
  'P',
  'Q',
  't',
};

const Set<String> _shortIgnoredFlagOptions = {
  's',
  'S',
  'f',
  'v',
  'i',
  'N',
  'g',
  'j',
  'J',
  'O',
  'R',
  'q',
  'l',
  'n',
  '4',
  '6',
  '#',
  'a',
  'B',
  'p',
  '0',
  '1',
  '2',
  '3',
  'Z',
  'h',
  'V',
};

const Set<String> _longIgnoredValueOptions = {
  '--output',
  '--proxy',
  '--proxy-user',
  '--preproxy',
  '--noproxy',
  '--resolve',
  '--connect-to',
  '--cacert',
  '--capath',
  '--cert',
  '--key',
  '--cert-type',
  '--key-type',
  '--pass',
  '--ciphers',
  '--pinnedpubkey',
  '--crlfile',
  '--write-out',
  '--connect-timeout',
  '--retry',
  '--retry-delay',
  '--retry-max-time',
  '--cookie-jar',
  '--dump-header',
  '--upload-file',
  '--config',
  '--interface',
  '--limit-rate',
  '--local-port',
  '--dns-servers',
  '--dns-interface',
  '--max-filesize',
  '--speed-limit',
  '--speed-time',
  '--time-cond',
  '--trace',
  '--trace-ascii',
  '--stderr',
  '--libcurl',
  '--netrc-file',
  '--unix-socket',
  '--abstract-unix-socket',
  '--aws-sigv4',
  '--variable',
  '--request-target',
  '--range',
  '--continue-at',
  '--ftp-port',
  '--quote',
  '--telnet-option',
  '--proto',
  '--proto-redir',
  '--socks5',
  '--socks5-hostname',
  '--socks4',
  '--socks4a',
  '--socks5-gssapi-service',
  '--tls-max',
  '--keepalive-time',
  '--expect100-timeout',
  '--happy-eyeballs-timeout-ms',
  '--login-options',
  '--mail-from',
  '--mail-rcpt',
  '--mail-auth',
  '--service-name',
  '--hostpubmd5',
  '--hostpubsha256',
  '--krb',
  '--engine',
  '--egd-file',
  '--random-file',
  '--proxy-cacert',
  '--proxy-capath',
  '--proxy-cert',
  '--proxy-key',
  '--proxy-cert-type',
  '--proxy-key-type',
  '--proxy-pass',
  '--proxy-ciphers',
  '--proxy-crlfile',
  '--proxy-pinnedpubkey',
  '--proxy-service-name',
  '--proxy-header',
  '--proxy-tls-max',
  '--ftp-method',
  '--ftp-account',
  '--ftp-alternative-to-user',
  '--ftp-ssl-ccc-mode',
  '--ech',
};

const Set<String> _longIgnoredFlagOptions = {
  '--silent',
  '--show-error',
  '--fail',
  '--fail-with-body',
  '--verbose',
  '--include',
  '--no-buffer',
  '--globoff',
  '--junk-session-cookies',
  '--remote-header-name',
  '--remote-name',
  '--remote-name-all',
  '--remote-time',
  '--raw',
  '--path-as-is',
  '--fail-early',
  '--no-keepalive',
  '--disable',
  '--retry-connrefused',
  '--retry-all-errors',
  '--tcp-nodelay',
  '--tcp-fastopen',
  '--tr-encoding',
  '--ssl',
  '--ssl-reqd',
  '--ssl-no-revoke',
  '--ssl-revoke-best-effort',
  '--tlsv1',
  '--tlsv1.0',
  '--tlsv1.1',
  '--tlsv1.2',
  '--tlsv1.3',
  '--sslv2',
  '--sslv3',
  '--http0.9',
  '--proxy-insecure',
  '--proxy-anyauth',
  '--proxy-basic',
  '--proxy-digest',
  '--proxy-negotiate',
  '--proxy-ntlm',
  '--proxy-ssl-allow-beast',
  '--anyauth',
  '--basic',
  '--digest',
  '--ntlm',
  '--negotiate',
  '--ntlm-wb',
  '--netrc',
  '--netrc-optional',
  '--compressed-ssh',
  '--create-dirs',
  '--remove-on-error',
  '--false-start',
  '--metalink',
  '--parallel',
  '--parallel-immediate',
  '--post301',
  '--post302',
  '--post303',
  '--socks5-basic',
  '--socks5-gssapi',
  '--socks5-gssapi-nec',
  '--suppress-connect-headers',
  '--list-only',
  '--disable-epsv',
  '--disable-eprt',
  '--ftp-skip-pasv-ip',
  '--ftp-pasv',
  '--ftp-create-dirs',
  '--ftp-append',
  '--ftp-pret',
  '--ftp-ssl-ccc',
  '--ftp-ssl-control',
  '--ignore-content-length',
  '--no-alpn',
  '--alpn',
  '--no-npn',
  '--ca-native',
  '--proxy-ca-native',
  '--proxy-http2',
};

const Set<String> _skippedCurlHeaders = {
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
};

// ---------------------------------------------------------------------------
// Data / form decoding helpers
// ---------------------------------------------------------------------------

const int _maxReferencedFileBytes = 5 * 1024 * 1024;

String _expandHome(String path) {
  if (path == '~' || path.startsWith('~/')) {
    final home =
        Platform.environment['HOME'] ?? Platform.environment['USERPROFILE'];
    if (home != null && home.isNotEmpty) {
      return '$home${path.substring(1)}';
    }
  }
  return path;
}

String? _readReferencedFile(
  String rawPath, {
  required String label,
  required List<String> warnings,
}) {
  final path = rawPath.trim();
  if (path.isEmpty) {
    warnings.add('Skipped cURL $label with an empty file path.');
    return null;
  }
  if (path == '-') {
    warnings.add(
      'Skipped cURL $label from stdin ("@-"): stdin is not supported.',
    );
    return null;
  }
  final expanded = _expandHome(path);
  try {
    final file = File(expanded);
    if (!file.existsSync()) {
      warnings.add('Skipped cURL $label file "$expanded": file was not found.');
      return null;
    }
    final length = file.lengthSync();
    if (length > _maxReferencedFileBytes) {
      warnings.add(
        'Skipped cURL $label file "$expanded": file is larger than 5 MB.',
      );
      return null;
    }
    final bytes = file.readAsBytesSync();
    if (bytes.length > _maxReferencedFileBytes) {
      warnings.add(
        'Skipped cURL $label file "$expanded": file is larger than 5 MB.',
      );
      return null;
    }
    return utf8.decode(bytes, allowMalformed: true);
  } catch (error) {
    warnings.add('Could not read cURL $label file "$expanded": $error');
    return null;
  }
}

String? _resolveDataValue(
  String value, {
  required bool allowFile,
  required List<String> warnings,
}) {
  if (allowFile && value.startsWith('@')) {
    return _readReferencedFile(
      value.substring(1),
      label: 'data',
      warnings: warnings,
    );
  }
  return value;
}

String? _encodeDataUrlencode(String value, List<String> warnings) {
  if (value.startsWith('@')) {
    final content = _readReferencedFile(
      value.substring(1),
      label: '--data-urlencode',
      warnings: warnings,
    );
    return content == null ? null : Uri.encodeComponent(content);
  }
  if (value.startsWith('=')) {
    return Uri.encodeComponent(value.substring(1));
  }
  final equals = value.indexOf('=');
  final at = value.indexOf('@');
  if (at > 0 && (equals < 0 || at < equals)) {
    final name = value.substring(0, at);
    final content = _readReferencedFile(
      value.substring(at + 1),
      label: '--data-urlencode',
      warnings: warnings,
    );
    return content == null ? null : '$name=${Uri.encodeComponent(content)}';
  }
  if (equals > 0) {
    final name = value.substring(0, equals);
    final content = value.substring(equals + 1);
    return '$name=${Uri.encodeComponent(content)}';
  }
  return Uri.encodeComponent(value);
}

void _addFormField(
  String raw, {
  required bool allowFileSyntax,
  required List<ApiMultipartField> fields,
  required List<String> warnings,
}) {
  final equals = raw.indexOf('=');
  if (equals <= 0) {
    warnings.add('Skipped malformed cURL form field "$raw".');
    return;
  }
  final name = raw.substring(0, equals).trim();
  if (name.isEmpty) {
    warnings.add('Skipped malformed cURL form field "$raw".');
    return;
  }
  final rest = raw.substring(equals + 1);
  if (!allowFileSyntax) {
    fields.add(ApiMultipartField(name: name, value: rest));
    return;
  }
  if (rest.startsWith('@') || rest.startsWith('<')) {
    final segments = rest.substring(1).split(';');
    final rawPath = segments.first.trim();
    String filename = '';
    String contentType = '';
    for (final segment in segments.skip(1)) {
      final trimmed = segment.trim();
      final separator = trimmed.indexOf('=');
      if (separator <= 0) continue;
      final key = trimmed.substring(0, separator).trim().toLowerCase();
      final value = _stripQuotes(trimmed.substring(separator + 1).trim());
      if (key == 'type') {
        contentType = value;
      } else if (key == 'filename') {
        filename = value;
      }
    }
    if (rawPath.isEmpty) {
      warnings.add('Skipped cURL form field "$name" with an empty file path.');
      return;
    }
    if (rawPath == '-') {
      warnings.add(
        'Skipped cURL form field "$name" from stdin ("@"): stdin is not '
        'supported.',
      );
      return;
    }
    fields.add(
      ApiMultipartField(
        name: name,
        isFile: true,
        path: _expandHome(rawPath),
        filename: filename,
        contentType: contentType,
      ),
    );
    return;
  }
  fields.add(ApiMultipartField(name: name, value: rest));
}

String _stripQuotes(String value) {
  if (value.length >= 2) {
    final first = value[0];
    final last = value[value.length - 1];
    if ((first == '"' && last == '"') || (first == "'" && last == "'")) {
      return value.substring(1, value.length - 1);
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// Headers, URLs, body and names
// ---------------------------------------------------------------------------

bool _hasHeader(List<ApiKeyValue> headers, String name) {
  final lower = name.toLowerCase();
  return headers.any((header) => header.key.toLowerCase() == lower);
}

String? _headerValue(List<ApiKeyValue> headers, String name) {
  final lower = name.toLowerCase();
  for (final header in headers) {
    if (header.key.toLowerCase() == lower) return header.value;
  }
  return null;
}

void _ensureHeader(List<ApiKeyValue> headers, String name, String value) {
  if (_hasHeader(headers, name)) return;
  headers.add(ApiKeyValue(key: name, value: value));
}

bool _isSupportedCurlUrl(String url) {
  if (url.isEmpty) return false;
  if (RegExp(r'^https?://', caseSensitive: false).hasMatch(url)) {
    return url
        .replaceFirst(RegExp(r'^https?://', caseSensitive: false), '')
        .isNotEmpty;
  }
  return RegExp(r'\{\{[^{}]+\}\}').hasMatch(url);
}

bool _isValidJsonContainer(String text) {
  final trimmed = text.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return false;
  try {
    jsonDecode(trimmed);
    return true;
  } catch (_) {
    return false;
  }
}

String _appendRawQuery(String url, String query) {
  if (query.isEmpty) return url;
  final hash = url.indexOf('#');
  final base = hash >= 0 ? url.substring(0, hash) : url;
  final fragment = hash >= 0 ? url.substring(hash) : '';
  final separator = base.contains('?')
      ? (base.endsWith('?') || base.endsWith('&') ? '' : '&')
      : '?';
  return '$base$separator$query$fragment';
}

String _deriveRequestName(String url, int index) {
  var withoutQuery = url;
  final hash = withoutQuery.indexOf('#');
  if (hash >= 0) withoutQuery = withoutQuery.substring(0, hash);
  final question = withoutQuery.indexOf('?');
  if (question >= 0) withoutQuery = withoutQuery.substring(0, question);

  var remaining = withoutQuery.replaceFirst(
    RegExp(r'^[A-Za-z][A-Za-z0-9+.-]*://'),
    '',
  );
  // A leading {{variable}} can stand in for the host.
  final leadingPlaceholder = RegExp(r'^\{\{[^{}]+\}\}').firstMatch(remaining);
  if (leadingPlaceholder != null) {
    remaining = remaining.substring(leadingPlaceholder.end);
  }
  var host = '';
  var path = remaining;
  if (leadingPlaceholder == null) {
    final slash = remaining.indexOf('/');
    if (slash >= 0) {
      host = remaining.substring(0, slash);
      path = remaining.substring(slash);
    } else {
      host = remaining;
      path = '';
    }
  }
  final segments = path
      .split('/')
      .map((segment) => segment.trim())
      .where((segment) => segment.isNotEmpty)
      .toList();
  if (segments.isNotEmpty) return segments.last;
  if (host.isNotEmpty && !host.contains('{{')) return host;
  return 'Request $index';
}
