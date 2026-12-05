import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/plugins/plugin.dart';
import 'package:htk_desktop/src/plugins/plugin_export.dart';

void main() {
  group('export hook model', () {
    test('export is a known, parseable and valid hook', () {
      expect(knownHookIds, contains(exportHookId));
      const plugin = Plugin(
        id: 'writer',
        name: 'Writer',
        hooks: [exportHookId],
      );
      expect(validatePlugin(plugin), isNull);
      expect(parsePluginHooks(' Export, view\nEXPORT '), [
        exportHookId,
        viewHookId,
      ]);
      expect(
        validatePlugin(plugin.copyWith(hooks: const ['exporter'])),
        allOf(contains('Unknown hook'), contains('export')),
      );
    });
  });

  group('pluginExportExtensionFor', () {
    test('recognises JSON only when it parses', () {
      expect(pluginExportExtensionFor('{"items":[1,2]}'), 'json');
      expect(pluginExportExtensionFor('[\n  {"id": 1}\n]'), 'json');
      expect(pluginExportExtensionFor('{not json'), 'txt');
    });

    test('recognises HTML, XML and YAML markers', () {
      expect(pluginExportExtensionFor('<!doctype html><html></html>'), 'html');
      expect(pluginExportExtensionFor('<HTML><body></body></HTML>'), 'html');
      expect(pluginExportExtensionFor('<?xml version="1.0"?><a/>'), 'xml');
      expect(pluginExportExtensionFor('---\nname: value\ncount: 2'), 'yaml');
    });

    test('recognises CSV and TSV with consistent delimiters', () {
      expect(
        pluginExportExtensionFor('name,status,size\nalice,200,12\nbob,404,3'),
        'csv',
      );
      expect(
        pluginExportExtensionFor('name\tstatus\nalice\t200\nbob\t404'),
        'tsv',
      );
      // One line cannot establish a table shape.
      expect(pluginExportExtensionFor('name,status'), 'txt');
      // Uneven delimiter counts are prose, not a table.
      expect(pluginExportExtensionFor('a,b\nc,d,e'), 'txt');
    });

    test('falls back to Markdown or plain text', () {
      expect(pluginExportExtensionFor('# Report\n\n- one\n- two'), 'md');
      expect(pluginExportExtensionFor('| a | b |\n| - | - |'), 'md');
      expect(pluginExportExtensionFor('just a sentence'), 'txt');
      expect(pluginExportExtensionFor('   '), pluginExportDefaultExtension);
    });
  });

  group('filenames', () {
    test('suggests a readable name and output-derived extension', () {
      expect(
        suggestedPluginExportFilename(
          pluginName: 'API Report',
          exchangeLabel: 'GET api.example.com/items',
          output: '{"ok":true}',
        ),
        'api-report-get-api-example-com-items.json',
      );
      expect(
        suggestedPluginExportFilename(
          pluginName: 'CSV Export',
          exchangeLabel: 'POST api.example.com/items',
          output: 'name,status\nalice,200\nbob,404',
        ),
        'csv-export-post-api-example-com-items.csv',
      );
      expect(
        suggestedPluginExportFilename(
          pluginName: 'Markdown',
          exchangeLabel: 'GET api.example.com/items',
          output: '# Items\n- one',
        ),
        'markdown-get-api-example-com-items.md',
      );
    });

    test('strips paths, control characters and dot components', () {
      expect(safePluginExportFilename('../../etc/passwd'), 'passwd.md');
      expect(safePluginExportFilename(r'..\..\evil.txt'), 'evil.txt');
      expect(safePluginExportFilename('...hidden.md'), 'hidden.md');
      expect(safePluginExportFilename('bad:name?.txt'), 'bad-name-.txt');
      expect(safePluginExportFilename('   '), 'plugin-export.md');
    });

    test('applies a fallback extension and caps the basename length', () {
      expect(
        safePluginExportFilename('report', fallbackExtension: 'json'),
        'report.json',
      );
      expect(
        safePluginExportFilename('report.', fallbackExtension: 'csv'),
        'report.csv',
      );
      final long = safePluginExportFilename(
        '${'a' * 300}.json',
        fallbackExtension: 'json',
      );
      expect(long.length, lessThanOrEqualTo(120));
      expect(long, endsWith('.json'));
    });
  });

  group('writePluginExport', () {
    late Directory temp;

    setUp(() {
      temp = Directory.systemTemp.createTempSync('htk-plugin-export-');
    });

    tearDown(() {
      if (temp.existsSync()) temp.deleteSync(recursive: true);
    });

    test('writes exact text inside the target directory', () {
      final path = writePluginExport(
        directory: '${temp.path}${Platform.pathSeparator}nested',
        filename: '../report.json',
        contents: '{"ok":true}\n',
      );

      expect(path, endsWith('report.json'));
      expect(File(path).parent.path, endsWith('nested'));
      expect(File(path).readAsStringSync(), '{"ok":true}\n');
    });

    test('never overwrites an existing export', () {
      final first = writePluginExport(
        directory: temp.path,
        filename: 'report.md',
        contents: 'first',
      );
      final second = writePluginExport(
        directory: temp.path,
        filename: 'report.md',
        contents: 'second',
      );

      expect(second, isNot(first));
      expect(second, endsWith('report-1.md'));
      expect(File(first).readAsStringSync(), 'first');
      expect(File(second).readAsStringSync(), 'second');
    });
  });
}
