// graphql-to-wrekenfile.ts
// Converts a GraphQL schema (SDL or an introspection result) to Wrekenfile v2.2.0.
//
// The converter only reads what it is given: it never sends an introspection
// query. Each query and mutation becomes one method that carries its own
// operation document in a GRAPHQL block, with the document's variables as
// INPUTS (LOCATION: variable). Operations come from a user-supplied document,
// or are generated from the schema's root fields, or both.

import { load } from 'js-yaml';
import {
  buildClientSchema,
  buildSchema,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isIntrospectionType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  Kind,
  parse,
  print,
  separateOperations,
  typeFromAST,
  validate,
  valueFromAST,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLField,
  type GraphQLInputType,
  type GraphQLInterfaceType,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLSchema,
  type GraphQLType,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql';
import { generateYamlString } from './utils/yaml-utils';
import {
  WREKENFILE_VERSION,
  DEFAULT_BASE_URL,
  DEFAULT_GRAPHQL_ENDPOINT,
  DEFAULT_GRAPHQL_DEPTH,
  EXECUTION_KIND_GRAPHQL,
  EXECUTION_MODE_SYNC,
  LOCATION_VARIABLE,
  CONTENT_TYPE_JSON,
} from './utils/constants';
import { type AuthPlacement, emptyAuthPlacement, openApiSchemePlacement } from './utils/auth-utils';
import { logError, createConverterError } from './utils/error-utils';
import { resolveCanonicalIds, computeGraphQLCanonicalId, type MethodCanonicalInput } from './utils/canonical-id';
import { filterStructsByUsage } from './utils/struct-utils';
import { computeConversionStats, type ConversionStats } from './utils/conversion-stats';

/** How the API expects its credential. Becomes HEADERS, DEFAULTS and SECURITY. */
export type GraphQLAuth =
  | { type: 'bearer' }
  | { type: 'basic' }
  | { type: 'apiKey'; header: string };

export interface GraphQLConvertOptions {
  /** Full endpoint URL, e.g. https://api.github.com/graphql. Split into DEFAULTS.w_base_url and GRAPHQL.ENDPOINT. */
  endpoint?: string;
  /** A GraphQL document of named queries and mutations (fragments allowed). Each operation becomes a method. */
  operations?: string;
  /** With `operations`, also generate methods for root fields no supplied operation uses. Default false. */
  includeGenerated?: boolean;
  /** Levels of nested fields a generated operation selects (1 = the root field's own scalars). Default 2. */
  depth?: number;
  /** The credential the API expects. Omit for a public API. */
  auth?: GraphQLAuth;
  /** First segment of each CANONICAL_ID. Defaults to the endpoint host (api.github.com -> github), else "graphql". */
  namespace?: string;
}

type OperationType = 'query' | 'mutation';

/** One operation ready to become a method. */
interface PreparedOperation {
  name: string;
  type: OperationType;
  document: string;
  node: OperationDefinitionNode;
  /** The document the operation came from, for its fragment definitions. */
  source: DocumentNode;
  /** Set for operations generated from a root field. */
  generatedFrom?: GraphQLField<unknown, unknown>;
}

const CONVERTER = 'graphql-to-wrekenfile';

/** Wrekenfile primitive for each built-in GraphQL scalar. Custom scalars are ANY, with FORMAT naming the scalar. */
const BUILT_IN_SCALARS: Record<string, string> = {
  ID: 'STRING',
  String: 'STRING',
  Int: 'INT',
  Float: 'FLOAT',
  Boolean: 'BOOL',
};

// ---------------------------------------------------------------------------
// Schema loading
// ---------------------------------------------------------------------------

/**
 * Builds a schema from SDL text, introspection JSON text, or a parsed
 * introspection result (`{ __schema }` or `{ data: { __schema } }`).
 */
export function loadGraphQLSchema(source: string | object): GraphQLSchema {
  if (source === null || source === undefined || (typeof source !== 'string' && typeof source !== 'object')) {
    throw createConverterError('GraphQL schema must be SDL text or an introspection result', 'INVALID_SCHEMA_TYPE', { converter: CONVERTER });
  }
  let input: string | object = source;
  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) {
      throw createConverterError('GraphQL schema is empty', 'MISSING_SCHEMA', { converter: CONVERTER });
    }
    if (text.startsWith('{')) {
      try {
        input = JSON.parse(text);
      } catch (err: any) {
        throw createConverterError(`Introspection JSON could not be parsed: ${err.message}`, 'INVALID_SCHEMA', { converter: CONVERTER }, err);
      }
    } else {
      try {
        return checkRootTypes(buildSchema(text, { assumeValidSDL: true }));
      } catch (err: any) {
        if (err?.code) throw err;
        throw createConverterError(`GraphQL SDL could not be parsed: ${err.message}`, 'INVALID_SCHEMA', { converter: CONVERTER }, err);
      }
    }
  }
  const obj: any = input;
  const introspection = obj?.__schema ? obj : obj?.data?.__schema ? obj.data : undefined;
  if (!introspection) {
    const why = Array.isArray(obj?.errors) && obj.errors.length > 0
      ? `the introspection response has errors: ${obj.errors.map((e: any) => e?.message).join('; ')}`
      : 'expected an introspection result with __schema (or data.__schema)';
    throw createConverterError(`Not a GraphQL introspection result: ${why}`, 'INVALID_SCHEMA', { converter: CONVERTER });
  }
  try {
    return checkRootTypes(buildClientSchema(introspection));
  } catch (err: any) {
    if (err?.code) throw err;
    throw createConverterError(`Introspection result could not be read: ${err.message}`, 'INVALID_SCHEMA', { converter: CONVERTER }, err);
  }
}

function checkRootTypes(schema: GraphQLSchema): GraphQLSchema {
  if (!schema.getQueryType() && !schema.getMutationType()) {
    throw createConverterError('GraphQL schema has no Query or Mutation type', 'MISSING_ROOT_TYPES', { converter: CONVERTER });
  }
  return schema;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Wrekenfile TYPE for a GraphQL type: lists become []X, objects STRUCT(Name). Non-null is REQUIRED, not part of TYPE. */
function wrekenType(type: GraphQLType): string {
  if (isNonNullType(type)) return wrekenType(type.ofType);
  if (isListType(type)) return `[]${wrekenType(type.ofType)}`;
  if (isScalarType(type)) return BUILT_IN_SCALARS[type.name] ?? 'ANY';
  if (isEnumType(type)) return 'STRING';
  return `STRUCT(${(type as GraphQLNamedType).name})`;
}

/** ENUM for enum types, FORMAT for custom scalars (also for lists of them). */
function applyTypeDetails(target: any, type: GraphQLType): void {
  const named = getNamedType(type);
  if (isEnumType(named)) {
    target.ENUM = named.getValues().map((v) => v.name);
  } else if (isScalarType(named) && !(named.name in BUILT_IN_SCALARS)) {
    target.FORMAT = named.name;
  }
}

function describedField(name: string, type: GraphQLType, required: boolean, description?: string | null, deprecated?: boolean): any {
  const field: any = { name, TYPE: wrekenType(type), REQUIRED: required };
  applyTypeDetails(field, type);
  if (deprecated) field.DEPRECATED = true;
  if (description) field.comment = description;
  return field;
}

/**
 * STRUCTS for every object, interface, union and input object type. Unused
 * ones are pruned later by filterStructsByUsage.
 *
 * Interfaces and unions follow the OpenAPI converter's composition structs:
 * a `__typename` discriminator with an ENUM of the concrete types, and for a
 * union `_COMPOSITION: ONE_OF` with one `variant_<Type>` field per member.
 */
function extractStructs(schema: GraphQLSchema): Record<string, any[]> {
  const structs: Record<string, any[]> = {};
  for (const type of Object.values(schema.getTypeMap())) {
    if (isIntrospectionType(type)) continue;
    if (isObjectType(type) || isInterfaceType(type)) {
      const fields: any[] = [];
      if (isInterfaceType(type)) {
        fields.push({
          name: '__typename',
          TYPE: 'STRING',
          REQUIRED: true,
          ENUM: schema.getPossibleTypes(type).map((t) => t.name),
        });
      }
      for (const f of Object.values(type.getFields())) {
        fields.push(describedField(f.name, f.type, isNonNullType(f.type), f.description, f.deprecationReason != null));
      }
      structs[type.name] = fields.length > 0 ? fields : [{ name: 'value', TYPE: 'ANY', REQUIRED: false }];
    } else if (isUnionType(type)) {
      const members = type.getTypes();
      structs[type.name] = [
        { name: '_COMPOSITION', TYPE: 'ONE_OF', REQUIRED: false },
        { name: '__typename', TYPE: 'STRING', REQUIRED: true, ENUM: members.map((m) => m.name) },
        ...members.map((m) => ({ name: `variant_${m.name}`, TYPE: `STRUCT(${m.name})`, REQUIRED: false })),
      ];
    } else if (isInputObjectType(type)) {
      const fields: any[] = [];
      for (const f of Object.values(type.getFields())) {
        const field = describedField(f.name, f.type, isNonNullType(f.type) && f.defaultValue === undefined, f.description, f.deprecationReason != null);
        if (f.defaultValue !== undefined) field.DEFAULT = f.defaultValue;
        fields.push(field);
      }
      structs[type.name] = fields.length > 0 ? fields : [{ name: 'value', TYPE: 'ANY', REQUIRED: false }];
    }
  }
  return structs;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

function toPascalCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function hasRequiredArgs(field: GraphQLField<unknown, unknown>): boolean {
  return field.args.some((a) => isNonNullType(a.type) && a.defaultValue === undefined);
}

/**
 * Selection set for a generated operation. Leaf fields are always selected;
 * nested objects only while `level < maxDepth`. Fields that are deprecated,
 * need an argument, or (when nested) take any argument are left out: a
 * generated operation cannot supply them, and connection fields such as
 * `issues(first:)` usually reject a call without one.
 */
function selectionFor(type: GraphQLNamedType, schema: GraphQLSchema, level: number, maxDepth: number): string {
  if (isLeafType(type)) return '';
  if (isUnionType(type)) {
    // Members share one response object, so a field name another member
    // already uses with a different type (String! vs String) is aliased.
    const responseTypes = new Map<string, string>();
    const parts = ['__typename'];
    for (const member of type.getTypes()) {
      parts.push(`... on ${member.name} { ${objectSelection(member, schema, level, maxDepth, responseTypes)} }`);
    }
    return parts.join(' ');
  }
  const fields = objectSelection(type as GraphQLObjectType | GraphQLInterfaceType, schema, level, maxDepth);
  return isInterfaceType(type) && fields !== '__typename' ? `__typename ${fields}` : fields;
}

function objectSelection(
  type: GraphQLObjectType | GraphQLInterfaceType,
  schema: GraphQLSchema,
  level: number,
  maxDepth: number,
  responseTypes?: Map<string, string>
): string {
  const parts: string[] = [];
  for (const f of Object.values(type.getFields())) {
    if (f.name.startsWith('__') || f.deprecationReason != null || hasRequiredArgs(f)) continue;
    const named = getNamedType(f.type);
    let sub = '';
    if (!isLeafType(named)) {
      if (level >= maxDepth || f.args.length > 0) continue;
      sub = selectionFor(named, schema, level + 1, maxDepth);
      if (!sub) continue;
    }
    let responseName = f.name;
    if (responseTypes) {
      const typeString = String(f.type);
      const earlier = responseTypes.get(f.name);
      if (earlier !== undefined && earlier !== typeString) {
        responseName = `${type.name.charAt(0).toLowerCase()}${type.name.slice(1)}${toPascalCase(f.name)}`;
      } else {
        responseTypes.set(f.name, typeString);
      }
    }
    const head = responseName === f.name ? f.name : `${responseName}: ${f.name}`;
    parts.push(sub ? `${head} { ${sub} }` : head);
  }
  return parts.length > 0 ? parts.join(' ') : '__typename';
}

/** Builds the operation document for one root field. Optional arguments become optional variables. */
function generateOperationText(
  opType: OperationType,
  opName: string,
  field: GraphQLField<unknown, unknown>,
  schema: GraphQLSchema,
  maxDepth: number
): string {
  const varDefs: string[] = [];
  const args: string[] = [];
  for (const arg of field.args) {
    // An argument with a default may be omitted, so its variable is nullable
    // and the server applies the default.
    const varType = arg.defaultValue !== undefined && isNonNullType(arg.type) ? arg.type.ofType : arg.type;
    varDefs.push(`$${arg.name}: ${String(varType)}`);
    args.push(`${arg.name}: $${arg.name}`);
  }
  const vars = varDefs.length > 0 ? `(${varDefs.join(', ')})` : '';
  const callArgs = args.length > 0 ? `(${args.join(', ')})` : '';
  const sel = selectionFor(getNamedType(field.type), schema, 1, maxDepth);
  const body = sel ? `${field.name}${callArgs} { ${sel} }` : `${field.name}${callArgs}`;
  return `${opType} ${opName}${vars} { ${body} }`;
}

function rootTypeFor(schema: GraphQLSchema, opType: string): GraphQLObjectType | null | undefined {
  if (opType === 'query') return schema.getQueryType();
  if (opType === 'mutation') return schema.getMutationType();
  return undefined;
}

/** Root fields an operation selects, through inline fragments and fragment spreads. */
function rootFields(
  selectionSet: SelectionSetNode,
  fragments: Record<string, FragmentDefinitionNode>,
  seen: Set<string> = new Set()
): Array<{ responseKey: string; fieldName: string }> {
  const out: Array<{ responseKey: string; fieldName: string }> = [];
  for (const sel of selectionSet.selections) {
    if (sel.kind === Kind.FIELD) {
      out.push({ responseKey: sel.alias?.value ?? sel.name.value, fieldName: sel.name.value });
    } else if (sel.kind === Kind.INLINE_FRAGMENT) {
      out.push(...rootFields(sel.selectionSet, fragments, seen));
    } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
      const name = sel.name.value;
      if (seen.has(name) || !fragments[name]) continue;
      seen.add(name);
      out.push(...rootFields(fragments[name].selectionSet, fragments, seen));
    }
  }
  return out;
}

function fragmentsOf(doc: DocumentNode): Record<string, FragmentDefinitionNode> {
  const fragments: Record<string, FragmentDefinitionNode> = {};
  for (const def of doc.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) fragments[def.name.value] = def;
  }
  return fragments;
}

function validationMessage(errors: readonly { message: string }[]): string {
  return errors.map((e) => e.message).join('; ');
}

/**
 * The operations in a user-supplied document, each printed on its own with
 * only the fragments it uses. The whole document must be valid against the
 * schema, and every operation must be named.
 */
function prepareSuppliedOperations(schema: GraphQLSchema, text: string): PreparedOperation[] {
  let doc: DocumentNode;
  try {
    doc = parse(text);
  } catch (err: any) {
    throw createConverterError(`GraphQL operations could not be parsed: ${err.message}`, 'INVALID_OPERATIONS', { converter: CONVERTER }, err);
  }
  const errors = validate(schema, doc);
  if (errors.length > 0) {
    throw createConverterError(`GraphQL operations do not match the schema: ${validationMessage(errors)}`, 'INVALID_OPERATIONS', { converter: CONVERTER });
  }
  const operations = doc.definitions.filter((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
  if (operations.length === 0) {
    throw createConverterError('GraphQL operations document has no query or mutation', 'MISSING_OPERATIONS', { converter: CONVERTER });
  }
  const anonymous = operations.filter((op) => !op.name);
  if (anonymous.length > 0) {
    throw createConverterError('Every GraphQL operation needs a name: it identifies the method', 'INVALID_OPERATIONS', { converter: CONVERTER });
  }
  const separated = separateOperations(doc);
  const prepared: PreparedOperation[] = [];
  for (const op of operations) {
    const name = op.name!.value;
    if (op.operation !== 'query' && op.operation !== 'mutation') {
      console.warn(`Skipping ${op.operation} ${name}: GraphQL subscriptions are not supported yet`);
      continue;
    }
    prepared.push({ name, type: op.operation, document: print(separated[name]), node: op, source: doc });
  }
  return prepared;
}

/** One operation per root field of Query and Mutation, skipping fields in `covered`. */
function generateOperations(
  schema: GraphQLSchema,
  maxDepth: number,
  covered: Set<string>,
  takenNames: Set<string>
): PreparedOperation[] {
  const prepared: PreparedOperation[] = [];
  for (const opType of ['query', 'mutation'] as const) {
    const root = rootTypeFor(schema, opType);
    if (!root) continue;
    for (const field of Object.values(root.getFields())) {
      if (field.name.startsWith('__') || covered.has(`${opType}.${field.name}`)) continue;
      let name = toPascalCase(field.name);
      if (takenNames.has(name)) name = `${name}${opType === 'mutation' ? 'Mutation' : 'Query'}`;
      for (let n = 2; takenNames.has(name); n++) name = `${toPascalCase(field.name)}${n}`;
      const text = generateOperationText(opType, name, field, schema, maxDepth);
      let doc: DocumentNode;
      try {
        doc = parse(text);
      } catch (err: any) {
        console.warn(`Skipping ${opType} ${field.name}: generated operation could not be parsed (${err.message})`);
        continue;
      }
      const errors = validate(schema, doc);
      if (errors.length > 0) {
        console.warn(`Skipping ${opType} ${field.name}: generated operation is not valid (${validationMessage(errors)})`);
        continue;
      }
      takenNames.add(name);
      const node = doc.definitions[0] as OperationDefinitionNode;
      prepared.push({ name, type: opType, document: print(doc), node, source: doc, generatedFrom: field });
    }
  }
  return prepared;
}

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

function firstSentence(text: string): string {
  const line = text.trim().split(/\n/)[0].trim();
  const m = line.match(/^(.+?[.!?])(\s|$)/);
  return (m ? m[1] : line).slice(0, 200);
}

function humanize(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .trim();
}

/** INPUTS from an operation's variable definitions. */
function variableInputs(schema: GraphQLSchema, op: PreparedOperation): any[] {
  const argDescriptions: Record<string, string | null | undefined> = {};
  for (const arg of op.generatedFrom?.args ?? []) argDescriptions[arg.name] = arg.description;
  const inputs: any[] = [];
  for (const def of op.node.variableDefinitions ?? []) {
    const name = def.variable.name.value;
    const type = typeFromAST(schema, def.type) as GraphQLInputType;
    const input: any = {
      TYPE: wrekenType(type),
      REQUIRED: def.type.kind === Kind.NON_NULL_TYPE && !def.defaultValue,
      LOCATION: LOCATION_VARIABLE,
      GRAPHQL_TYPE: print(def.type),
    };
    applyTypeDetails(input, type);
    // A generated operation leaves an argument's default to the server; record it.
    const arg = op.generatedFrom?.args.find((a) => a.name === name);
    const defaultValue = def.defaultValue ? valueFromAST(def.defaultValue, type) : arg?.defaultValue;
    if (defaultValue !== undefined) input.DEFAULT = defaultValue;
    if (argDescriptions[name]) input.DESC = argDescriptions[name];
    inputs.push({ [name]: input });
  }
  return inputs;
}

/** Fields of the operation's `data` object: one per root response key. */
function dataFields(schema: GraphQLSchema, op: PreparedOperation): any[] {
  const root = rootTypeFor(schema, op.type)!;
  const rootFieldDefs = root.getFields();
  const fields: any[] = [];
  const seen = new Set<string>();
  for (const { responseKey, fieldName } of rootFields(op.node.selectionSet, fragmentsOf(op.source))) {
    if (seen.has(responseKey)) continue;
    seen.add(responseKey);
    if (fieldName === '__typename') {
      fields.push({ name: responseKey, TYPE: 'STRING', REQUIRED: true });
      continue;
    }
    const def = rootFieldDefs[fieldName];
    if (!def) continue;
    fields.push(describedField(responseKey, def.type, isNonNullType(def.type), def.description, def.deprecationReason != null));
  }
  return fields;
}

function returnsList(schema: GraphQLSchema, op: PreparedOperation): boolean {
  const root = rootTypeFor(schema, op.type)!;
  const first = rootFields(op.node.selectionSet, fragmentsOf(op.source)).find((f) => f.fieldName !== '__typename');
  const def = first ? root.getFields()[first.fieldName] : undefined;
  if (!def) return false;
  const type = isNonNullType(def.type) ? def.type.ofType : def.type;
  return isListType(type) || /Connection$/.test(getNamedType(type).name);
}

/** A struct name not already used by the schema or an earlier operation. */
function uniqueStructName(base: string, taken: Set<string>): string {
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}${n}`;
  taken.add(name);
  return name;
}

function authFor(auth: GraphQLAuth | undefined): { placement: AuthPlacement; security?: any[] } {
  if (!auth) return { placement: emptyAuthPlacement() };
  let schemeName: string;
  let scheme: any;
  if (auth.type === 'bearer') {
    schemeName = 'bearerAuth';
    scheme = { type: 'http', scheme: 'bearer' };
  } else if (auth.type === 'basic') {
    schemeName = 'basicAuth';
    scheme = { type: 'http', scheme: 'basic' };
  } else if (auth.type === 'apiKey' && typeof auth.header === 'string' && auth.header.trim()) {
    schemeName = 'apiKeyAuth';
    scheme = { type: 'apiKey', in: 'header', name: auth.header.trim() };
  } else {
    throw createConverterError('auth must be bearer, basic, or apiKey with a header name', 'INVALID_AUTH', { converter: CONVERTER });
  }
  return { placement: openApiSchemePlacement(scheme), security: [{ [schemeName]: scheme }] };
}

function splitEndpoint(endpoint: string | undefined): { baseUrl: string; path: string } {
  if (endpoint === undefined || endpoint === '') {
    return { baseUrl: DEFAULT_BASE_URL, path: DEFAULT_GRAPHQL_ENDPOINT };
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw createConverterError(`endpoint must be an absolute URL, got '${endpoint}'`, 'INVALID_ENDPOINT', { converter: CONVERTER });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw createConverterError(`endpoint must be an http(s) URL, got '${endpoint}'`, 'INVALID_ENDPOINT', { converter: CONVERTER });
  }
  if (url.search || url.hash) {
    throw createConverterError('endpoint must not have a query string or fragment', 'INVALID_ENDPOINT', { converter: CONVERTER });
  }
  return { baseUrl: url.origin, path: url.pathname || '/' };
}

function generateWrekenfile(schemaSource: string | object, options: GraphQLConvertOptions = {}): string {
  try {
    const schema = loadGraphQLSchema(schemaSource);
    const depth = options.depth ?? DEFAULT_GRAPHQL_DEPTH;
    if (!Number.isInteger(depth) || depth < 1) {
      throw createConverterError(`depth must be a whole number of at least 1, got ${depth}`, 'INVALID_DEPTH', { converter: CONVERTER });
    }
    const { baseUrl, path } = splitEndpoint(options.endpoint);
    const { placement, security } = authFor(options.auth);

    // Operations: supplied ones first, then generated ones for the root fields
    // they leave out (all root fields when none are supplied).
    const operations: PreparedOperation[] = [];
    if (options.operations !== undefined) {
      operations.push(...prepareSuppliedOperations(schema, options.operations));
    }
    if (options.operations === undefined || options.includeGenerated) {
      const covered = new Set<string>();
      for (const op of operations) {
        for (const f of rootFields(op.node.selectionSet, fragmentsOf(op.source))) covered.add(`${op.type}.${f.fieldName}`);
      }
      operations.push(...generateOperations(schema, depth, covered, new Set(operations.map((op) => op.name))));
    }
    if (operations.length === 0) {
      throw createConverterError('No queries or mutations to convert', 'MISSING_OPERATIONS', { converter: CONVERTER });
    }

    const structs = extractStructs(schema);
    const takenStructNames = new Set(Object.keys(structs));
    const errorStruct = uniqueStructName('GraphQL_Error', takenStructNames);
    const errorLocationStruct = uniqueStructName('GraphQL_ErrorLocation', takenStructNames);
    structs[errorLocationStruct] = [
      { name: 'line', TYPE: 'INT', REQUIRED: true },
      { name: 'column', TYPE: 'INT', REQUIRED: true },
    ];
    structs[errorStruct] = [
      { name: 'message', TYPE: 'STRING', REQUIRED: true, comment: 'What went wrong' },
      { name: 'locations', TYPE: `[]STRUCT(${errorLocationStruct})`, REQUIRED: false, comment: 'Where in the operation document' },
      { name: 'path', TYPE: '[]ANY', REQUIRED: false, comment: 'Response path of the field that failed (names and list indexes)' },
      { name: 'extensions', TYPE: 'map[STRING]ANY', REQUIRED: false, comment: 'Provider-specific details, such as an error code' },
    ];

    const methods: Record<string, any> = {};
    const namespace = options.namespace || (options.endpoint ? new URL(options.endpoint).hostname : '') || 'graphql';
    const canonicalInputs: MethodCanonicalInput[] = [];

    for (const op of operations) {
      const alias = `${op.type} ${op.name}`;
      const source = op.generatedFrom;
      // A supplied operation's name says what it does ("GetRepository"); a
      // generated one is named after its root field, so use the field's description.
      let summary: string;
      if (!source) summary = humanize(op.name);
      else if (source.description) summary = firstSentence(source.description);
      else summary = `${op.type === 'query' ? 'Query' : 'Mutation'} ${source.name}`;
      const methodDef: any = { SUMMARY: summary };
      const rootDescriptions = source
        ? [source.description]
        : rootFields(op.node.selectionSet, fragmentsOf(op.source))
            .map((f) => rootTypeFor(schema, op.type)?.getFields()[f.fieldName]?.description);
      const desc = rootDescriptions.filter(Boolean).join('\n\n');
      if (desc && desc !== methodDef.SUMMARY) methodDef.DESC = desc;
      if (source?.deprecationReason != null) methodDef.DEPRECATED = true;

      methodDef.GRAPHQL = {
        ENDPOINT: path,
        OPERATION: op.type,
        OPERATION_NAME: op.name,
        DOCUMENT: op.document,
        HEADERS: { ...placement.headers },
        CONTENT_TYPE: CONTENT_TYPE_JSON,
        ACCEPT: CONTENT_TYPE_JSON,
      };
      if (security) methodDef.SECURITY = security;
      methodDef.EXECUTION = { KIND: EXECUTION_KIND_GRAPHQL, MODE: EXECUTION_MODE_SYNC };

      const inputs = variableInputs(schema, op);
      if (inputs.length > 0) methodDef.INPUTS = inputs;

      const dataStruct = uniqueStructName(`${op.name}_Data`, takenStructNames);
      const fields = dataFields(schema, op);
      structs[dataStruct] = fields.length > 0 ? fields : [{ name: 'value', TYPE: 'ANY', REQUIRED: false }];
      methodDef.RETURNS = [{ RETURNTYPE: `STRUCT(${dataStruct})`, RETURNVAR: 'data', STATUS: 200 }];
      methodDef.ERRORS = [{
        TYPE: `STRUCT(${errorStruct})`,
        STATUS: 200,
        WHEN: 'The response has an errors list (data may be partial or null)',
      }];

      methods[alias] = methodDef;
      canonicalInputs.push({
        methodId: alias,
        existingCanonicalId: computeGraphQLCanonicalId(namespace, op.type, op.name, returnsList(schema, op)),
      });
    }

    // Collisions get a counter suffix, as for HTTP methods.
    const canonicalIdMap = resolveCanonicalIds(canonicalInputs, namespace);
    const renamed: Record<string, any> = {};
    for (const [alias, methodDef] of Object.entries(methods)) {
      const canonicalId = (canonicalIdMap.get(alias) || alias).replace(/-/g, '_');
      methodDef.CANONICAL_ID = canonicalId;
      methodDef.RETURNS[0].RETURNVAR = canonicalId.replace(/\./g, '_');
      renamed[canonicalId] = methodDef;
    }

    const wrekenfile: any = {
      VERSION: WREKENFILE_VERSION,
      DEFAULTS: { ...placement.defaults, w_base_url: baseUrl.replace(/\/$/, '') },
      METHODS: renamed,
      STRUCTS: structs,
    };
    filterStructsByUsage(wrekenfile);
    return generateYamlString(wrekenfile);
  } catch (err: any) {
    logError(err, { converter: CONVERTER });
    if (err.code && (err.code.startsWith('INVALID_') || err.code.startsWith('MISSING_'))) {
      throw err;
    }
    throw createConverterError(
      `Failed to generate Wrekenfile from GraphQL schema: ${err.message}`,
      'GENERATION_FAILED',
      { converter: CONVERTER },
      err
    );
  }
}

/**
 * Generate a Wrekenfile and return both the YAML string and conversion stats.
 */
function generateWrekenfileWithStats(
  schemaSource: string | object,
  options: GraphQLConvertOptions = {}
): { yaml: string; stats: ConversionStats } {
  const yaml = generateWrekenfile(schemaSource, options);
  const stats = computeConversionStats(load(yaml));
  return { yaml, stats };
}

export { generateWrekenfile, generateWrekenfileWithStats };
