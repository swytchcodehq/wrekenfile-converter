# Unified Mini-Wrekenfile Specification v2.2

## Purpose
The **Unified Mini-Wrekenfile** is a **standalone, execution-complete specification** designed to let humans *and* LLMs generate **correct, deterministic code snippets** for **HTTP APIs, GraphQL APIs and SDK methods** without resolving any external files.

This spec is intentionally minimal but **semantically complete** at the execution level.

---

## Design Goals

- Execution-complete for **HTTP APIs**, **GraphQL APIs** and **SDKs**
- Safe for **vector database storage** (Pinecone, etc.)
- No implicit inference or conventions
- No dependency on full Wrekenfiles
- Human-readable and LLM-safe

---

## Versioning

```yaml
VERSION: 2.2.0
```

---

## METHOD

Describes exactly **one executable operation**.

```yaml
METHOD:
  ID: getUser
  SUMMARY: Fetch a user by ID
  DESC: Retrieves a single user using either HTTP or SDK execution.
```

---

## EXECUTION

Defines **how this method is executed**.

```yaml
EXECUTION:
  KIND: http | sdk | hybrid | graphql
  MODE: sync | async | fire_and_forget
  EXECUTION_LEVEL: standalone
```

### Field Descriptions
- **KIND**
  - `http` → Generate raw HTTP code
  - `sdk` → Generate SDK usage code
  - `hybrid` → Prefer SDK, fallback to HTTP
  - `graphql` → Send the GRAPHQL operation (2.2.0). Never run it as plain HTTP.

- **MODE**
  - `sync` → Blocking execution
  - `async` → Promise / await / future-based

- **EXECUTION_LEVEL**
  - `standalone` → All required data is in this file

---

## HTTP (Optional)

Defines transport details for HTTP execution.

```yaml
HTTP:
  METHOD: GET
  ENDPOINT: /users/{id}
  CONTENT_TYPE: application/json
  ACCEPT: application/json
  HEADERS:
    Authorization: bearer_token
```

### Notes
- ENDPOINT may include `{path_params}`
- An auth header's value is the name of a `DEFAULTS` key in the full Wrekenfile
  (here `bearer_token: Bearer <TOKEN>`), never a literal credential. Runtimes
  substitute the real credential or omit the header.
- `SIGNED: true` marks a method whose requests are signed by the runtime (the full
  Wrekenfile's `request_signature` SECURITY, version 2.1.0+). Its timestamp, nonce,
  signature and API-key headers and parameters are absent from `HEADERS` and `INPUTS`
  on purpose. Never ask for them or add them; the runtime sets them when it sends the
  request.

```yaml
HTTP:
  METHOD: POST
  ENDPOINT: /trade/api/v2/order
  SIGNED: true
```

---

## GRAPHQL (Optional)

Defines the operation for GraphQL execution (2.2.0). The document is complete:
the operation and every fragment it uses.

```yaml
GRAPHQL:
  ENDPOINT: /graphql
  OPERATION: query            # query | mutation
  OPERATION_NAME: GetRepository
  DOCUMENT: |
    query GetRepository($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) {
        id
        name
      }
    }
  HEADERS:
    Authorization: bearer_token
```

### Notes
- Send one `POST` to the endpoint with the JSON body
  `{"query": DOCUMENT, "operationName": OPERATION_NAME, "variables": {...}}`.
  The variables are the INPUTS with `LOCATION: variable`.
- Send `DOCUMENT` as it is. Never insert values into it or rewrite it.
- `RETURNS` describes the response's `data`. A response can have `errors` with
  HTTP 200, and can have both `data` and `errors` (a partial result); keep both.
- Do not retry a `mutation` automatically after a timeout or network error: it may already have run.

---

## SDK (Optional)

Defines SDK execution details.

```yaml
SDK:
  INTERFACE:
    NAME: getUser
  INVOCATION:
    TYPE: instance | static | function
    RECEIVER: UserClient
```

### Invocation Types
- **instance** → `client.getUser()`
- **static** → `UserClient.getUser()`
- **function** → `getUser()`

---

## INPUTS

Defines all input parameters.

```yaml
INPUTS:
  - name: id
    TYPE: STRING
    REQUIRED: true
    LOCATION: path
    DESC: User identifier
```

### LOCATION Values
- `path` → URL path parameter
- `query` → URL query string
- `body` → HTTP request body
- `header` → HTTP header
- `variable` → GraphQL operation variable (`GRAPHQL_TYPE` gives its exact GraphQL type)
- `sdk` → SDK method argument

---

## RETURNS

Defines return values.

```yaml
RETURNS:
  TYPE: STRUCT(User)
  DESC: User object
```

### Notes
- Omit RETURNS for void methods

---

## ERRORS (Optional)

```yaml
ERRORS:
  - TYPE: NotFoundError
    WHEN: User does not exist
```

---

## STRUCTS

Inline type definitions.

```yaml
STRUCTS:
  User:
    DESC: User model
    FIELDS:
      - name: id
        TYPE: STRING
        REQUIRED: true
        DESC: User ID
```

---

## Guarantees

This mini-wrekenfile guarantees:
- Deterministic code generation
- No hallucinated imports
- No guessing parameter placement
- Full API (HTTP and GraphQL) + SDK parity

---

## Non-Goals

This spec does NOT:
- Define SDK installation
- Generate clients
- Replace the full Wrekenfile

---

## Summary

The Unified Mini-Wrekenfile is the **smallest possible execution-complete contract** for API and SDK code generation.

