/**
 * What an agent token may call: the route map lives in shared-types (agent-scopes.ts) so the MCP
 * server (apps/mcp) lists and checks tools against the same scopes this API enforces.
 */
export { AGENT_SCOPE_ROUTES, agentScopeFor, isAgentWrite, unversionedPath } from '@al-ummah/shared-types';
