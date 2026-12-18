/// Compact GraphQL schema model built from an introspection response.
library;

import 'selection.dart';

class GraphqlSchemaException implements Exception {
  const GraphqlSchemaException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// One argument or input-object field with its type and optional default.
class GraphqlInputValue {
  const GraphqlInputValue({
    required this.name,
    required this.type,
    this.defaultValue = '',
    this.description = '',
  });

  final String name;
  final String type;
  final String defaultValue;
  final String description;
}

class GraphqlField {
  const GraphqlField({
    required this.name,
    required this.type,
    this.parent = '',
    this.args = const [],
    this.argValues = const [],
    this.description = '',
    this.isDeprecated = false,
    this.deprecationReason = '',
  });

  final String name;
  final String type;
  final String parent;

  /// Argument names, kept for older callers.
  final List<String> args;

  /// Argument names, types, defaults and descriptions.
  final List<GraphqlInputValue> argValues;
  final String description;
  final bool isDeprecated;
  final String deprecationReason;

  /// Argument names from either representation, in declaration order.
  List<String> get effectiveArgNames =>
      argValues.isNotEmpty ? [for (final arg in argValues) arg.name] : args;
}

class GraphqlEnum {
  const GraphqlEnum({required this.name, required this.values});

  final String name;
  final List<String> values;
}

class GraphqlType {
  const GraphqlType({
    required this.name,
    required this.kind,
    this.fields = const [],
    this.inputFields = const [],
    this.enumValues = const [],
    this.description = '',
    this.inputFieldValues = const [],
    this.interfaces = const [],
    this.possibleTypes = const [],
  });

  final String name;
  final String kind;
  final List<GraphqlField> fields;

  /// Input field names, kept for older callers.
  final List<String> inputFields;
  final List<String> enumValues;
  final String description;

  /// Input field names, types, defaults and descriptions.
  final List<GraphqlInputValue> inputFieldValues;
  final List<String> interfaces;
  final List<String> possibleTypes;

  /// Input fields from either representation, in declaration order.
  List<GraphqlInputValue> get effectiveInputFields =>
      inputFieldValues.isNotEmpty
      ? inputFieldValues
      : [
          for (final name in inputFields)
            GraphqlInputValue(name: name, type: ''),
        ];
}

class GraphqlSchema {
  GraphqlSchema({
    required this.queryType,
    required this.mutationType,
    required this.subscriptionType,
    required this.types,
  });

  factory GraphqlSchema.fromIntrospection(Object? response) {
    final root = _asMap(response);
    final data = _asMap(root['data']);
    final schema = _asMap((data.isNotEmpty ? data : root)['__schema']);
    if (schema.isEmpty) {
      throw const GraphqlSchemaException(
        'The response does not contain GraphQL introspection data.',
      );
    }
    final types = <String, GraphqlType>{};
    for (final raw in _asList(schema['types'])) {
      final type = _asMap(raw);
      final name = _string(type['name']);
      final kind = _string(type['kind']);
      if (name.isEmpty || name.startsWith('__')) continue;
      final fields = <GraphqlField>[];
      for (final rawField in _asList(type['fields'])) {
        final fieldMap = _asMap(rawField);
        if (fieldMap.isEmpty) continue;
        final argValues = <GraphqlInputValue>[
          for (final rawArg in _asList(fieldMap['args']))
            if (_inputValue(rawArg) case final value when value.name.isNotEmpty)
              value,
        ];
        fields.add(
          GraphqlField(
            name: _string(fieldMap['name']),
            type: _typeName(fieldMap['type']),
            parent: name,
            args: [for (final arg in argValues) arg.name],
            argValues: argValues,
            description: _string(fieldMap['description']),
            isDeprecated: _bool(fieldMap['isDeprecated']),
            deprecationReason: _string(fieldMap['deprecationReason']),
          ),
        );
      }
      final inputFieldValues = <GraphqlInputValue>[
        for (final rawField in _asList(type['inputFields']))
          if (_inputValue(rawField) case final value when value.name.isNotEmpty)
            value,
      ];
      types[name] = GraphqlType(
        name: name,
        kind: kind,
        fields: fields,
        inputFields: [for (final field in inputFieldValues) field.name],
        inputFieldValues: inputFieldValues,
        enumValues: [
          for (final rawValue in _asList(type['enumValues']))
            if (_string(_asMap(rawValue)['name']).isNotEmpty)
              _string(_asMap(rawValue)['name']),
        ],
        description: _string(type['description']),
        interfaces: _namedRefs(type['interfaces']),
        possibleTypes: _namedRefs(type['possibleTypes']),
      );
    }
    return GraphqlSchema(
      queryType: _string(_asMap(schema['queryType'])['name']),
      mutationType: _string(_asMap(schema['mutationType'])['name']),
      subscriptionType: _string(_asMap(schema['subscriptionType'])['name']),
      types: types,
    );
  }

  final String queryType;
  final String mutationType;
  final String subscriptionType;
  final Map<String, GraphqlType> types;

  int get typeCount => types.length;

  String rootTypeName(GraphqlOperationType type) => switch (type) {
    GraphqlOperationType.query => queryType,
    GraphqlOperationType.mutation => mutationType,
    GraphqlOperationType.subscription => subscriptionType,
  };

  /// The schema's root object for [type], or null when it is not declared.
  GraphqlType? rootType(GraphqlOperationType type) {
    final name = rootTypeName(type);
    if (name.isEmpty) return null;
    return types[name];
  }

  /// Fields defined on the root object for [type].
  List<GraphqlField> rootFields(GraphqlOperationType type) =>
      rootType(type)?.fields ?? const [];

  /// Schema metadata for editor completion, validation hints and browsing.
  Map<String, Object?> toMonacoPayload() {
    final fields = <String, GraphqlField>{};
    void addType(String name) {
      final type = types[name];
      if (type == null) return;
      for (final field in type.fields) {
        fields.putIfAbsent(field.name, () => field);
      }
    }

    addType(queryType);
    addType(mutationType);
    addType(subscriptionType);
    for (final type in types.values) {
      for (final field in type.fields) {
        fields.putIfAbsent(field.name, () => field);
      }
    }
    List<Map<String, Object?>> argPayload(GraphqlField field) {
      if (field.argValues.isNotEmpty) {
        return [
          for (final arg in field.argValues)
            {
              'name': arg.name,
              'type': arg.type,
              'defaultValue': arg.defaultValue,
              'description': arg.description,
            },
        ];
      }
      return [
        for (final name in field.args)
          {'name': name, 'type': '', 'defaultValue': '', 'description': ''},
      ];
    }

    List<Map<String, Object?>> inputFieldPayload(GraphqlType type) => [
      for (final field in type.effectiveInputFields)
        {
          'name': field.name,
          'type': field.type,
          'defaultValue': field.defaultValue,
          'description': field.description,
        },
    ];

    return {
      'roots': {
        'query': queryType,
        'mutation': mutationType,
        'subscription': subscriptionType,
      },
      'types': [
        for (final type in types.values)
          {
            'name': type.name,
            'kind': type.kind,
            'description': type.description,
            'fields': [
              for (final field in type.fields)
                {
                  'name': field.name,
                  'type': field.type,
                  'description': field.description,
                  'args': argPayload(field),
                  'isDeprecated': field.isDeprecated,
                  if (field.deprecationReason.isNotEmpty)
                    'deprecationReason': field.deprecationReason,
                },
            ],
            'inputFields': inputFieldPayload(type),
            'enumValues': type.enumValues,
            'interfaces': type.interfaces,
            'possibleTypes': type.possibleTypes,
          },
      ],
      'fields': [
        for (final field in fields.values)
          {
            'name': field.name,
            'detail': field.type,
            if (field.parent.isNotEmpty) 'parent': field.parent,
            if (field.args.isNotEmpty) 'args': field.args,
            if (field.description.isNotEmpty) 'description': field.description,
            if (field.isDeprecated) 'isDeprecated': true,
          },
      ],
      'enums': [
        for (final type in types.values)
          if (type.enumValues.isNotEmpty)
            {'name': type.name, 'values': type.enumValues},
      ],
    };
  }
}

const String graphqlIntrospectionQuery = r'''
query HtkSchemaIntrospection {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types {
      kind
      name
      description
      fields(includeDeprecated: true) {
        name
        description
        isDeprecated
        deprecationReason
        args {
          name
          description
          type { ...TypeRef }
          defaultValue
        }
        type { ...TypeRef }
      }
      inputFields {
        name
        description
        type { ...TypeRef }
        defaultValue
      }
      interfaces { kind name }
      possibleTypes { kind name }
      enumValues(includeDeprecated: true) {
        name
        description
        isDeprecated
        deprecationReason
      }
    }
  }
}
fragment TypeRef on __Type {
  kind
  name
  ofType {
    kind
    name
    ofType {
      kind
      name
      ofType {
        kind
        name
        ofType {
          kind
          name
          ofType { kind name ofType { kind name ofType { kind name } } }
        }
      }
    }
  }
}
''';

GraphqlInputValue _inputValue(Object? raw) {
  final map = _asMap(raw);
  return GraphqlInputValue(
    name: _string(map['name']),
    type: _typeName(map['type']),
    defaultValue: _string(map['defaultValue']),
    description: _string(map['description']),
  );
}

List<String> _namedRefs(Object? raw) {
  final result = <String>[];
  for (final item in _asList(raw)) {
    final name = item is String ? item : _string(_asMap(item)['name']);
    if (name.isNotEmpty) result.add(name);
  }
  return result;
}

String _typeName(Object? raw) {
  final type = _asMap(raw);
  if (type.isEmpty) return 'Unknown';
  final name = _string(type['name']);
  if (name.isNotEmpty) return name;
  final nested = _typeName(type['ofType']);
  final kind = _string(type['kind']);
  if (nested.isEmpty) return kind.isEmpty ? 'Unknown' : kind;
  return switch (kind) {
    'NON_NULL' => '$nested!',
    'LIST' => '[$nested]',
    _ => nested,
  };
}

Map<String, Object?> _asMap(Object? value) {
  if (value is Map) {
    return {for (final entry in value.entries) '${entry.key}': entry.value};
  }
  return const {};
}

List<Object?> _asList(Object? value) =>
    value is List ? value : const <Object?>[];

String _string(Object? value) => value is String ? value : '';

bool _bool(Object? value) => value is bool && value;
