import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { brandsFile } from '../src/brands-file.ts';
import { getTenant } from '../src/registry.ts';
import { testTenant } from './fixture.ts';

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const validate = new Ajv2020({ strict: true, allErrors: true }).compile(JSON.parse(read('brands.schema.json')));

describe('brands.json', () => {
  it('matches the registry (run `pnpm --filter @al-ummah/tenancy generate`)', () => {
    assert.equal(read('brands.json'), `${JSON.stringify(brandsFile(), null, 2)}\n`);
  });

  it('follows its schema, for a brand with few apps and hosts too', () => {
    assert.equal(validate(JSON.parse(read('brands.json'))), true, JSON.stringify(validate.errors));
    assert.equal(validate(brandsFile([getTenant('default'), testTenant()])), true, JSON.stringify(validate.errors));
  });

  it('the schema refuses a field it does not know', () => {
    const file = JSON.parse(read('brands.json'));
    file.brands[0].bindingSuffix = 'X';
    assert.equal(validate(file), false);
  });

  it('says nothing of how the platform is built', () => {
    assert.doesNotMatch(read('brands.json'), /bindingSuffix|status"?: ?"(active|paused)|zones/);
  });

  it("keeps Al Ummah Now's app IDs and link domains", () => {
    const [brand] = brandsFile().brands;
    assert.equal(brand.apps.apple?.viewer, 'net.alummahnow.viewer');
    assert.equal(brand.apps.android?.viewer, 'net.alummahnow.app');
    assert.deepEqual(brand.environments.qa.linkDomains, ['videos.qa.alummahnow.net', 'qa.alummahnow.link']);
    assert.equal(brand.environments.production.links.privacy, 'https://www.alummahnow.net/{lang}/privacy/');
  });
});
