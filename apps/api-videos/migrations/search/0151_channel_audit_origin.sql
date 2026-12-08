-- How a channel activity row's change was made (#2411, wiki AUN-AGENTS §8.3, AUN-AGENTS-LOCAL §4.3):
-- JSON of the acting request's "via" fields only (shared-types auditViaOf): clientId, clientName,
-- agentName and agentReported, written for agent token calls and Studio's marked calls. Null for a
-- person's own action, for rows written outside a request and for every row written before this
-- migration. Expand-only.
ALTER TABLE channel_audit ADD COLUMN origin TEXT;
