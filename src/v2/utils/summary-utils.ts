/**
 * Shared summary generation utilities for v2 converters
 */
import { SUMMARY_VERBS } from './constants';

/**
 * Generate summary from OpenAPI operation (v2 and v3)
 */
export function generateOpenApiSummary(op: any, method: string, path: string): string {
  if (op.summary) return op.summary;
  if (op.description) {
    // Use first sentence of description as summary
    const firstSentence = op.description.split(/[.!?]\s/)[0];
    return firstSentence || op.description.substring(0, 100);
  }
  if (op.operationId) return `Perform operation ${op.operationId}`;
  const verb = SUMMARY_VERBS[method.toLowerCase()] || 'Execute';
  
  // Extract resource name from path
  const pathParts = path.split('/').filter(p => p && !p.startsWith('{'));
  const resource = pathParts[pathParts.length - 1] || 'resource';
  const resourceName = resource.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
  
  return `${verb} ${resourceName}`;
}

/** The first sentence of the first line of a description, at most 200 characters. */
export function firstSentence(text: string): string {
  const line = text.trim().split(/\n/)[0].trim();
  const m = line.match(/^(.+?[.!?])(\s|$)/);
  return (m ? m[1] : line).slice(0, 200);
}

/** "GetRepository" -> "Get Repository", "list_open_issues" -> "list open issues". */
export function humanizeName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .trim();
}

/**
 * Generate summary for a GraphQL operation: its own description, else the
 * humanized name of a supplied operation ("GetRepository" says what it does),
 * else for an operation generated from a root field the field's description,
 * else "Query <field>" / "Mutation <field>".
 */
export function generateGraphQLSummary(
  operationType: string,
  operationName: string,
  description: string | undefined,
  generatedFrom?: { name: string; description?: string | null }
): string {
  const kind = operationType === 'mutation' ? 'Mutation' : 'Query';
  if (description) return firstSentence(description);
  if (!generatedFrom) return humanizeName(operationName) || `${kind} ${operationName}`;
  if (generatedFrom.description) return firstSentence(generatedFrom.description);
  return `${kind} ${generatedFrom.name}`;
}

