# wrekenfile-converter

Convert OpenAPI, Postman and GraphQL specs into Wrekenfiles, with chunking for vector database storage.

## Architecture
- `src/v1/` — V1 converter (OpenAPI 3.x to Wrekenfile)
- `src/v2/` — V2 converter with CLI tools, supports OpenAPI 2/3, Postman collections and GraphQL schemas (SDL or introspection JSON)
- `src/v2/cli/` — CLI entry points (wrekenfile, wrekenfile-v2, wrekenfile-postman, wrekenfile-graphql, wrekenfile-mini)
- `src/index.ts` — Package exports
- `src/versions.ts` — Version detection and routing
- `tests/` — Vitest test suites with JSON/YAML fixtures in tests/fixtures/

## Key constraints
- Multiple export paths (v1, v2, validator, mini-generator) — changes may affect any consumer
- Specification files in `specification/` define the Wrekenfile format; bump `WREKENFILE_V2_VERSION` in `src/versions.ts` with them
- The GraphQL converter only reads a supplied schema (SDL or introspection JSON); it never calls an endpoint
- The GraphQL converter must give the same output on graphql 16 (the dependency) and 17 (CI job `graphql-17`): read defaults and literals through `src/v2/utils/graphql-utils.ts`

## Development
```bash
npm ci
npm run lint    # tsc --noEmit + eslint .
npm run build   # tsc (outputs to dist/)
npm test        # vitest run
```

## Testing
Test suites covering converters, utilities, and edge cases. Fixtures in tests/fixtures/.

## Agent workflow
- Always work on a branch. Never push directly to main.
- Create PRs targeting main. CI must pass (lint + build + test on Node 20 and 22).
- Keep changes focused — one feature or fix per PR.
- Run `npm test` locally before pushing.
