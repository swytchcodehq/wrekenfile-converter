// Edge cases of the GraphQL converter. Runs on graphql 16 and 17: CI runs it
// once with each. Tests of graphql 17 syntax run only there.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { load as yamlLoad } from 'js-yaml';
import {
  buildSchema,
  introspectionFromSchema,
  Kind,
  parse,
  parseConstValue,
  validate,
  versionInfo,
  GraphQLList,
  GraphQLID,
  GraphQLInt,
  GraphQLNonNull,
} from 'graphql';
import { generateWrekenfile, loadGraphQLSchema } from '../src/v2/graphql-to-wrekenfile';
import { validateWrekenfile } from '../src/v1/wrekenfile-validator';
import { defaultOf, documentForSending, hasDefault, literalValue } from '../src/v2/utils/graphql-utils';
import { MAX_GENERATED_SELECTION_LENGTH } from '../src/v2/utils/constants';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const EDGE_SDL = fs.readFileSync(path.join(FIXTURES_DIR, 'graphql-edge-cases.graphql'), 'utf-8');
const FEDERATION_SDL = fs.readFileSync(path.join(FIXTURES_DIR, 'graphql-federation-subgraph.graphql'), 'utf-8');
const TRACKER_SDL = fs.readFileSync(path.join(FIXTURES_DIR, 'graphql-tracker.graphql'), 'utf-8');
const GRAPHQL_17 = versionInfo.major >= 17;

function convert(source: string | object, options: Parameters<typeof generateWrekenfile>[1] = {}): any {
  return yamlLoad(generateWrekenfile(source, options));
}

function input(method: any, name: string): any {
  return (method.INPUTS || []).find((i: any) => name in i)?.[name];
}

function struct(wf: any, name: string, field: string): any {
  return wf.STRUCTS[name].find((f: any) => f.name === field);
}

function validateYaml(yaml: string) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wreken-gql-edge-')), 'wrekenfile.yaml');
  fs.writeFileSync(file, yaml);
  return validateWrekenfile(file);
}

/** Runs fn with console.warn captured; returns the warnings. */
function warningsOf(fn: () => void): string[] {
  const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    fn();
    return spy.mock.calls.map((c) => String(c[0]));
  } finally {
    spy.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('graphql-utils: the same values on graphql 16 and 17', () => {
  it('coerces a literal to its input type, as input coercion does', () => {
    const idList = new GraphQLList(new GraphQLNonNull(GraphQLID));
    expect(literalValue(parseConstValue('[1, 2]'), idList)).toEqual(['1', '2']);
    expect(literalValue(parseConstValue('3'), idList)).toEqual(['3']);
    expect(literalValue(parseConstValue('null'), idList)).toBeNull();
    expect(literalValue(parseConstValue('7'), GraphQLInt)).toBe(7);
    expect(literalValue(parseConstValue('1.5'))).toBe(1.5);
    expect(literalValue(parseConstValue('ASC'))).toBe('ASC');
    expect(literalValue(parseConstValue('{ a: [true], b: "x" }'))).toEqual({ a: [true], b: 'x' });
  });

  it('orders an input object by its fields and fills in their defaults', () => {
    const schema = buildSchema('input W { size: Int!, unit: String = "DAYS", note: String } type Query { a(w: W): Int }');
    const w = schema.getQueryType()!.getFields().a.args[0].type as any;
    expect(Object.keys(literalValue(parseConstValue('{ note: "n", size: 5 }'), w) as object)).toEqual(['size', 'unit', 'note']);
    expect(literalValue(parseConstValue('{ size: 5 }'), w)).toEqual({ size: 5, unit: 'DAYS' });
  });

  it('reads a default from defaultValue (graphql 16) or from default (graphql 17)', () => {
    const type = new GraphQLList(GraphQLID);
    expect(defaultOf({ type, defaultValue: ['1'] })).toEqual(['1']);
    expect(defaultOf({ type, default: { literal: parseConstValue('1') } })).toEqual(['1']);
    expect(defaultOf({ type, default: { value: ['2'] } })).toEqual(['2']);
    expect(defaultOf({ type })).toBeUndefined();
    expect(hasDefault({ type, default: { literal: parseConstValue('null') } })).toBe(true);
    expect(defaultOf({ type, default: { literal: parseConstValue('null') } })).toBeNull();
    expect(hasDefault({ type, defaultValue: null })).toBe(true);
    expect(hasDefault({ type })).toBe(false);
  });

  it('the installed graphql gives the default of an SDL argument', () => {
    const schema = buildSchema('type Query { a(n: [Int] = 5, k: ID = 1, e: E = A): Int } enum E { A B }');
    const args = Object.fromEntries(schema.getQueryType()!.getFields().a.args.map((a) => [a.name, a]));
    expect(defaultOf(args.n)).toEqual([5]);
    expect(defaultOf(args.k)).toBe('1');
    expect(defaultOf(args.e)).toBe('A');
  });

  it.runIf(GRAPHQL_17)('strips graphql 17 descriptions from operations, variables and fragments', () => {
    const doc = parse('"Op" query A("Var" $x: Int) { a(n: $x) } "Frag" fragment F on Query { a }');
    const printed = JSON.stringify(documentForSending(doc));
    expect(printed).not.toContain('"Op"');
    expect(printed).not.toContain('"Var"');
    expect(printed).not.toContain('"Frag"');
  });
});

describe('GraphQL edge cases: generated operations', () => {
  const ENDPOINT = 'http://localhost:4000/';
  const yaml = generateWrekenfile(EDGE_SDL, { endpoint: ENDPOINT });
  const wf: any = yamlLoad(yaml);
  const methods: Record<string, any> = wf.METHODS;
  const schema = buildSchema(EDGE_SDL);

  it('uses custom root type names, and the root types get no struct', () => {
    expect(Object.keys(methods)).toEqual([
      'localhost.node.get', 'localhost.node.list', 'localhost.tag.list', 'localhost.status.get',
      'localhost.find.get', 'localhost.single.get', 'localhost.account.get', 'localhost.users_aggregate.get',
      'localhost.me.get', 'localhost.locked.get', 'localhost.error_info.get', 'localhost.me_data.get',
      'localhost.ping.get', 'localhost.ping.execute', 'localhost.users_one.insert', 'localhost.account.delete',
      'localhost.status.set',
    ]);
    expect(wf.STRUCTS.RootQuery).toBeUndefined();
    expect(wf.STRUCTS.RootMutation).toBeUndefined();
    expect(wf.DEFAULTS.w_base_url).toBe('http://localhost:4000');
    expect(methods['localhost.node.get'].GRAPHQL.ENDPOINT).toBe('/');
  });

  it('every document is valid, and the file passes the validator', () => {
    for (const method of Object.values(methods)) {
      expect(validate(schema, parse(method.GRAPHQL.DOCUMENT))).toEqual([]);
    }
    const result = validateYaml(yaml);
    expect(result.errors).toEqual([]);
    expect(result.isValid).toBe(true);
  });

  it('a query and a mutation with the same root field get distinct names and IDs from the field', () => {
    expect(methods['localhost.ping.get'].GRAPHQL.OPERATION_NAME).toBe('Ping');
    expect(methods['localhost.ping.execute'].GRAPHQL.OPERATION_NAME).toBe('PingMutation');
    expect(methods['localhost.ping.execute'].GRAPHQL.OPERATION).toBe('mutation');
  });

  it('keeps singular words that end in s: status is not "statu"', () => {
    expect(methods['localhost.status.get']).toBeDefined();
    expect(methods['localhost.status.set']).toBeDefined();
  });

  it('coerces defaults: an Int for an ID list, one item for a list, nested input defaults', () => {
    expect(struct(wf, 'Range', 'ids').DEFAULT).toEqual(['1', '2']);
    expect(struct(wf, 'Range', 'names').DEFAULT).toEqual(['x']);
    expect(struct(wf, 'Range', 'window').DEFAULT).toEqual({ size: 5, unit: 'DAYS' });
    // Non-null with a default may be omitted.
    expect(struct(wf, 'Range', 'to')).toMatchObject({ REQUIRED: false, DEFAULT: 100 });
    expect(struct(wf, 'Range', 'oldField').DEPRECATED).toBe(true);
    const agg = methods['localhost.users_aggregate.get'];
    expect(input(agg, 'ids')).toMatchObject({ TYPE: '[]STRING', REQUIRED: false, DEFAULT: ['3'] });
    expect(input(methods['localhost.status.set'], 'status')).toMatchObject({ REQUIRED: false, DEFAULT: 'ACTIVE', GRAPHQL_TYPE: 'Status' });
  });

  it('leaves deprecated optional arguments out of generated operations', () => {
    const agg = methods['localhost.users_aggregate.get'];
    expect(input(agg, 'legacy')).toBeUndefined();
    expect(agg.GRAPHQL.DOCUMENT).not.toContain('legacy');
  });

  it('says which fields of a @oneOf input to set', () => {
    for (const field of wf.STRUCTS.Filter) {
      expect(field.comment).toBe('Set exactly one field of Filter (@oneOf).');
      expect(field.REQUIRED).toBe(false);
    }
  });

  it('selects field names that are GraphQL keywords', () => {
    const doc = methods['localhost.me.get'].GRAPHQL.DOCUMENT;
    for (const name of ['on', 'query', 'fragment', 'type']) expect(doc).toMatch(new RegExp(`^\\s+${name}$`, 'm'));
    expect(struct(wf, 'Account', 'on')).toMatchObject({ TYPE: 'BOOL' });
  });

  it('a type whose fields all need arguments selects only __typename', () => {
    expect(methods['localhost.locked.get'].GRAPHQL.DOCUMENT).toContain('locked {\n    __typename\n  }');
  });

  it('renames its own structs when the schema already uses their names', () => {
    expect(wf.STRUCTS.GraphQL_Error).toEqual([{ name: 'code', TYPE: 'STRING', REQUIRED: false }]);
    expect(methods['localhost.ping.get'].ERRORS[0].TYPE).toBe('STRUCT(GraphQL_Error2)');
    expect(wf.STRUCTS.GraphQL_Error2[0].name).toBe('message');
    expect(methods['localhost.me.get'].RETURNS[0].RETURNTYPE).toBe('STRUCT(Me_Data2)');
    expect(wf.STRUCTS.Me_Data).toEqual([{ name: 'note', TYPE: 'STRING', REQUIRED: false }]);
  });

  it('single-member unions and interfaces that implement interfaces', () => {
    expect(wf.STRUCTS.Single.map((f: any) => f.name)).toEqual(['_COMPOSITION', '__typename', 'variant_Account']);
    // Node's possible types are the object types, not the Entity interface.
    expect(struct(wf, 'Node', '__typename').ENUM).toEqual(['Account', 'Team']);
  });

  it('keeps custom scalars as ANY with FORMAT, and multi-line descriptions with colons', () => {
    expect(input(methods['localhost.account.get'], 'id')).toMatchObject({ TYPE: 'ANY', FORMAT: 'UUID', GRAPHQL_TYPE: 'UUID!' });
    expect(methods['localhost.account.get'].DEPRECATED).toBe(true);
    expect(methods['localhost.tag.list'].SUMMARY).toBe('Tags on everything.');
    expect(methods['localhost.tag.list'].DESC).toBe('Tags on everything.\nSecond line: with a colon.');
  });
});

describe('GraphQL edge cases: schema input', () => {
  it('reads SDL and introspection JSON that start with a byte order mark', () => {
    const json = JSON.stringify(introspectionFromSchema(buildSchema(TRACKER_SDL)));
    expect(convert('﻿' + TRACKER_SDL)).toEqual(convert(TRACKER_SDL));
    expect(convert('﻿' + json)).toEqual(convert(TRACKER_SDL));
  });

  it('reads introspection from servers that predate newer fields (isOneOf, specifiedByURL, isRepeatable)', () => {
    const introspection: any = introspectionFromSchema(buildSchema(EDGE_SDL));
    const strip = (node: any): any => {
      if (Array.isArray(node)) return node.map(strip);
      if (!node || typeof node !== 'object') return node;
      const out: any = {};
      for (const [k, v] of Object.entries(node)) {
        if (!['isOneOf', 'specifiedByURL', 'isRepeatable'].includes(k)) out[k] = strip(v);
      }
      return out;
    };
    const old = convert({ data: strip(introspection) }, { endpoint: 'http://localhost:4000/' });
    const current = convert(EDGE_SDL, { endpoint: 'http://localhost:4000/' });
    expect(Object.keys(old.METHODS)).toEqual(Object.keys(current.METHODS));
    // Without isOneOf, Filter reads as an ordinary input.
    expect(old.STRUCTS.Filter[0].comment).toBeUndefined();
  });

  it('converts a schema that breaks a type-system rule, with a warning', () => {
    // T does not provide I.a: graphql rejects the schema, but it still builds.
    const sdl = 'interface I { a: String } type T implements I { b: Int } type Query { t: T, i: I }';
    let wf: any;
    const warnings = warningsOf(() => { wf = convert(sdl); });
    expect(warnings[0]).toMatch(/GraphQL schema breaks 1 type-system rule\(s\), converting it anyway/);
    expect(Object.keys(wf.METHODS)).toEqual(['graphql.t.get', 'graphql.i.get']);
    expect(wf.METHODS['graphql.t.get'].GRAPHQL.DOCUMENT).toContain('b');
  });

  it('rejects SDL that cannot be built, such as a field of an unknown type', () => {
    expect(() => loadGraphQLSchema('type Query { a: Missing }')).toThrow(/GraphQL SDL could not be parsed: Unknown type: "Missing"/);
  });
});

describe('GraphQL edge cases: Apollo Federation subgraph', () => {
  it('builds from subgraph SDL with undefined federation directives and extend type Query', () => {
    const wf = convert(FEDERATION_SDL, { endpoint: 'https://products.example.com/graphql' });
    expect(Object.keys(wf.METHODS)).toEqual(['products_example.product.get', 'products_example.top_product.list', 'products_example.review.add']);
  });

  it('generates no method for _service or _entities, which only a federation router calls', () => {
    const wf = convert(FEDERATION_SDL);
    for (const method of Object.values<any>(wf.METHODS)) {
      expect(method.GRAPHQL.DOCUMENT).not.toMatch(/_service|_entities/);
    }
    expect(wf.STRUCTS._Service).toBeUndefined();
  });

  it('converts _service when a supplied operation asks for it', () => {
    const wf = convert(FEDERATION_SDL, { operations: 'query SubgraphSdl { _service { sdl } }' });
    expect(Object.keys(wf.METHODS)).toEqual(['graphql.subgraph_sdl.get']);
  });
});

describe('GraphQL edge cases: depth', () => {
  // Every level multiplies the selection by 20.
  const fanOut = Array.from({ length: 20 }, (_, i) => `link${i}: Hub`).join(' ');
  const SDL = `type Hub { id: ID! ${fanOut} } type Query { hub: Hub }`;

  it(`keeps a generated selection under ${MAX_GENERATED_SELECTION_LENGTH / 1024} KB of fields, and says so`, () => {
    let wf: any;
    const warnings = warningsOf(() => { wf = convert(SDL, { depth: 50 }); });
    const doc: string = wf.METHODS['graphql.hub.get'].GRAPHQL.DOCUMENT;
    expect(validate(buildSchema(SDL), parse(doc))).toEqual([]);
    expect(doc.replace(/[\s{}]+/g, ' ').length).toBeLessThan(MAX_GENERATED_SELECTION_LENGTH);
    // Three levels (20 x 20 links, each with its id) fit in the limit, four do not.
    expect(doc).toMatch(/link0 \{\n\s+id\n\s+link0 \{\n\s+id\n\s+\}/);
    expect(warnings).toEqual([
      `1 generated operation(s) select fewer levels than depth 50, to stay under ${MAX_GENERATED_SELECTION_LENGTH / 1024} KB of fields: Hub (3)`,
    ]);
  });

  it('a depth larger than the schema needs gives the same document as the depth that suffices', () => {
    expect(convert(EDGE_SDL, { depth: 1000 })).toEqual(convert(EDGE_SDL, { depth: 3 }));
  });
});

describe('GraphQL edge cases: supplied operations', () => {
  const OPERATIONS = `
fragment AccountBits on Account { id type ...TeamBits }
fragment TeamBits on Account { team { id } }

query GetMe { me { ...AccountBits } }

query Lookup($id: ID!, $withTeam: Boolean = false) {
  node(id: $id) {
    __typename
    ... on Account { ...AccountBits team @include(if: $withTeam) { id } }
  }
}

query Overview { first: tags second: tags ping __typename }

mutation InsertDefaultUser($object: Range = { from: 1, ids: 7 }) {
  insert_users_one(object: $object) { id }
}
`;
  const yaml = generateWrekenfile(EDGE_SDL, { operations: OPERATIONS });
  const wf: any = yamlLoad(yaml);
  const methods: Record<string, any> = wf.METHODS;

  it('names each method after its operation (Overview starts with a list field, so it lists)', () => {
    expect(Object.keys(methods)).toEqual(['graphql.me.get', 'graphql.lookup.get', 'graphql.overview.list', 'graphql.default_user.insert']);
    expect(validateYaml(yaml).isValid).toBe(true);
  });

  it('includes nested fragments with the operation that uses them', () => {
    const doc = methods['graphql.me.get'].GRAPHQL.DOCUMENT;
    expect(doc).toContain('fragment AccountBits on Account');
    expect(doc).toContain('fragment TeamBits on Account');
    expect(parse(doc).definitions.filter((d) => d.kind === Kind.FRAGMENT_DEFINITION)).toHaveLength(2);
  });

  it('a variable with a default is optional, including one used in a directive', () => {
    const lookup = methods['graphql.lookup.get'];
    expect(input(lookup, 'id')).toMatchObject({ REQUIRED: true, GRAPHQL_TYPE: 'ID!' });
    expect(input(lookup, 'withTeam')).toMatchObject({ TYPE: 'BOOL', REQUIRED: false, DEFAULT: false });
  });

  it('a variable default is coerced to its input type, with the type’s own defaults', () => {
    expect(input(methods['graphql.default_user.insert'], 'object')).toMatchObject({
      TYPE: 'STRUCT(Range)',
      REQUIRED: false,
      DEFAULT: { from: 1, to: 100, ids: ['7'], names: ['x'], window: { size: 5, unit: 'DAYS' } },
    });
  });

  it('describes aliased and repeated root fields, and __typename, in the data struct', () => {
    expect(wf.STRUCTS.Overview_Data.map((f: any) => [f.name, f.TYPE])).toEqual([
      ['first', '[]STRING'], ['second', '[]STRING'], ['ping', 'STRING'], ['__typename', 'STRING'],
    ]);
  });

  it.each([
    ['an unused fragment', 'fragment Unused on Account { id } query A { ping }', /Fragment "Unused" is never used/],
    ['a fragment cycle', 'fragment X on Account { team { members { ...X } } } query A { me { ...X } }', /Cannot spread fragment "X" within itself/],
    ['two operations with one name', 'query A { ping } query A { tags }', /There can be only one operation named "A"/],
    ['an unknown field', 'query A { nope }', /Cannot query field "nope" on type "RootQuery"/],
    ['a missing required argument', 'query A { node { id } }', /[Aa]rgument "(RootQuery\.node\()?id:?\)?" of type "ID!" is required/],
  ])('rejects %s', (_label, operations, message) => {
    expect(() => generateWrekenfile(EDGE_SDL, { operations })).toThrow(message);
  });

  it('rejects a document with only a subscription: nothing to convert', () => {
    const operations = 'subscription OnIssue { issueCreated(repositoryId: "1") { id } }';
    const warnings = warningsOf(() => {
      expect(() => generateWrekenfile(TRACKER_SDL, { operations })).toThrow(/No queries or mutations to convert/);
    });
    expect(warnings).toContain('Skipping subscription OnIssue: GraphQL subscriptions are not supported yet');
  });

  it('reads an operations document that starts with a byte order mark', () => {
    expect(convert(EDGE_SDL, { operations: '﻿query P { ping }' }).METHODS['graphql.p.get']).toBeDefined();
  });

  it.runIf(GRAPHQL_17)('uses graphql 17 descriptions for SUMMARY and DESC, and leaves them out of DOCUMENT', () => {
    const operations = `
"""
Look up a node.
By its global ID.
"""
query Lookup("The global ID" $id: ID!) { node(id: $id) { id } }`;
    const method = convert(EDGE_SDL, { operations }).METHODS['graphql.lookup.get'];
    expect(method.SUMMARY).toBe('Look up a node.');
    expect(method.DESC).toBe('Look up a node.\nBy its global ID.');
    expect(input(method, 'id').DESC).toBe('The global ID');
    // A server on graphql 16 cannot parse descriptions in an executable document.
    expect(method.GRAPHQL.DOCUMENT).toBe('query Lookup($id: ID!) {\n  node(id: $id) {\n    id\n  }\n}');
  });
});

describe('GraphQL review fixes', () => {
  const SDL = `
    scalar BigInt
    scalar constructor
    input Filter { ids: [Int], note: String }
    type Query {
      ping: String!
      user(id: ID!): User
      big(n: BigInt): Int
      odd: constructor
      list(xs: [Int]): [Int]
      find(filter: Filter): [Int]
    }
    type User { id: ID!, name: String! }
    type Mutation { save(text: String!): String! }
  `;

  it('keeps a document whose block string has --- and tab lines', () => {
    const operations = 'mutation Save { save(text: """first\n---\n\tlast  \n...""") }';
    const doc = convert(SDL, { operations }).METHODS['graphql.save.execute'].GRAPHQL.DOCUMENT;
    const value = (parse(doc).definitions[0] as any).selectionSet.selections[0].arguments[0].value;
    expect(value.value).toBe('first\n---\n\tlast  \n...');
  });

  it('keeps null in a default', () => {
    const method = convert(SDL, { operations: 'query L($xs: [Int] = [null, 7]) { list(xs: $xs) }' }).METHODS['graphql.l.list'];
    expect(input(method, 'xs').DEFAULT).toEqual([null, 7]);
    const find = convert(SDL, { operations: 'query F($f: Filter = {note: null}) { find(filter: $f) }' }).METHODS['graphql.f.list'];
    expect(input(find, 'f').DEFAULT).toEqual({ note: null });
  });

  it('leaves out a default a JSON number cannot carry exactly', () => {
    const method = convert(SDL, { operations: 'query B($n: BigInt = 9007199254740993) { big(n: $n) }' }).METHODS['graphql.b.get'];
    expect(input(method, 'n')).toMatchObject({ REQUIRED: false });
    expect(input(method, 'n').DEFAULT).toBeUndefined();
  });

  it('treats a scalar named like an Object property as a custom scalar', () => {
    const wf = convert(SDL);
    expect(struct(wf, 'Odd_Data', 'odd')).toMatchObject({ TYPE: 'ANY', FORMAT: 'constructor' });
  });

  it('converts a non-federation field named _service', () => {
    const wf = convert('type Query { _service: String }');
    expect(Object.keys(wf.METHODS)).toEqual(['graphql.service.get']);
  });

  it('describes __schema and __type selected by a supplied operation', () => {
    const operations = 'query Inspect { __schema { queryType { name } } t: __type(name: "User") { name } }';
    const wf = convert(SDL, { operations });
    expect(wf.STRUCTS.Inspect_Data.map((f: any) => [f.name, f.TYPE, f.REQUIRED])).toEqual([
      ['__schema', 'STRUCT(__Schema)', true], ['t', 'STRUCT(__Type)', false],
    ]);
    expect(wf.STRUCTS.__Schema).toBeDefined();
    expect(wf.STRUCTS.__Type).toBeDefined();
  });

  it('makes a root field optional when every selection of it is under @skip or @include', () => {
    const operations = `
      query Check($omit: Boolean!) {
        ping @skip(if: $omit)
        always: ping @include(if: true)
        u: user(id: "1") { id }
        ...F @include(if: $omit)
        ...F
      }
      fragment F on Query { again: ping }`;
    const fields = convert(SDL, { operations }).STRUCTS.Check_Data;
    expect(fields.map((f: any) => [f.name, f.REQUIRED])).toEqual([
      ['ping', false], ['always', true], ['u', false], ['again', true],
    ]);
  });

  it('gives an underscore-only operation name a summary', () => {
    expect(convert(SDL, { operations: 'query _ { ping }' }).METHODS['graphql.resource.get'].SUMMARY).toBe('Query _');
  });
});

describe('GraphQL validator: INPUTS match the variables', () => {
  function wrekenfileWith(inputs: string): string {
    return `VERSION: 2.2.0
DEFAULTS:
  w_base_url: https://api.example.com
METHODS:
  example.user.get:
    SUMMARY: Get user
    GRAPHQL:
      ENDPOINT: /graphql
      OPERATION: query
      OPERATION_NAME: U
      DOCUMENT: 'query U($id: ID!, $n: Int = 1) { user(id: $id) { id } }'
    EXECUTION:
      KIND: graphql
      MODE: sync
    INPUTS:
${inputs}
    RETURNS:
      - RETURNTYPE: ANY
        RETURNVAR: data
        STATUS: 200
STRUCTS: {}
`;
  }
  const id = (required: string, type = 'ID!') =>
    `      - id: {TYPE: STRING, REQUIRED: ${required}, LOCATION: variable, GRAPHQL_TYPE: "${type}"}`;
  const n = '      - n: {TYPE: INT, REQUIRED: false, LOCATION: variable, GRAPHQL_TYPE: Int}';

  it('accepts inputs that match', () => {
    const result = validateYaml(wrekenfileWith([id('true'), n].join('\n')));
    expect(result.errors).toEqual([]);
  });

  it.each([
    ['REQUIRED that does not match', [id('false'), n], /'id' must have REQUIRED: true: \$id is ID!/],
    ['a GRAPHQL_TYPE that does not match', [id('true', 'Int'), n], /'id' has GRAPHQL_TYPE Int, but \$id is ID!/],
    ['a variable listed twice', [id('true'), id('true'), n], /'id' is listed more than once/],
  ])('rejects %s', (_label, lines, message) => {
    const result = validateYaml(wrekenfileWith(lines.join('\n')));
    expect(result.isValid).toBe(false);
    expect(result.errors.join('\n')).toMatch(message);
  });
});
