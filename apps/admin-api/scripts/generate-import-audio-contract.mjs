import { readFileSync, writeFileSync } from 'node:fs';

const itemId = { in: 'path', name: 'id', required: true, schema: { type: 'string' } };
const trackId = { in: 'path', name: 'trackId', required: true, schema: { type: 'string' } };
const language = { type: 'string', maxLength: 35, description: 'A supported language with at most one region or script subtag (en-US, pt_BR); case and underscores are normalized.' };
const offset = { type: 'integer', minimum: 0, description: 'Next byte offset' };
const json = (schema) => ({ 'application/json': { schema } });

const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties) });
const result = (description, properties) => ({
  description,
  content: json(object({ success: { type: 'boolean', enum: [true] }, result: object(properties) })),
});
const invalid = { description: 'Import item, language, track, or upload state refused. The error envelope includes a machine-readable code.' };
const disabled = { description: 'The item is missing or multi-audio is disabled (feature_off).' };
const base = '/api/admin/import/items/{id}/audio-tracks';
const spec = {
  openapi: '3.0.3',
  info: { title: 'Admin import audio tracks', version: '1.0.0' },
  security: [{ bearerAuth: [] }],
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
  paths: {
    [base]: {
      get: {
        summary: 'Check whether an import item can receive a dub',
        parameters: [itemId, { in: 'query', name: 'language', required: true, schema: language }],
        responses: { 200: result('Ready', { ready: { type: 'boolean', enum: [true] } }), 404: disabled, 409: invalid },
      },
      post: {
        summary: 'Create or resume a dub',
        description: 'Requires imports:manage. Retries for the same video, language and SHA-256 return the existing track and its stored offset.',
        parameters: [itemId],
        requestBody: {
          required: true,
          content: json(object({
            language,
            sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
            bytes: { type: 'integer', minimum: 1, maximum: 2_147_483_648 },
            fileName: { type: 'string', maxLength: 120 },
          })),
        },
        responses: { 200: result('Track and stored offset', { trackId: { type: 'string' }, offset }), 400: invalid, 402: invalid, 404: disabled, 409: invalid },
      },
    },
    [`${base}/{trackId}/upload`]: {
      put: {
        summary: 'Upload a dub chunk from the stored offset',
        parameters: [
          itemId, trackId,
          { in: 'query', name: 'offset', required: true, schema: offset },
          { in: 'header', name: 'Content-Length', required: true, schema: { type: 'integer', minimum: 1, maximum: 10_485_760 } },
        ],
        requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
        responses: { 200: result('Stored offset', { offset }), 400: invalid, 404: disabled, 409: invalid, 413: invalid },
      },
    },
    [`${base}/{trackId}/complete`]: {
      post: {
        summary: 'Submit uploaded audio for processing and review',
        parameters: [itemId, trackId],
        responses: { 200: result('Track status', { status: { type: 'string', enum: ['processing', 'ready', 'failed'] } }), 404: disabled, 409: invalid, 503: invalid },
      },
    },
  },
};

const router = readFileSync(new URL('../src/routers/adminImport.router.ts', import.meta.url), 'utf8');
const declared = Object.entries(spec.paths).flatMap(([path, methods]) =>
  Object.keys(methods).map((method) => `${method} ${path.replace('/api/admin/import', '').replace(/\{([^}]+)\}/g, ':$1')}`));
const actual = [...router.matchAll(/app\.(get|post|put)\('([^']+\/audio-tracks[^']*)'/g)].map(([, method, path]) => `${method} ${path}`);
if (declared.length !== actual.length || declared.some((route) => !actual.includes(route))) {
  throw new Error('The import audio routes differ from the OpenAPI contract.');
}
const file = new URL('../openapi/import-audio.json', import.meta.url);
const content = JSON.stringify(spec, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (readFileSync(file, 'utf8') !== content) throw new Error('Import audio OpenAPI is stale. Run openapi:generate.');
} else {
  writeFileSync(file, content);
}
