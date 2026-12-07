import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { load as yamlLoad, dump as yamlDump } from 'js-yaml';
import { buildSchema, introspectionFromSchema, parse, validate, Kind, type OperationDefinitionNode } from 'graphql';
import {
  generateWrekenfile,
  generateWrekenfileWithStats,
  loadGraphQLSchema,
} from '../src/v2/graphql-to-wrekenfile';
import { generateMiniWrekenfiles } from '../src/v2/mini-wrekenfile-generator';
import { validateWrekenfile } from '../src/v1/wrekenfile-validator';
import { computeGraphQLCanonicalId } from '../src/v2/utils/canonical-id';
import { formatConversionStats } from '../src/v2/utils/conversion-stats';
import { WREKENFILE_V2_VERSION } from '../src/versions';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const SDL = fs.readFileSync(path.join(FIXTURES_DIR, 'graphql-tracker.graphql'), 'utf-8');
const OPERATIONS = fs.readFileSync(path.join(FIXTURES_DIR, 'graphql-tracker-operations.graphql'), 'utf-8');
const SCHEMA = buildSchema(SDL);
const ENDPOINT = 'https://api.tracker.dev/graphql';

function convert(options: Parameters<typeof generateWrekenfile>[1] = { endpoint: ENDPOINT }, source: string | object = SDL): any {
  return yamlLoad(generateWrekenfile(source, options));
}

function operationOf(method: any): OperationDefinitionNode {
  const doc = parse(method.GRAPHQL.DOCUMENT);
  return doc.definitions.find(
    (d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION && d.name?.value === method.GRAPHQL.OPERATION_NAME
  )!;
}

function inputNames(method: any): string[] {
  return (method.INPUTS || []).map((i: any) => Object.keys(i)[0]);
}

function input(method: any, name: string): any {
  return (method.INPUTS || []).find((i: any) => name in i)?.[name];
}

function validateYaml(yaml: string) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wreken-gql-')), 'wrekenfile.yaml');
  fs.writeFileSync(file, yaml);
  return validateWrekenfile(file);
}

describe('GraphQL to Wrekenfile: generated operations', () => {
  const wf = convert();
  const methods: Record<string, any> = wf.METHODS;

  it('emits the current Wrekenfile version with a GRAPHQL block on every method', () => {
    expect(wf.VERSION).toBe(WREKENFILE_V2_VERSION);
    expect(WREKENFILE_V2_VERSION).toBe('2.2.0');
    for (const method of Object.values(methods)) {
      expect(method.HTTP).toBeUndefined();
      expect(method.EXECUTION).toEqual({ KIND: 'graphql', MODE: 'sync' });
      expect(method.GRAPHQL.ENDPOINT).toBe('/graphql');
      expect(['query', 'mutation']).toContain(method.GRAPHQL.OPERATION);
      expect(method.GRAPHQL.CONTENT_TYPE).toBe('application/json');
      expect(typeof method.GRAPHQL.DOCUMENT).toBe('string');
    }
  });

  it('creates one method per query and mutation root field, with stable canonical IDs', () => {
    expect(Object.keys(methods).sort()).toEqual([
      'tracker.all.merge',
      'tracker.issue.close',
      'tracker.issue.create',
      'tracker.issue.list',
      'tracker.node.get',
      'tracker.repository.get',
      'tracker.search.list',
      'tracker.server_time.get',
      'tracker.star.add',
      'tracker.viewer.get',
    ]);
    for (const [id, method] of Object.entries(methods)) {
      expect(method.CANONICAL_ID).toBe(id);
      expect(method.RETURNS[0].RETURNVAR).toBe(id.replace(/\./g, '_'));
    }
  });

  it('every DOCUMENT is valid against the schema and names its operation', () => {
    for (const method of Object.values(methods)) {
      const doc = parse(method.GRAPHQL.DOCUMENT);
      expect(validate(SCHEMA, doc)).toEqual([]);
      const op = operationOf(method);
      expect(op).toBeDefined();
      expect(op.operation).toBe(method.GRAPHQL.OPERATION);
    }
  });

  it('INPUTS are exactly the operation variables, with LOCATION variable', () => {
    for (const method of Object.values(methods)) {
      const variables = (operationOf(method).variableDefinitions || []).map((v) => v.variable.name.value);
      expect(inputNames(method)).toEqual(variables);
      for (const name of variables) expect(input(method, name).LOCATION).toBe('variable');
    }
  });

  it('maps required arguments, defaults, enums and input objects', () => {
    const repo = methods['tracker.repository.get'];
    expect(input(repo, 'owner')).toEqual({ TYPE: 'STRING', REQUIRED: true, LOCATION: 'variable', GRAPHQL_TYPE: 'String!' });

    const issues = methods['tracker.issue.list'];
    expect(input(issues, 'first')).toMatchObject({ TYPE: 'INT', REQUIRED: false, GRAPHQL_TYPE: 'Int', DEFAULT: 20 });
    expect(input(issues, 'orderBy')).toMatchObject({ TYPE: 'STRUCT(IssueOrder)', REQUIRED: false });
    expect(input(issues, 'states')).toMatchObject({ TYPE: '[]STRING', GRAPHQL_TYPE: '[IssueState!]', ENUM: ['OPEN', 'CLOSED'] });

    // A non-null argument with a default may be omitted: its variable is nullable.
    const search = methods['tracker.search.list'];
    expect(input(search, 'first')).toMatchObject({ REQUIRED: false, GRAPHQL_TYPE: 'Int', DEFAULT: 10 });
    expect(input(search, 'query')).toMatchObject({ REQUIRED: true, GRAPHQL_TYPE: 'String!' });

    const create = methods['tracker.issue.create'];
    expect(input(create, 'input')).toMatchObject({ TYPE: 'STRUCT(CreateIssueInput)', REQUIRED: true });
  });

  it('leaves out a union field whose type conflicts with an earlier member, so the document stays valid', () => {
    const doc = methods['tracker.search.list'].GRAPHQL.DOCUMENT;
    expect(doc).toContain('... on Repository');
    expect(doc).toContain('... on User');
    // Repository.name is String!, User.name is String: User's is left out, not aliased,
    // so every response key is a field of the member's STRUCT.
    const userPart = doc.slice(doc.indexOf('... on User'));
    expect(userPart).not.toMatch(/\bname\b/);
    expect(userPart).toContain('login');
    expect(doc).not.toMatch(/\w+: name/);
  });

  it('leaves out deprecated fields and connection fields that need arguments', () => {
    const doc = methods['tracker.repository.get'].GRAPHQL.DOCUMENT;
    expect(doc).not.toContain('stargazerCount');
    expect(doc).not.toContain('issues');
    expect(doc).toContain('owner {');
  });

  it('respects depth: depth 1 selects only the root field scalars', () => {
    const shallow = convert({ endpoint: ENDPOINT, depth: 1 });
    const doc = shallow.METHODS['tracker.repository.get'].GRAPHQL.DOCUMENT;
    expect(doc).toContain('stars');
    expect(doc).not.toContain('owner {');
    expect(validate(SCHEMA, parse(doc))).toEqual([]);
  });

  it('marks deprecated root fields and skips subscriptions', () => {
    expect(methods['tracker.all.merge'].DEPRECATED).toBe(true);
    for (const method of Object.values(methods)) {
      expect(method.GRAPHQL.OPERATION).not.toBe('subscription');
      expect(method.GRAPHQL.DOCUMENT).not.toContain('issueCreated');
    }
  });

  it('returns the data object and describes GraphQL errors', () => {
    const repo = methods['tracker.repository.get'];
    expect(repo.RETURNS).toEqual([{ RETURNTYPE: 'STRUCT(Repository_Data)', RETURNVAR: 'tracker_repository_get', STATUS: 200 }]);
    expect(wf.STRUCTS.Repository_Data).toEqual([
      { name: 'repository', TYPE: 'STRUCT(Repository)', REQUIRED: false, comment: 'Look up a repository by owner and name.' },
    ]);
    expect(repo.ERRORS[0]).toMatchObject({ TYPE: 'STRUCT(GraphQL_Error)', STATUS: 200 });
    expect(wf.STRUCTS.GraphQL_Error.map((f: any) => f.name)).toEqual(['message', 'locations', 'path', 'extensions']);
  });

  it('builds structs for objects, interfaces, unions, inputs and custom scalars', () => {
    const structs = wf.STRUCTS;
    expect(structs.Node[0]).toEqual({ name: '__typename', TYPE: 'STRING', REQUIRED: true, ENUM: ['User', 'Repository', 'Issue'] });
    expect(structs.SearchResult).toEqual([
      { name: '_COMPOSITION', TYPE: 'ONE_OF', REQUIRED: false },
      { name: '__typename', TYPE: 'STRING', REQUIRED: true, ENUM: ['Repository', 'Issue', 'User'] },
      { name: 'variant_Repository', TYPE: 'STRUCT(Repository)', REQUIRED: false },
      { name: 'variant_Issue', TYPE: 'STRUCT(Issue)', REQUIRED: false },
      { name: 'variant_User', TYPE: 'STRUCT(User)', REQUIRED: false },
    ]);
    const createdAt = structs.Repository.find((f: any) => f.name === 'createdAt');
    expect(createdAt).toEqual({ name: 'createdAt', TYPE: 'ANY', REQUIRED: true, FORMAT: 'DateTime' });
    const topics = structs.Repository.find((f: any) => f.name === 'topics');
    expect(topics).toMatchObject({ TYPE: '[]STRING', REQUIRED: true });
    const stargazers = structs.Repository.find((f: any) => f.name === 'stargazerCount');
    expect(stargazers.DEPRECATED).toBe(true);
    expect(structs.IssueOrder[1]).toMatchObject({ name: 'direction', REQUIRED: false, DEFAULT: 'ASC', ENUM: ['ASC', 'DESC'] });
    // Root types and unreferenced types are pruned.
    expect(structs.Query).toBeUndefined();
    expect(structs.Mutation).toBeUndefined();
    expect(structs.Subscription).toBeUndefined();
  });

  it('splits the endpoint into DEFAULTS.w_base_url and GRAPHQL.ENDPOINT', () => {
    expect(wf.DEFAULTS).toEqual({ w_base_url: 'https://api.tracker.dev' });
    const nested = convert({ endpoint: 'https://example.com/api/v2/graphql/' });
    expect(nested.DEFAULTS.w_base_url).toBe('https://example.com');
    expect(Object.values<any>(nested.METHODS)[0].GRAPHQL.ENDPOINT).toBe('/api/v2/graphql/');
    const noEndpoint = convert({});
    expect(noEndpoint.DEFAULTS.w_base_url).toBe('https://api.default.com');
    expect(Object.values<any>(noEndpoint.METHODS)[0].GRAPHQL.ENDPOINT).toBe('/graphql');
    expect(Object.keys(noEndpoint.METHODS)[0]).toMatch(/^graphql\./);
  });

  it('uses the namespace option for canonical IDs', () => {
    const named = convert({ endpoint: ENDPOINT, namespace: 'acme' });
    expect(named.METHODS['acme.repository.get']).toBeDefined();
  });

  it('passes the Wrekenfile validator', () => {
    const result = validateYaml(generateWrekenfile(SDL, { endpoint: ENDPOINT }));
    expect(result.errors).toEqual([]);
    expect(result.isValid).toBe(true);
  });
});

describe('GraphQL to Wrekenfile: schema sources', () => {
  const fromSdl = generateWrekenfile(SDL, { endpoint: ENDPOINT });
  const introspection = introspectionFromSchema(SCHEMA);

  it('gives the same Wrekenfile from SDL and from introspection JSON', () => {
    expect(generateWrekenfile(introspection, { endpoint: ENDPOINT })).toBe(fromSdl);
    expect(generateWrekenfile({ data: introspection }, { endpoint: ENDPOINT })).toBe(fromSdl);
    expect(generateWrekenfile(JSON.stringify({ data: introspection }), { endpoint: ENDPOINT })).toBe(fromSdl);
  });

  it('loadGraphQLSchema accepts SDL and introspection results', () => {
    expect(loadGraphQLSchema(SDL).getQueryType()?.name).toBe('Query');
    expect(loadGraphQLSchema(introspection).getMutationType()?.name).toBe('Mutation');
  });

  it('rejects input that is not a schema', () => {
    expect(() => generateWrekenfile('type Query {', {})).toThrow(expect.objectContaining({ code: 'INVALID_SCHEMA' }));
    expect(() => generateWrekenfile('', {})).toThrow(expect.objectContaining({ code: 'MISSING_SCHEMA' }));
    expect(() => generateWrekenfile({ openapi: '3.0.0' }, {})).toThrow(expect.objectContaining({ code: 'INVALID_SCHEMA' }));
    expect(() => generateWrekenfile({ errors: [{ message: 'introspection disabled' }] }, {}))
      .toThrow(/introspection disabled/);
    expect(() => generateWrekenfile('{ not json', {})).toThrow(expect.objectContaining({ code: 'INVALID_SCHEMA' }));
    expect(() => generateWrekenfile('type Foo { a: Int }', {})).toThrow(expect.objectContaining({ code: 'MISSING_ROOT_TYPES' }));
  });

  it('rejects bad options', () => {
    expect(() => generateWrekenfile(SDL, { endpoint: '/graphql' })).toThrow(expect.objectContaining({ code: 'INVALID_ENDPOINT' }));
    expect(() => generateWrekenfile(SDL, { endpoint: 'ftp://x.dev/graphql' })).toThrow(expect.objectContaining({ code: 'INVALID_ENDPOINT' }));
    expect(() => generateWrekenfile(SDL, { endpoint: 'https://x.dev/graphql?key=1' })).toThrow(expect.objectContaining({ code: 'INVALID_ENDPOINT' }));
    expect(() => generateWrekenfile(SDL, { depth: 0 })).toThrow(expect.objectContaining({ code: 'INVALID_DEPTH' }));
    expect(() => generateWrekenfile(SDL, { auth: { type: 'apiKey', header: ' ' } })).toThrow(expect.objectContaining({ code: 'INVALID_AUTH' }));
  });
});

describe('GraphQL to Wrekenfile: supplied operations', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const wf = convert({ endpoint: ENDPOINT, operations: OPERATIONS });
  const warnings = warn.mock.calls.map((args) => String(args[0]));
  warn.mockRestore();
  const methods: Record<string, any> = wf.METHODS;

  it('converts each named query and mutation, and skips subscriptions with a warning', () => {
    expect(Object.keys(methods).sort()).toEqual(['tracker.issue.create', 'tracker.open_issue.list', 'tracker.repository.get']);
    expect(warnings).toEqual([expect.stringContaining('OnIssueCreated')]);
  });

  it('keeps each operation document with only the fragments it uses', () => {
    const get = methods['tracker.repository.get'];
    expect(get.SUMMARY).toBe('Get Repository');
    expect(get.GRAPHQL.OPERATION_NAME).toBe('GetRepository');
    expect(get.GRAPHQL.DOCUMENT).toContain('fragment RepoFields on Repository');
    expect(get.GRAPHQL.DOCUMENT).toContain('...RepoFields');
    expect(methods['tracker.issue.create'].GRAPHQL.DOCUMENT).not.toContain('RepoFields');
    for (const method of Object.values(methods)) {
      expect(validate(SCHEMA, parse(method.GRAPHQL.DOCUMENT))).toEqual([]);
    }
  });

  it('uses variable defaults and aliases', () => {
    const list = methods['tracker.open_issue.list'];
    expect(input(list, 'first')).toMatchObject({ REQUIRED: false, GRAPHQL_TYPE: 'Int', DEFAULT: 25 });
    expect(input(list, 'after')).toMatchObject({ REQUIRED: false });
    expect(wf.STRUCTS.ListOpenIssues_Data).toEqual([
      { name: 'openIssues', TYPE: 'STRUCT(IssueConnection)', REQUIRED: true, comment: 'Issues across all repositories.' },
    ]);
  });

  it('with includeGenerated, adds the root fields the supplied operations leave out', () => {
    const both = convert({ endpoint: ENDPOINT, operations: OPERATIONS, includeGenerated: true });
    const ops = Object.values<any>(both.METHODS).map((m) => m.GRAPHQL.OPERATION_NAME).sort();
    expect(ops).toEqual([
      'AddStar', 'CloseIssue', 'CreateIssue', 'GetRepository', 'ListOpenIssues', 'MergeAll', 'Node', 'Search', 'ServerTime', 'Viewer',
    ]);
  });

  it('rejects operations that do not match the schema, or have no name', () => {
    expect(() => generateWrekenfile(SDL, { operations: 'query Q { nope }' }))
      .toThrow(expect.objectContaining({ code: 'INVALID_OPERATIONS' }));
    expect(() => generateWrekenfile(SDL, { operations: '{ viewer { id } }' }))
      .toThrow(/needs a name/);
    expect(() => generateWrekenfile(SDL, { operations: 'query {' }))
      .toThrow(expect.objectContaining({ code: 'INVALID_OPERATIONS' }));
    expect(() => generateWrekenfile(SDL, { operations: 'fragment F on User { id }' }))
      .toThrow(expect.objectContaining({ code: 'INVALID_OPERATIONS' }));
  });
});

describe('GraphQL to Wrekenfile: auth', () => {
  it('bearer adds the Authorization header reference, its DEFAULTS entry and SECURITY', () => {
    const wf = convert({ endpoint: ENDPOINT, auth: { type: 'bearer' } });
    expect(wf.DEFAULTS).toEqual({ bearer_token: 'Bearer <TOKEN>', w_base_url: 'https://api.tracker.dev' });
    for (const method of Object.values<any>(wf.METHODS)) {
      expect(method.GRAPHQL.HEADERS).toEqual({ Authorization: 'bearer_token' });
      expect(method.SECURITY).toEqual([{ bearerAuth: { type: 'http', scheme: 'bearer' } }]);
    }
  });

  it('an API key header follows the same DEFAULTS convention as the HTTP converters', () => {
    const wf = convert({ endpoint: ENDPOINT, auth: { type: 'apiKey', header: 'X-API-Key' } });
    expect(wf.DEFAULTS['x-api-key']).toBe('<X-API-KEY>');
    const method = Object.values<any>(wf.METHODS)[0];
    expect(method.GRAPHQL.HEADERS).toEqual({ 'X-API-Key': 'x-api-key' });
    expect(method.SECURITY).toEqual([{ apiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-API-Key' } }]);
  });

  it('without auth, methods have no SECURITY and no auth headers', () => {
    const method = Object.values<any>(convert().METHODS)[0];
    expect(method.SECURITY).toBeUndefined();
    expect(method.GRAPHQL.HEADERS).toEqual({});
  });
});

describe('GraphQL methods in the validator', () => {
  function withMethod(patch: (m: any) => void) {
    const wf = convert({ endpoint: ENDPOINT, operations: OPERATIONS.replace(/subscription[\s\S]*$/, '') });
    patch(wf.METHODS['tracker.repository.get']);
    return validateYaml(yamlDump(wf));
  }

  it('accepts a generated file', () => {
    expect(withMethod(() => {}).errors).toEqual([]);
  });

  it('rejects a GRAPHQL method without EXECUTION.KIND graphql', () => {
    expect(withMethod((m) => { delete m.EXECUTION; }).errors.join()).toContain('no EXECUTION.KIND: graphql');
    expect(withMethod((m) => { m.EXECUTION.KIND = 'http'; }).errors.join()).toContain('EXECUTION.KIND must be graphql');
    expect(withMethod((m) => { m.EXECUTION.KIND = 'grpc'; }).errors.join()).toContain('EXECUTION.KIND must be one of');
  });

  it('rejects a method with both HTTP and GRAPHQL, or neither', () => {
    expect(withMethod((m) => { m.HTTP = { METHOD: 'POST', ENDPOINT: '/graphql' }; }).errors.join()).toContain('both HTTP and GRAPHQL');
    expect(withMethod((m) => { delete m.GRAPHQL; }).errors.join()).toContain('missing required field: HTTP or GRAPHQL');
  });

  it('rejects INPUTS that do not match the operation variables', () => {
    expect(withMethod((m) => { m.INPUTS.pop(); }).errors.join()).toContain('declares $name, which is not in INPUTS');
    expect(withMethod((m) => { m.INPUTS.push({ extra: { TYPE: 'STRING', REQUIRED: false, LOCATION: 'variable' } }); }).errors.join())
      .toContain("'extra' is not a variable");
    expect(withMethod((m) => { m.INPUTS[0].owner.LOCATION = 'query'; }).errors.join()).toContain('must have LOCATION: variable');
  });

  it('rejects a document that does not hold the named operation', () => {
    expect(withMethod((m) => { m.GRAPHQL.OPERATION_NAME = 'Other'; }).errors.join()).toContain("no operation named 'Other'");
    expect(withMethod((m) => { m.GRAPHQL.OPERATION = 'mutation'; }).errors.join()).toContain('is a query');
    expect(withMethod((m) => { m.GRAPHQL.OPERATION = 'subscription'; }).errors.join()).toContain('subscription is not supported');
    expect(withMethod((m) => { m.GRAPHQL.DOCUMENT = 'query GetRepository {'; }).errors.join()).toContain('not valid GraphQL');
    expect(withMethod((m) => { m.GRAPHQL.DOCUMENT = m.GRAPHQL.DOCUMENT.replace(/fragment RepoFields[^}]*}/, ''); }).errors.join())
      .toContain("spreads fragment 'RepoFields'");
    expect(withMethod((m) => { delete m.GRAPHQL.DOCUMENT; }).errors.join()).toContain('missing required field: DOCUMENT');
  });

  it('rejects LOCATION variable on an HTTP method', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wreken-gql-')), 'w.yaml');
    fs.writeFileSync(file, yamlDump({
      VERSION: '2.2.0',
      METHODS: {
        'a.b.get': {
          SUMMARY: 'x',
          HTTP: { METHOD: 'GET', ENDPOINT: '/b' },
          EXECUTION: { KIND: 'http', MODE: 'sync' },
          INPUTS: [{ q: { TYPE: 'STRING', REQUIRED: true, LOCATION: 'variable' } }],
        },
      },
    }));
    expect(validateWrekenfile(file).errors.join()).toContain('only a GRAPHQL method can use');
  });
});

describe('GraphQL methods in mini-Wrekenfiles and stats', () => {
  const yaml = generateWrekenfile(SDL, { endpoint: ENDPOINT, auth: { type: 'bearer' } });

  it('mini-Wrekenfiles carry the GRAPHQL block, variables and the structs they need', () => {
    const minis = generateMiniWrekenfiles(yaml);
    expect(minis.length).toBe(10);
    const repo = minis.find((m) => m.metadata.canonicalId === 'tracker.repository.get')!;
    const mini: any = yamlLoad(repo.content);
    expect(mini.EXECUTION.KIND).toBe('graphql');
    expect(mini.GRAPHQL).toMatchObject({ ENDPOINT: '/graphql', OPERATION: 'query', OPERATION_NAME: 'Repository' });
    expect(validate(SCHEMA, parse(mini.GRAPHQL.DOCUMENT))).toEqual([]);
    expect(mini.INPUTS[0]).toEqual({ name: 'owner', TYPE: 'STRING', REQUIRED: true, LOCATION: 'variable', GRAPHQL_TYPE: 'String!' });
    expect(Object.keys(mini.STRUCTS)).toEqual(expect.arrayContaining(['Repository_Data', 'Repository', 'User', 'GraphQL_Error']));
    expect(repo.metadata.endpoint).toBe('/graphql');
  });

  it('a mini-Wrekenfile without LOCATION on an input infers variable', () => {
    const wf: any = yamlLoad(yaml);
    delete wf.METHODS['tracker.repository.get'].INPUTS[0].owner.LOCATION;
    const mini: any = yamlLoad(generateMiniWrekenfiles(yamlDump(wf)).find((m) => m.metadata.canonicalId === 'tracker.repository.get')!.content);
    expect(mini.INPUTS[0].LOCATION).toBe('variable');
  });

  it('stats count GraphQL operations separately from HTTP methods', () => {
    const { stats } = generateWrekenfileWithStats(SDL, { endpoint: ENDPOINT, auth: { type: 'bearer' } });
    expect(stats.methodCount).toBe(10);
    expect(stats.graphqlOperationCounts).toEqual({ query: 6, mutation: 4 });
    expect(stats.httpMethodCounts).toEqual({});
    expect(stats.methodsWithAuth).toBe(10);
    expect(stats.methodsWithReturns).toBe(10);
    expect(formatConversionStats(stats)).toContain('GraphQL operations: query: 6, mutation: 4');
  });
});

describe('computeGraphQLCanonicalId', () => {
  it.each([
    ['query', 'Repository', false, 'github.repository.get'],
    ['query', 'Repositories', true, 'github.repository.list'],
    ['query', 'GetRepository', false, 'github.repository.get'],
    ['query', 'ListIssues', true, 'github.issue.list'],
    ['query', 'Viewer', false, 'github.viewer.get'],
    ['query', 'ServerTime', false, 'github.server_time.get'],
    ['mutation', 'CreateIssue', false, 'github.issue.create'],
    ['mutation', 'MergePullRequest', false, 'github.pull_request.merge'],
    ['mutation', 'AddStar', false, 'github.star.add'],
    ['mutation', 'Logout', false, 'github.logout.execute'],
    ['query', 'Licenses', true, 'github.license.list'],
    ['query', 'Releases', true, 'github.release.list'],
    ['query', 'Statuses', true, 'github.status.list'],
    ['query', 'Addresses', true, 'github.address.list'],
    ['query', 'Policies', true, 'github.policy.list'],
  ] as const)('%s %s -> %s', (type, name, list, expected) => {
    expect(computeGraphQLCanonicalId('api.github.com', type, name, list)).toBe(expected);
  });

  it('IDs pass the canonical ID grammar used by resolveCanonicalIds', () => {
    const grammar = /^[a-z0-9_-]+\.[a-z0-9_-]+\.[a-zA-Z0-9_-]+$/;
    for (const name of ['HTMLPage', 'getURLs', 'createX']) {
      expect(computeGraphQLCanonicalId('Acme API', 'query', name, false)).toMatch(grammar);
    }
  });
});
