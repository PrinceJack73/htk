/// Compact GraphQL schema model built from an introspection response.
library;

class GraphqlSchemaException implements Exception {
  const GraphqlSchemaException(this.message);

  final String message;

  @override
  String toString() => message;
}

class GraphqlField {
  const GraphqlField({
    required this.name,
    required this.type,
    this.parent = '',
    this.args = const [],
  });

  final String name;
  final String type;
  final String parent;
  final List<String> args;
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
  });

  final String name;
  final String kind;
  final List<GraphqlField> fields;
  final List<String> inputFields;
  final List<String> enumValues;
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
      final fields = <GraphqlField>[
        for (final rawField in _asList(type['fields']))
          if (_asMap(rawField).isNotEmpty)
            GraphqlField(
              name: _string(_asMap(rawField)['name']),
              type: _typeName(_asMap(rawField)['type']),
              parent: name,
              args: [
                for (final rawArg in _asList(_asMap(rawField)['args']))
                  _string(_asMap(rawArg)['name']),
              ],
            ),
      ];
      types[name] = GraphqlType(
        name: name,
        kind: kind,
        fields: fields,
        inputFields: [
          for (final rawField in _asList(type['inputFields']))
            _string(_asMap(rawField)['name']),
        ],
        enumValues: [
          for (final rawValue in _asList(type['enumValues']))
            _string(_asMap(rawValue)['name']),
        ],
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

  /// Field names for completion, with the query/mutation roots first.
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
    return {
      'types': [
        for (final type in types.values) {'name': type.name, 'kind': type.kind},
      ],
      'fields': [
        for (final field in fields.values)
          {
            'name': field.name,
            'detail': field.type,
            if (field.parent.isNotEmpty) 'parent': field.parent,
            if (field.args.isNotEmpty) 'args': field.args,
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
      fields(includeDeprecated: true) {
        name
        args { name }
        type { ...TypeRef }
      }
      inputFields { name }
      enumValues(includeDeprecated: true) { name }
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

String _typeName(Object? raw) {
  final type = _asMap(raw);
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
