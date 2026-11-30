'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  buildExternalOrdersOpenApiSpec,
  renderExternalOrdersOpenApiYaml,
} = require('../services/external-openapi-spec');

test('OpenAPI 3.0.3 spec declares ApiKeyAuth, all 6 external paths, and matches docs/api/external-orders-v1.openapi.yaml', () => {
  const spec = buildExternalOrdersOpenApiSpec();
  assert.equal(spec.openapi, '3.0.3');
  assert.deepEqual(spec.security, [{ ApiKeyAuth: [] }]);
  assert.equal(spec.components.securitySchemes.ApiKeyAuth.in, 'header');
  assert.equal(spec.components.securitySchemes.ApiKeyAuth.name, 'X-API-Key');

  const expectedPaths = [
    '/api/v1/external/me',
    '/api/v1/external/orders',
    '/api/v1/external/bookings',
    '/api/v1/external/sales-orders',
    '/api/v1/external/orders/by-docuno/{docuNo}',
    '/api/v1/external/orders/{soid}',
  ];
  assert.deepEqual(Object.keys(spec.paths).sort(), expectedPaths.sort());

  for (const p of expectedPaths) {
    assert.ok(spec.paths[p].get, `Path ${p} must define GET`);
    assert.equal(spec.paths[p].post, undefined, `Path ${p} must not define POST`);
    assert.equal(spec.paths[p].put, undefined, `Path ${p} must not define PUT`);
    assert.equal(spec.paths[p].delete, undefined, `Path ${p} must not define DELETE`);
  }

  const yamlPath = path.join(__dirname, '..', '..', 'docs', 'api', 'external-orders-v1.openapi.yaml');
  const onDisk = fs.readFileSync(yamlPath, 'utf8').replace(/\r\n/g, '\n');
  const rendered = renderExternalOrdersOpenApiYaml().replace(/\r\n/g, '\n');
  assert.equal(onDisk, rendered);
});
