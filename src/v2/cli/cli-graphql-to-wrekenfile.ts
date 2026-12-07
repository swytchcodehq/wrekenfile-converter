#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { generateWrekenfile, type GraphQLAuth } from '../graphql-to-wrekenfile';
import { WREKENFILE_V2_VERSION } from '../../versions';

function printUsage() {
  console.log(`Usage: npx ts-node src/v2/cli/cli-graphql-to-wrekenfile.ts --input <schema.graphql|introspection.json> [options]

Options:
  --output, -o <file>        Output Wrekenfile (default: output_wrekenfile.yaml)
  --endpoint <url>           GraphQL endpoint URL, e.g. https://api.example.com/graphql
  --operations <file>        .graphql file of named queries and mutations to convert
  --include-generated        With --operations, also generate methods for the other root fields
  --depth <n>                Levels of nested fields a generated operation selects (default 2)
  --auth <scheme>            bearer | basic | header:<Header-Name>
  --namespace <name>         First segment of each method ID (default: endpoint host)

The schema is read from the file you give; nothing is fetched from the endpoint.`);
}

function parseAuth(value: string | undefined): GraphQLAuth | undefined {
  if (value === undefined) return undefined;
  if (value === 'bearer' || value === 'basic') return { type: value };
  if (value.startsWith('header:') && value.length > 'header:'.length) {
    return { type: 'apiKey', header: value.slice('header:'.length) };
  }
  console.error(`--auth must be bearer, basic or header:<Header-Name>, got '${value}'`);
  process.exit(1);
}

function needValue(args: string[], i: number, flag: string): string {
  const value = args[i];
  if (value === undefined || value.startsWith('--')) {
    console.error(`${flag} needs a value`);
    process.exit(1);
  }
  return value;
}

function parseArgs() {
  const args = process.argv.slice(2);
  const opts: any = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--input' || arg === '-i') {
      opts.input = needValue(args, ++i, arg);
    } else if (arg === '--output' || arg === '-o') {
      opts.output = needValue(args, ++i, arg);
    } else if (arg === '--endpoint') {
      opts.endpoint = needValue(args, ++i, arg);
    } else if (arg === '--operations') {
      opts.operations = needValue(args, ++i, arg);
    } else if (arg === '--include-generated') {
      opts.includeGenerated = true;
    } else if (arg === '--depth') {
      const raw = needValue(args, ++i, arg);
      opts.depth = Number(raw);
      if (!Number.isInteger(opts.depth) || opts.depth < 1) {
        console.error(`--depth must be a whole number of at least 1, got '${raw}'`);
        process.exit(1);
      }
    } else if (arg === '--auth') {
      opts.auth = parseAuth(needValue(args, ++i, arg));
    } else if (arg === '--namespace') {
      opts.namespace = needValue(args, ++i, arg);
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    }
  }
  return opts;
}

function readFile(file: string, what: string): string {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) {
    console.error(`${what} not found: ${resolved}`);
    process.exit(1);
  }
  return fs.readFileSync(resolved, 'utf8');
}

async function main() {
  const opts = parseArgs();
  if (!opts.input) {
    printUsage();
    process.exit(1);
  }
  if (opts.includeGenerated && !opts.operations) {
    console.error('--include-generated needs --operations (without it every root field is generated anyway)');
    process.exit(1);
  }
  const outputPath = path.resolve(opts.output || 'output_wrekenfile.yaml');
  const schema = readFile(opts.input, 'Schema file');
  const operations = opts.operations ? readFile(opts.operations, 'Operations file') : undefined;

  let wrekenfileYaml: string;
  try {
    wrekenfileYaml = generateWrekenfile(schema, {
      endpoint: opts.endpoint,
      operations,
      includeGenerated: opts.includeGenerated,
      depth: opts.depth,
      auth: opts.auth,
      namespace: opts.namespace,
    });
  } catch (err: any) {
    console.error(`Failed to generate Wrekenfile: ${err.message}`);
    process.exit(1);
  }

  try {
    fs.writeFileSync(outputPath, wrekenfileYaml, 'utf8');
    console.log(`Wrekenfile v${WREKENFILE_V2_VERSION} written to ${outputPath}`);
  } catch (err) {
    console.error('Failed to write output file:', err);
    process.exit(1);
  }
}

main();
