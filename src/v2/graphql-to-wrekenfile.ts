// graphql-to-wrekenfile.ts
// Converts a GraphQL schema (SDL or an introspection result) to Wrekenfile v2.2.0.
//
// The converter only reads what it is given: it never sends an introspection
// query. Each query and mutation becomes one method that carries its own
// operation document in a GRAPHQL block, with the document's variables as
// INPUTS (LOCATION: variable). Operations come from a user-supplied document,
// or are generated from the schema's root fields, or both.
//
// Works with graphql 16 and 17: version differences go through ./utils/graphql-utils.

import { load } from 'js-yaml';
import {
  buildClientSchema,
  buildSchema,
  getNamedType,
  GraphQLSchema,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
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
  SchemaMetaFieldDef,
  typeFromAST,
  TypeMetaFieldDef,
  validate,
  validateSchema,
  type DirectiveNode,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLField,
  type GraphQLInputType,
  type GraphQLInterfaceType,
  type GraphQLNamedType,
  type GraphQLObjectType,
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
  MAX_GENERATED_SELECTION_LENGTH,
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
import { generateGraphQLSummary } from './utils/summary-utils';
import { defaultOf, documentForSending, hasDefault, hasUnsafeInteger, literalValue, nodeDescription } from './utils/graphql-utils';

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
type AnyField = GraphQLField<unknown, unknown>;

/** A root field an operation selects, and the key it has in `data`. */
interface RootField {
  responseKey: string;
  fieldName: string;
  /** Selected under @skip or @include, so it may be missing from `data`. */
  conditional: boolean;
}

/** One operation ready to become a method. */
interface PreparedOperation {
  name: string;
  type: OperationType;
  /** The document sent to the server: this operation and the fragments it uses. */
  document: string;
  node: OperationDefinitionNode;
  /** Root fields it selects, through fragments. */
  roots: RootField[];
  /** The operation's own description (graphql 17 documents only). */
  description?: string;
  /** Set for operations generated from a root field. */
  generatedFrom?: AnyField;
}

const CONVERTER = 'graphql-to-wrekenfile';

/** Wrekenfile primitive for each built-in GraphQL scalar. Custom scalars are ANY, with FORMAT naming the scalar. */
const BUILT_IN_SCALARS = new Map<string, string>([
  ['ID', 'STRING'],
  ['String', 'STRING'],
  ['Int', 'INT'],
  ['Float', 'FLOAT'],
  ['Boolean', 'BOOL'],
]);

/**
 * Whether a Query field is one of Apollo Federation's router fields, which
 * only a federation router calls: `_service: _Service!` and
 * `_entities(representations: [_Any!]!): [_Entity]!`. No method is generated
 * for them. A field that only shares the name is converted as usual.
 */
function isFederationRouterField(field: AnyField): boolean {
  const returns = getNamedType(field.type).name;
  if (field.name === '_service') return returns === '_Service';
  if (field.name === '_entities') return returns === '_Entity' && field.args.some((a) => a.name === 'representations');
  return false;
}

/** A struct with no fields still needs one, so that it can be referenced. */
const PLACEHOLDER_FIELDS = (): any[] => [{ name: 'value', TYPE: 'ANY', REQUIRED: false }];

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
    const text = input.replace(/^\uFEFF/, '').trim();
    if (!text) {
      throw createConverterError('GraphQL schema is empty', 'MISSING_SCHEMA', { converter: CONVERTER });
    }
    if (!text.startsWith('{')) {
      return buildOrThrow(() => buildSchema(text, { assumeValidSDL: true }), 'GraphQL SDL could not be parsed');
    }
    try {
      input = JSON.parse(text);
    } catch (err: any) {
      throw createConverterError(`Introspection JSON could not be parsed: ${err.message}`, 'INVALID_SCHEMA', { converter: CONVERTER }, err);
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
  return buildOrThrow(() => buildClientSchema(introspection), 'Introspection result could not be read');
}

/**
 * Builds the schema and checks that it has a root type. A schema that builds
 * but breaks a GraphQL type-system rule is still converted, with a warning:
 * it is the provider's schema and their server serves it. graphql 17 also
 * added rules that well-known schemas break (GitHub and Shopify deprecate
 * `id` on types whose Node interface does not), and validate() refuses every
 * document against a schema that fails its rules, so the schema is marked
 * valid instead. Documents are still validated against it.
 */
function buildOrThrow(build: () => GraphQLSchema, failure: string): GraphQLSchema {
  let schema: GraphQLSchema;
  try {
    schema = build();
  } catch (err: any) {
    throw createConverterError(`${failure}: ${err.message}`, 'INVALID_SCHEMA', { converter: CONVERTER }, err);
  }
  if (!schema.getQueryType() && !schema.getMutationType()) {
    throw createConverterError('GraphQL schema has no Query or Mutation type', 'MISSING_ROOT_TYPES', { converter: CONVERTER });
  }
  const problems = validateSchema(schema);
  if (problems.length === 0) return schema;
  console.warn(
    `GraphQL schema breaks ${problems.length} type-system rule(s), converting it anyway. First: ${problems[0].message}`
  );
  return new GraphQLSchema({ ...schema.toConfig(), assumeValid: true });
}

// ---------------------------------------------------------------------------
// Types and STRUCTS
// ---------------------------------------------------------------------------

/** Wrekenfile TYPE for a GraphQL type: lists become []X, objects STRUCT(Name). Non-null is REQUIRED, not part of TYPE. */
function wrekenType(type: GraphQLType): string {
  if (isNonNullType(type)) return wrekenType(type.ofType);
  if (isListType(type)) return `[]${wrekenType(type.ofType)}`;
  if (isScalarType(type)) return BUILT_IN_SCALARS.get(type.name) ?? 'ANY';
  if (isEnumType(type)) return 'STRING';
  return `STRUCT(${(type as GraphQLNamedType).name})`;
}

/** ENUM for enum types, FORMAT for custom scalars (also for lists of them). */
function applyTypeDetails(target: any, type: GraphQLType): void {
  const named = getNamedType(type);
  if (isEnumType(named)) {
    target.ENUM = named.getValues().map((v) => v.name);
  } else if (isScalarType(named) && !BUILT_IN_SCALARS.has(named.name)) {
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
 * STRUCTS for every object, interface, union and input object type, the
 * introspection types included (an operation may select `__schema`). Unused
 * ones are pruned later by filterStructsByUsage.
 *
 * Interfaces and unions follow the OpenAPI converter's composition structs:
 * a `__typename` discriminator with an ENUM of the concrete types, and for a
 * union `_COMPOSITION: ONE_OF` with one `variant_<Type>` field per member.
 */
function extractStructs(schema: GraphQLSchema): Record<string, any[]> {
  const structs: Record<string, any[]> = {};
  for (const type of Object.values(schema.getTypeMap())) {
    let fields: any[];
    if (isObjectType(type) || isInterfaceType(type)) {
      fields = isInterfaceType(type)
        ? [{ name: '__typename', TYPE: 'STRING', REQUIRED: true, ENUM: schema.getPossibleTypes(type).map((t) => t.name) }]
        : [];
      for (const f of Object.values<AnyField>(type.getFields())) {
        fields.push(describedField(f.name, f.type, isNonNullType(f.type), f.description, f.deprecationReason != null));
      }
    } else if (isUnionType(type)) {
      const members = type.getTypes();
      fields = [
        { name: '_COMPOSITION', TYPE: 'ONE_OF', REQUIRED: false },
        { name: '__typename', TYPE: 'STRING', REQUIRED: true, ENUM: members.map((m) => m.name) },
        ...members.map((m) => ({ name: `variant_${m.name}`, TYPE: `STRUCT(${m.name})`, REQUIRED: false })),
      ];
    } else if (isInputObjectType(type)) {
      // A @oneOf input takes exactly one of its fields. Its fields are not
      // alternative types, so it is not a _COMPOSITION: ONE_OF struct of variants.
      const oneOf = (type as { isOneOf?: boolean }).isOneOf === true;
      fields = [];
      for (const f of Object.values(type.getFields())) {
        const comment = oneOf
          ? [`Set exactly one field of ${type.name} (@oneOf).`, f.description].filter(Boolean).join(' ')
          : f.description;
        const field = describedField(f.name, f.type, isNonNullType(f.type) && !hasDefault(f), comment, f.deprecationReason != null);
        const value = defaultOf(f);
        if (value !== undefined && !hasUnsafeInteger(value)) field.DEFAULT = value;
        fields.push(field);
      }
    } else {
      continue;
    }
    structs[type.name] = fields.length > 0 ? fields : PLACEHOLDER_FIELDS();
  }
  return structs;
}

/** GraphQL_Error and GraphQL_ErrorLocation, renamed if the schema already uses those names. Returns the error struct's name. */
function addErrorStructs(structs: Record<string, any[]>, taken: Set<string>): string {
  const errorStruct = uniqueName('GraphQL_Error', taken);
  const locationStruct = uniqueName('GraphQL_ErrorLocation', taken);
  structs[locationStruct] = [
    { name: 'line', TYPE: 'INT', REQUIRED: true },
    { name: 'column', TYPE: 'INT', REQUIRED: true },
  ];
  structs[errorStruct] = [
    { name: 'message', TYPE: 'STRING', REQUIRED: true, comment: 'What went wrong' },
    { name: 'locations', TYPE: `[]STRUCT(${locationStruct})`, REQUIRED: false, comment: 'Where in the operation document' },
    { name: 'path', TYPE: '[]ANY', REQUIRED: false, comment: 'Response path of the field that failed (names and list indexes)' },
    { name: 'extensions', TYPE: 'map[STRING]ANY', REQUIRED: false, comment: 'Provider-specific details, such as an error code' },
  ];
  return errorStruct;
}

/** `base`, or `base2`, `base3`... when taken. The name returned is marked taken. */
function uniqueName(base: string, taken: Set<string>): string {
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}${n}`;
  taken.add(name);
  return name;
}

// ---------------------------------------------------------------------------
// Generated operations
// ---------------------------------------------------------------------------

function toPascalCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function hasRequiredArgs(field: AnyField): boolean {
  return field.args.some((a) => isNonNullType(a.type) && !hasDefault(a));
}

/** Thrown while building a selection that has grown past its budget. */
class SelectionTooLarge extends Error {}

/** A selection being built: how much it may still grow, and whether depth left a field out. */
interface SelectionBudget {
  /** Characters of field names it may still add. */
  remaining: number;
  /** Set when an object field was left out for depth: a deeper selection would differ. */
  cut: boolean;
}

/**
 * Selection set for a generated operation. Leaf fields are always selected;
 * nested objects only while `level < maxDepth`. Fields that are deprecated,
 * need an argument, or (when nested) take any argument are left out: a
 * generated operation cannot supply them, and connection fields such as
 * `issues(first:)` usually reject a call without one.
 */
function selectionFor(type: GraphQLNamedType, level: number, maxDepth: number, budget: SelectionBudget): string {
  if (isLeafType(type)) return '';
  if (isUnionType(type)) {
    // Members share one response object: a field another member already
    // selects with a different type (String! vs String) would make the
    // document invalid, so the later member leaves it out. Aliasing it
    // instead would put a key in the response that no STRUCT declares.
    const responseTypes = new Map<string, string>();
    const parts = ['__typename'];
    for (const member of type.getTypes()) {
      parts.push(`... on ${member.name} { ${objectSelection(member, level, maxDepth, budget, responseTypes)} }`);
    }
    return parts.join(' ');
  }
  const fields = objectSelection(type as GraphQLObjectType | GraphQLInterfaceType, level, maxDepth, budget);
  return isInterfaceType(type) && fields !== '__typename' ? `__typename ${fields}` : fields;
}

function objectSelection(
  type: GraphQLObjectType | GraphQLInterfaceType,
  level: number,
  maxDepth: number,
  budget: SelectionBudget,
  responseTypes?: Map<string, string>
): string {
  const parts: string[] = [];
  for (const f of Object.values<AnyField>(type.getFields())) {
    if (f.name.startsWith('__') || f.deprecationReason != null || hasRequiredArgs(f)) continue;
    if (responseTypes) {
      const earlier = responseTypes.get(f.name);
      if (earlier !== undefined && earlier !== String(f.type)) continue;
    }
    const named = getNamedType(f.type);
    let sub = '';
    if (!isLeafType(named)) {
      if (f.args.length > 0) continue;
      if (level >= maxDepth) {
        budget.cut = true;
        continue;
      }
      sub = selectionFor(named, level + 1, maxDepth, budget);
      if (!sub) continue;
    }
    budget.remaining -= f.name.length + 1;
    if (budget.remaining < 0) throw new SelectionTooLarge();
    responseTypes?.set(f.name, String(f.type));
    parts.push(sub ? `${f.name} { ${sub} }` : f.name);
  }
  return parts.length > 0 ? parts.join(' ') : '__typename';
}

/**
 * The operation document for one root field. Optional arguments become
 * optional variables. The selection goes one level deeper at a time up to
 * `maxDepth`, and stops early when depth no longer leaves anything out, or
 * when the next level would pass MAX_GENERATED_SELECTION_LENGTH: then
 * `shallower` is the depth it selects.
 */
function generateOperationText(
  opType: OperationType,
  opName: string,
  field: AnyField,
  maxDepth: number
): { text: string; shallower?: number } {
  const varDefs: string[] = [];
  const args: string[] = [];
  for (const arg of field.args) {
    // A deprecated argument is left out unless the call needs it.
    if (arg.deprecationReason != null && !(isNonNullType(arg.type) && !hasDefault(arg))) continue;
    // An argument with a default may be omitted, so its variable is nullable
    // and the server applies the default.
    const varType = hasDefault(arg) && isNonNullType(arg.type) ? arg.type.ofType : arg.type;
    varDefs.push(`$${arg.name}: ${String(varType)}`);
    args.push(`${arg.name}: $${arg.name}`);
  }
  const vars = varDefs.length > 0 ? `(${varDefs.join(', ')})` : '';
  const callArgs = args.length > 0 ? `(${args.join(', ')})` : '';
  const type = getNamedType(field.type);
  // Depth 1 is the least there is to select, so it has no limit.
  let budget: SelectionBudget = { remaining: Infinity, cut: false };
  let sel = selectionFor(type, 1, 1, budget);
  let shallower: number | undefined;
  for (let depth = 2; depth <= maxDepth && budget.cut; depth++) {
    const next: SelectionBudget = { remaining: MAX_GENERATED_SELECTION_LENGTH, cut: false };
    try {
      sel = selectionFor(type, 1, depth, next);
    } catch (err) {
      if (!(err instanceof SelectionTooLarge)) throw err;
      shallower = depth - 1;
      break;
    }
    budget = next;
  }
  const body = sel ? `${field.name}${callArgs} { ${sel} }` : `${field.name}${callArgs}`;
  return { text: `${opType} ${opName}${vars} { ${body} }`, shallower };
}

/** One operation per root field of Query and Mutation, skipping fields in `covered` (`<type>.<field>`). */
function generateOperations(schema: GraphQLSchema, maxDepth: number, covered: Set<string>, takenNames: Set<string>): PreparedOperation[] {
  const prepared: PreparedOperation[] = [];
  const shallower: string[] = [];
  for (const opType of ['query', 'mutation'] as const) {
    const root = rootTypeFor(schema, opType);
    if (!root) continue;
    for (const field of Object.values<AnyField>(root.getFields())) {
      if (field.name.startsWith('__') || covered.has(`${opType}.${field.name}`)) continue;
      if (opType === 'query' && isFederationRouterField(field)) continue;
      const base = toPascalCase(field.name);
      let name = takenNames.has(base) ? `${base}${opType === 'mutation' ? 'Mutation' : 'Query'}` : base;
      for (let n = 2; takenNames.has(name); n++) name = `${base}${n}`;
      const { text, shallower: depth } = generateOperationText(opType, name, field, maxDepth);
      if (depth !== undefined) shallower.push(`${name} (${depth})`);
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
      prepared.push({ name, type: opType, document: print(doc), node, roots: rootFields(node.selectionSet, {}), generatedFrom: field });
    }
  }
  if (shallower.length > 0) {
    console.warn(
      `${shallower.length} generated operation(s) select fewer levels than depth ${maxDepth}, ` +
        `to stay under ${MAX_GENERATED_SELECTION_LENGTH / 1024} KB of fields: ${shallower.slice(0, 5).join(', ')}` +
        (shallower.length > 5 ? ', ...' : '')
    );
  }
  return prepared;
}

// ---------------------------------------------------------------------------
// Supplied operations
// ---------------------------------------------------------------------------

function rootTypeFor(schema: GraphQLSchema, opType: string): GraphQLObjectType | null | undefined {
  if (opType === 'query') return schema.getQueryType();
  if (opType === 'mutation') return schema.getMutationType();
  return undefined;
}

/** Whether @skip or @include can leave a selection out (a literal that keeps it does not). */
function isConditional(directives: readonly DirectiveNode[] | undefined): boolean {
  return (directives ?? []).some((d) => {
    if (d.name.value !== 'skip' && d.name.value !== 'include') return false;
    const arg = d.arguments?.find((a) => a.name.value === 'if')?.value;
    const keeps = d.name.value === 'include';
    return !(arg?.kind === Kind.BOOLEAN && arg.value === keeps);
  });
}

/** Root fields a selection set selects, through inline fragments and fragment spreads. */
function rootFields(
  selectionSet: SelectionSetNode,
  fragments: Record<string, FragmentDefinitionNode>,
  conditional = false,
  inside: Set<string> = new Set()
): RootField[] {
  const out: RootField[] = [];
  for (const sel of selectionSet.selections) {
    const cond = conditional || isConditional(sel.directives);
    if (sel.kind === Kind.FIELD) {
      out.push({ responseKey: sel.alias?.value ?? sel.name.value, fieldName: sel.name.value, conditional: cond });
    } else if (sel.kind === Kind.INLINE_FRAGMENT) {
      out.push(...rootFields(sel.selectionSet, fragments, cond, inside));
    } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
      // A fragment may be spread more than once (with and without @skip), but not inside itself.
      const name = sel.name.value;
      if (inside.has(name) || !fragments[name]) continue;
      inside.add(name);
      out.push(...rootFields(fragments[name].selectionSet, fragments, cond, inside));
      inside.delete(name);
    }
  }
  return out;
}

/** The definition of a root field, including `__schema` and `__type`, which are not among the type's fields. */
function rootFieldDef(root: GraphQLObjectType, fieldName: string): AnyField | undefined {
  const def = root.getFields()[fieldName];
  if (def) return def;
  if (fieldName === SchemaMetaFieldDef.name) return SchemaMetaFieldDef as AnyField;
  if (fieldName === TypeMetaFieldDef.name) return TypeMetaFieldDef as AnyField;
  return undefined;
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
  if (operations.some((op) => !op.name)) {
    throw createConverterError('Every GraphQL operation needs a name: it identifies the method', 'INVALID_OPERATIONS', { converter: CONVERTER });
  }
  const fragments: Record<string, FragmentDefinitionNode> = {};
  for (const def of doc.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) fragments[def.name.value] = def;
  }
  const separated = separateOperations(documentForSending(doc));
  const prepared: PreparedOperation[] = [];
  for (const op of operations) {
    const name = op.name!.value;
    if (op.operation !== 'query' && op.operation !== 'mutation') {
      console.warn(`Skipping ${op.operation} ${name}: GraphQL subscriptions are not supported yet`);
      continue;
    }
    prepared.push({
      name,
      type: op.operation,
      document: print(separated[name]),
      node: op,
      roots: rootFields(op.selectionSet, fragments),
      description: nodeDescription(op),
    });
  }
  return prepared;
}

/** Supplied operations first, then generated ones for the root fields they leave out (all of them when none are supplied). */
function collectOperations(schema: GraphQLSchema, options: GraphQLConvertOptions, depth: number): PreparedOperation[] {
  const operations = options.operations !== undefined ? prepareSuppliedOperations(schema, options.operations) : [];
  if (options.operations === undefined || options.includeGenerated) {
    const covered = new Set(operations.flatMap((op) => op.roots.map((f) => `${op.type}.${f.fieldName}`)));
    operations.push(...generateOperations(schema, depth, covered, new Set(operations.map((op) => op.name))));
  }
  if (operations.length === 0) {
    throw createConverterError('No queries or mutations to convert', 'MISSING_OPERATIONS', { converter: CONVERTER });
  }
  return operations;
}

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

/** INPUTS from an operation's variable definitions. */
function variableInputs(schema: GraphQLSchema, op: PreparedOperation): any[] {
  const args = new Map((op.generatedFrom?.args ?? []).map((a) => [a.name, a]));
  return (op.node.variableDefinitions ?? []).map((def) => {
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
    const arg = args.get(name);
    const value = def.defaultValue ? literalValue(def.defaultValue, type) : arg ? defaultOf(arg) : undefined;
    if (value !== undefined && !hasUnsafeInteger(value)) input.DEFAULT = value;
    const desc = nodeDescription(def) ?? arg?.description;
    if (desc) input.DESC = desc;
    return { [name]: input };
  });
}

/**
 * Fields of the operation's `data` object: one per root response key. A key
 * is REQUIRED when its field is non-null and at least one selection of it is
 * not under @skip or @include.
 */
function dataFields(root: GraphQLObjectType, op: PreparedOperation): any[] {
  const always = new Set(op.roots.filter((f) => !f.conditional).map((f) => f.responseKey));
  const fields: any[] = [];
  const seen = new Set<string>();
  for (const { responseKey, fieldName } of op.roots) {
    if (seen.has(responseKey)) continue;
    seen.add(responseKey);
    if (fieldName === '__typename') {
      fields.push({ name: responseKey, TYPE: 'STRING', REQUIRED: always.has(responseKey) });
      continue;
    }
    const def = rootFieldDef(root, fieldName);
    if (def) {
      const required = isNonNullType(def.type) && always.has(responseKey);
      fields.push(describedField(responseKey, def.type, required, def.description, def.deprecationReason != null));
    }
  }
  return fields;
}

/** Whether the operation's first root field returns a list or a connection (for the canonical ID's list/get). */
function returnsList(root: GraphQLObjectType, op: PreparedOperation): boolean {
  const first = op.roots.find((f) => f.fieldName !== '__typename');
  const def = first ? rootFieldDef(root, first.fieldName) : undefined;
  if (!def) return false;
  const type = isNonNullType(def.type) ? def.type.ofType : def.type;
  return isListType(type) || /Connection$/.test(getNamedType(type).name);
}

interface MethodContext {
  schema: GraphQLSchema;
  path: string;
  placement: AuthPlacement;
  security?: any[];
  structs: Record<string, any[]>;
  takenStructNames: Set<string>;
  errorStruct: string;
}

/** The method for one operation. Adds its `<Op>_Data` struct to ctx.structs. RETURNVAR is set with the canonical ID. */
function buildMethod(op: PreparedOperation, ctx: MethodContext): any {
  const root = rootTypeFor(ctx.schema, op.type)!;
  const method: any = { SUMMARY: generateGraphQLSummary(op.type, op.name, op.description, op.generatedFrom) };
  const descriptions = op.description
    ? [op.description]
    : op.generatedFrom
      ? [op.generatedFrom.description]
      : op.roots.map((f) => rootFieldDef(root, f.fieldName)?.description);
  const desc = descriptions.filter(Boolean).join('\n\n');
  if (desc && desc !== method.SUMMARY) method.DESC = desc;
  if (op.generatedFrom?.deprecationReason != null) method.DEPRECATED = true;

  method.GRAPHQL = {
    ENDPOINT: ctx.path,
    OPERATION: op.type,
    OPERATION_NAME: op.name,
    DOCUMENT: op.document,
    HEADERS: { ...ctx.placement.headers },
    CONTENT_TYPE: CONTENT_TYPE_JSON,
    ACCEPT: CONTENT_TYPE_JSON,
  };
  if (ctx.security) method.SECURITY = ctx.security;
  method.EXECUTION = { KIND: EXECUTION_KIND_GRAPHQL, MODE: EXECUTION_MODE_SYNC };

  const inputs = variableInputs(ctx.schema, op);
  if (inputs.length > 0) method.INPUTS = inputs;

  const dataStruct = uniqueName(`${op.name}_Data`, ctx.takenStructNames);
  const fields = dataFields(root, op);
  ctx.structs[dataStruct] = fields.length > 0 ? fields : PLACEHOLDER_FIELDS();
  method.RETURNS = [{ RETURNTYPE: `STRUCT(${dataStruct})`, RETURNVAR: 'data', STATUS: 200 }];
  method.ERRORS = [{
    TYPE: `STRUCT(${ctx.errorStruct})`,
    STATUS: 200,
    WHEN: 'The response has an errors list (data may be partial or null)',
  }];
  return method;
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

/** DEFAULTS.w_base_url and GRAPHQL.ENDPOINT from the endpoint URL, and its host for the namespace. */
function splitEndpoint(endpoint: string | undefined): { baseUrl: string; path: string; host?: string } {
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
  return { baseUrl: url.origin, path: url.pathname || '/', host: url.hostname };
}

function generateWrekenfile(schemaSource: string | object, options: GraphQLConvertOptions = {}): string {
  try {
    const schema = loadGraphQLSchema(schemaSource);
    const depth = options.depth ?? DEFAULT_GRAPHQL_DEPTH;
    if (!Number.isInteger(depth) || depth < 1) {
      throw createConverterError(`depth must be a whole number of at least 1, got ${depth}`, 'INVALID_DEPTH', { converter: CONVERTER });
    }
    const { baseUrl, path, host } = splitEndpoint(options.endpoint);
    const { placement, security } = authFor(options.auth);
    const operations = collectOperations(schema, options, depth);

    const structs = extractStructs(schema);
    const takenStructNames = new Set(Object.keys(structs));
    const ctx: MethodContext = {
      schema, path, placement, security, structs, takenStructNames,
      errorStruct: addErrorStructs(structs, takenStructNames),
    };
    const namespace = options.namespace || host || 'graphql';
    const methods = new Map<string, any>();
    const canonicalInputs: MethodCanonicalInput[] = [];
    for (const op of operations) {
      const alias = `${op.type} ${op.name}`;
      methods.set(alias, buildMethod(op, ctx));
      canonicalInputs.push({
        methodId: alias,
        // A generated operation is named after its root field, plus "Mutation" or "Query"
        // when a field of the other root type has the same name: the ID comes from the field.
        existingCanonicalId: computeGraphQLCanonicalId(
          namespace, op.type, op.generatedFrom?.name ?? op.name, returnsList(rootTypeFor(schema, op.type)!, op)
        ),
      });
    }

    // Collisions get a counter suffix, as for HTTP methods.
    const canonicalIdMap = resolveCanonicalIds(canonicalInputs, namespace);
    const byCanonicalId: Record<string, any> = {};
    for (const [alias, method] of methods) {
      const canonicalId = (canonicalIdMap.get(alias) || alias).replace(/-/g, '_');
      method.CANONICAL_ID = canonicalId;
      method.RETURNS[0].RETURNVAR = canonicalId.replace(/\./g, '_');
      byCanonicalId[canonicalId] = method;
    }

    const wrekenfile: any = {
      VERSION: WREKENFILE_VERSION,
      DEFAULTS: { ...placement.defaults, w_base_url: baseUrl.replace(/\/$/, '') },
      METHODS: byCanonicalId,
      STRUCTS: structs,
    };
    filterStructsByUsage(wrekenfile);
    const yaml = generateYamlString(wrekenfile, { keepNull: true });
    assertDocumentsKept(yaml, byCanonicalId);
    return yaml;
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
 * YAML clean-up must not change what the runtime sends: every DOCUMENT reads
 * back exactly as it was written.
 */
function assertDocumentsKept(yaml: string, methods: Record<string, any>): void {
  const written: any = load(yaml);
  for (const [id, method] of Object.entries(methods)) {
    if (written?.METHODS?.[id]?.GRAPHQL?.DOCUMENT !== method.GRAPHQL.DOCUMENT) {
      throw createConverterError(`The operation document of ${id} changed when written as YAML`, 'GENERATION_FAILED', { converter: CONVERTER });
    }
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
