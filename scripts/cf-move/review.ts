import { classifyIssues, managedRulesetIds, type Dashboard, type Item } from './discovery.ts';
import type { DnsReview } from './dns.ts';
import type { Inventory } from './inventory.ts';
import { zones } from './inventory.ts';

// Read-only DNS review printed to the (public) workflow log. Proxied origins are never printed unless they are
// documentation placeholders; DNS-only records are public DNS anyway. Firewall and rate-limit expressions are
// summarised, not printed.

type Entry = {inventory: Inventory; dashboard: Dashboard};
const placeholder = (content: string) => ['192.0.2.', '198.51.100.', '203.0.113.', '100::'].some(prefix => content.startsWith(prefix));
const servingPhases = new Set(['http_request_dynamic_redirect', 'http_request_transform', 'http_request_late_transform',
  'http_response_headers_transform', 'http_request_cache_settings', 'http_config_settings', 'http_request_origin']);
const securityPhases = /firewall|ratelimit|ddos|sanitize/;

function wildcard(pattern: string) {
  return new RegExp('^' + pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
}
const hostOf = (pattern: string) => pattern.replace(/^https?:\/\//, '').split('/')[0];

export function coverage(entries: Entry[], zone: string) {
  const results = entries[0].dashboard.results;
  const list = (value: unknown) => Array.isArray(value) ? value as Item[] : [];
  const routes = list(results[zone + '/workersRoutes']).map(row => ({pattern: String(row.pattern), script: String(row.script ?? '')}));
  const domains = new Map<string, string>();
  for (const {dashboard} of entries) {
    for (const row of list(dashboard.results.workerDomains)) domains.set(String(row.hostname), 'Worker custom domain ' + row.service);
    for (const [label, value] of Object.entries(dashboard.results)) {
      const match = label.match(/^r2\/(.+)\/domains\/custom$/);
      for (const row of list((value as Item | null)?.domains)) if (match) domains.set(String(row.domain), 'R2 custom domain ' + match[1]);
    }
  }
  const rules: {phase: string; rule: Item}[] = [];
  for (const ruleset of list(results[zone + '/rulesets'])) {
    const details = results[zone + '/ruleset/' + ruleset.id] as Item | undefined;
    for (const rule of list(details?.rules)) rules.push({phase: String(ruleset.phase), rule});
  }
  return (hostname: string) => {
    const reasons: string[] = [];
    const domain = domains.get(hostname);
    if (domain) reasons.push(domain);
    for (const route of routes) {
      if (wildcard(hostOf(route.pattern)).test(hostname) || (hostname.startsWith('*.') && hostOf(route.pattern) === hostname)) {
        reasons.push('Worker route ' + route.pattern + ' → ' + route.script);
      }
    }
    for (const {phase, rule} of rules) {
      if (servingPhases.has(phase) && String(rule.expression ?? '').includes('"' + hostname + '"')) {
        reasons.push(`${phase} rule "${rule.description ?? rule.id}"`);
      }
    }
    return reasons;
  };
}

/** Proxied hostnames with no Worker route or custom domain and no host-specific readable rule: where a page rule could act. */
export function pageRuleCandidates(entries: Entry[]) {
  const results = entries[0].dashboard.results;
  const flagged: {zone: string; id: string; type: string; name: string; placeholder: boolean}[] = [];
  for (const zone of zones) {
    const covered = coverage(entries, zone);
    for (const record of (Array.isArray(results[zone + '/dns']) ? results[zone + '/dns'] as Item[] : [])) {
      if (!record.proxied) continue;
      const name = String(record.name);
      if (!covered(name).length) {
        flagged.push({zone, id: String(record.id), type: String(record.type), name, placeholder: placeholder(String(record.content))});
      }
    }
  }
  return flagged;
}

export function dnsReviewReport(entries: Entry[], review?: DnsReview) {
  const lines: string[] = ['# DNS review (read-only)', ''];
  const results = entries[0].dashboard.results;
  const managed = managedRulesetIds(entries[0].dashboard);
  lines.push('## Discovery issues');
  for (const {inventory, dashboard} of entries) {
    const {resolved, open, blocking} = classifyIssues(dashboard, review?.resolutions);
    lines.push(`- ${inventory.env}: ${dashboard.issues.length} issues, ${resolved.length} resolved, ${open.length} open, ${blocking.length} blocking`);
    for (const issue of open) lines.push(`  - open: ${issue.label} (${issue.error})`);
  }
  const reasons = new Map<string, number>();
  for (const issue of classifyIssues(entries[0].dashboard, review?.resolutions).resolved) reasons.set(issue.reason, (reasons.get(issue.reason) ?? 0) + 1);
  for (const [reason, count] of reasons) lines.push(`- resolved ×${count}: ${reason}`);
  lines.push('', `Managed ruleset IDs (not imported; same catalog IDs in every account): ${[...managed].sort().join(', ') || 'none'}`);
  const generated = new Set<string>();
  for (const {dashboard} of entries) {
    for (const row of (dashboard.results.workerDomains ?? []) as Item[]) generated.add(String(row.hostname));
  }
  for (const zone of zones) {
    const covered = coverage(entries, zone);
    const email = results[zone + '/emailRouting'] as Item | null | undefined;
    lines.push('', `## ${zone}`, `- Email Routing: ${email ? (email.enabled ? 'ENABLED' : 'not enabled') : 'unknown'}` +
      `; page rules: ${Array.isArray(results[zone + '/pageRules']) ? (results[zone + '/pageRules'] as Item[]).length : 'unreadable'}` +
      `; SaaS fallback origin: ${(results[zone + '/fallbackOrigin'] as Item | undefined)?.origin ? 'configured' : 'none'}` +
      `; custom hostnames: ${Array.isArray(results[zone + '/customHostnames']) ? (results[zone + '/customHostnames'] as Item[]).length : 'unknown'}`);
    lines.push('', '| id | type | name | proxied | ttl | content / coverage | import |', '|---|---|---|---|---|---|---|');
    for (const record of (Array.isArray(results[zone + '/dns']) ? results[zone + '/dns'] as Item[] : [])) {
      const name = String(record.name);
      const content = String(record.content ?? '');
      const action = review?.skipRecords.includes(String(record.id)) ? 'skip (review)'
        : generated.has(name) ? 'skip (Worker-generated)'
        : record.type === 'SOA' || (record.type === 'NS' && name === zone) ? 'skip (zone)' : 'import';
      const shown = record.proxied
        ? (placeholder(content) ? content : 'origin hidden') + ' — ' + (covered(name).join('; ') || 'NO COVERAGE')
        : (record.type === 'MX' ? `${record.priority} ` : '') + content;
      lines.push(`| ${record.id} | ${record.type} | ${name} | ${record.proxied ? 'yes' : 'no'} | ${record.ttl} | ${shown.replaceAll('|', '\\|')} | ${action} |`);
    }
    const rulesets = Array.isArray(results[zone + '/rulesets']) ? results[zone + '/rulesets'] as Item[] : [];
    for (const ruleset of rulesets) {
      if (ruleset.kind === 'managed' || managed.has(String(ruleset.id))) continue;
      const details = results[zone + '/ruleset/' + ruleset.id] as Item | undefined;
      lines.push('', `### ruleset ${ruleset.id} (${ruleset.kind}, ${ruleset.phase})${review?.skipRulesets.includes(String(ruleset.id)) ? ' — skipped by review' : ''}`);
      for (const rule of (Array.isArray(details?.rules) ? details!.rules as Item[] : [])) {
        const params = JSON.stringify(rule.action_parameters ?? {});
        const references = [...params.matchAll(/[a-f0-9]{32}/g)].map(match => match[0] + (managed.has(match[0]) ? ' (managed)' : ' (NOT managed)'));
        const expression = securityPhases.test(String(ruleset.phase)) ? '[security expression omitted]' : String(rule.expression ?? '');
        lines.push(`- ${rule.enabled === false ? '(disabled) ' : ''}${rule.action}: ${rule.description ?? ''} — ${expression}` +
          (references.length ? ' — references ' + references.join(', ') : ''));
      }
    }
  }
  const flagged = pageRuleCandidates(entries);
  lines.push('', '## Page Rules inference', flagged.length
    ? 'Proxied hostnames with no Worker route, custom domain or host-specific readable rule (a page rule could be doing the work):'
    : 'Every proxied hostname is served by a Worker route, custom domain or readable rule: no page rule is in effect.');
  for (const row of flagged) lines.push(`- ${row.name} (${row.type}, record ${row.id}${row.placeholder ? ', placeholder origin' : ''})`);
  return lines.join('\n');
}
