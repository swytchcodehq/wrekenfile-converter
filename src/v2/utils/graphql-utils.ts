/**
 * Helpers over the graphql package that give the same result on graphql 16
 * and 17.
 *
 * - Defaults: graphql 16 keeps an argument's or input field's default in
 *   `defaultValue`. graphql 17 keeps it in `default` ({ value } or
 *   { literal }) and leaves the deprecated `defaultValue` unset for schemas
 *   built from SDL or introspection.
 * - Literals: valueFromAST is deprecated in 17 and its replacement,
 *   coerceInputLiteral, does not exist in 16, so literals are read here, the
 *   way graphql 16's valueFromAST reads them for built-in types.
 * - Descriptions: graphql 17 parses descriptions on operations, variables and
 *   fragments. A server on graphql 16 rejects them, so they are kept out of a
 *   document that is sent.
 */
import {
  getNullableType,
  isInputObjectType,
  isListType,
  isScalarType,
  Kind,
  visit,
  type ConstValueNode,
  type DocumentNode,
  type GraphQLInputType,
  type ValueNode,
} from 'graphql';

/** An argument or input field, as graphql 16 or 17 types it. */
interface InputValueLike {
  type: GraphQLInputType;
  defaultValue?: unknown;
  default?: { value?: unknown; literal?: ConstValueNode } | undefined;
}

/** Whether an argument or input field has a default value (it may then be omitted). */
export function hasDefault(input: InputValueLike): boolean {
  return input.default !== undefined || input.defaultValue !== undefined;
}

/** The default value of an argument or input field, or undefined when it has none. */
export function defaultOf(input: InputValueLike): unknown {
  const fromDefault = input.default;
  if (fromDefault !== undefined) {
    return fromDefault.literal !== undefined ? literalValue(fromDefault.literal, input.type) : fromDefault.value;
  }
  return input.defaultValue;
}

/**
 * The value a constant literal stands for. With a type, an item where a list
 * is expected becomes a one-item list and an Int literal for an ID becomes a
 * string, as GraphQL input coercion does. Variables have no constant value.
 */
export function literalValue(node: ValueNode, type?: GraphQLInputType): unknown {
  const t = type ? getNullableType(type) : undefined;
  if (t && isListType(t)) {
    if (node.kind === Kind.NULL) return null;
    const items = node.kind === Kind.LIST ? node.values : [node];
    return items.map((item) => literalValue(item, t.ofType));
  }
  switch (node.kind) {
    case Kind.INT:
      return t && isScalarType(t) && t.name === 'ID' ? node.value : parseInt(node.value, 10);
    case Kind.FLOAT:
      return parseFloat(node.value);
    case Kind.STRING:
    case Kind.ENUM:
    case Kind.BOOLEAN:
      return node.value;
    case Kind.NULL:
      return null;
    case Kind.LIST:
      return node.values.map((item) => literalValue(item));
    case Kind.OBJECT: {
      const out: Record<string, unknown> = {};
      if (!t || !isInputObjectType(t)) {
        for (const f of node.fields) out[f.name.value] = literalValue(f.value);
        return out;
      }
      // In the input type's field order, with defaults for fields the literal
      // leaves out, as input coercion produces it.
      const given = new Map(node.fields.map((f) => [f.name.value, f.value]));
      for (const field of Object.values(t.getFields())) {
        const value = given.get(field.name);
        if (value !== undefined) out[field.name] = literalValue(value, field.type);
        else if (hasDefault(field)) out[field.name] = defaultOf(field);
      }
      return out;
    }
    default:
      return undefined;
  }
}

/**
 * Whether a default holds an integer that a JSON number cannot carry exactly
 * (past Number.MAX_SAFE_INTEGER, e.g. a BigInt scalar). Such a default is left
 * out: the server then applies the declared one, digit for digit.
 */
export function hasUnsafeInteger(value: unknown): boolean {
  if (typeof value === 'number') return Number.isInteger(value) && !Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.some(hasUnsafeInteger);
  if (value !== null && typeof value === 'object') return Object.values(value).some(hasUnsafeInteger);
  return false;
}

/** The description of an operation, variable or fragment node (graphql 17 only), or undefined. */
export function nodeDescription(node: object): string | undefined {
  const description = (node as { description?: { value?: string } }).description;
  return typeof description?.value === 'string' && description.value.trim() ? description.value.trim() : undefined;
}

/**
 * The document as it is sent: without descriptions on operations, variables
 * and fragments, and with block strings ('"""') printed as escaped strings of
 * the same value, so that the document has no string content spread over
 * lines that YAML clean-up could change.
 */
export function documentForSending(doc: DocumentNode): DocumentNode {
  const strip = (node: object) => ('description' in node ? { ...node, description: undefined } : undefined);
  return visit(doc, {
    OperationDefinition: strip,
    VariableDefinition: strip,
    FragmentDefinition: strip,
    StringValue: (node) => (node.block ? { ...node, block: false } : undefined),
  });
}
