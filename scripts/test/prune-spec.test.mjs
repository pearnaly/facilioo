import { describe, expect, it } from 'vitest';
import { findProse, pruneSpec, stripProse } from '../prune-spec.mjs';

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });

const spec = {
  openapi: '3.0.1',
  info: { title: 't', version: 'v2.0' },
  paths: {
    '/api/a': {
      get: {
        responses: {
          200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/A' } } } },
        },
      },
      post: { responses: {} },
    },
    '/api/b': { get: { responses: {} } },
  },
  components: {
    schemas: {
      A: { type: 'object', properties: { b: { $ref: '#/components/schemas/B' } } },
      B: { type: 'object', properties: { x: { type: 'string' } } },
      Unused: { type: 'object' },
    },
    securitySchemes: { Bearer: { type: 'http', scheme: 'bearer' } },
  },
};

// A minimal spec whose single operation returns the given schema.
function specReturning(name, schemas, extra = {}) {
  return {
    openapi: '3.0.1',
    info: { title: 't', version: 'v2.0' },
    paths: {
      '/api/x': {
        get: { responses: { 200: { content: { 'application/json': { schema: ref(name) } } } } },
      },
    },
    components: { schemas },
    ...extra,
  };
}

describe('pruneSpec', () => {
  it('keeps only listed operations and the schemas they reach', () => {
    const out = pruneSpec(spec, ['# comment', '', 'GET /api/a']);
    expect(Object.keys(out.paths)).toEqual(['/api/a']);
    expect(Object.keys(out.paths['/api/a'])).toEqual(['get']);
    expect(Object.keys(out.components.schemas)).toEqual(['A', 'B']);
    expect(out.components.securitySchemes).toEqual(spec.components.securitySchemes);
  });

  it('fails on an endpoint the spec does not have', () => {
    expect(() => pruneSpec(spec, ['DELETE /api/a'])).toThrow('endpoint not in spec: DELETE /api/a');
  });

  it('fails on a malformed line', () => {
    expect(() => pruneSpec(spec, ['GET'])).toThrow('bad endpoints line');
  });

  it('fails on a line with an extra token', () => {
    expect(() => pruneSpec(spec, ['GET /api/a extra'])).toThrow('bad endpoints line');
  });

  it('fails on a line without a method', () => {
    expect(() => pruneSpec(spec, ['/api/a'])).toThrow('bad endpoints line');
  });
});

describe('pruneSpec: endpoint lines', () => {
  const withPathParameters = {
    ...spec,
    paths: {
      '/api/a': {
        parameters: [{ name: 'id', in: 'query', schema: { type: 'string' } }],
        get: { responses: {} },
      },
    },
  };

  it.each([
    'PARAMETERS /api/a',
    'CONSTRUCTOR /api/a',
    '__PROTO__ /api/a',
    'TOSTRING /api/a',
    'FOO /api/a',
  ])('rejects %s as an unknown method', (line) => {
    expect(() => pruneSpec(withPathParameters, [line])).toThrow('bad endpoints line');
  });

  it('accepts every HTTP method name in any letter case', () => {
    const methods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
    const all = {
      ...spec,
      paths: { '/api/m': Object.fromEntries(methods.map((m) => [m, { responses: {} }])) },
    };
    const out = pruneSpec(
      all,
      methods.map((m, i) => `${i % 2 ? m : m.toUpperCase()} /api/m`),
    );
    expect(Object.keys(out.paths['/api/m'])).toEqual([...methods].sort());
  });

  it.each(['GET constructor', 'GET __proto__', 'GET toString'])(
    'looks the path up as an own key only: %s',
    (line) => {
      expect(() => pruneSpec(spec, [line])).toThrow('endpoint not in spec');
    },
  );

  it('sorts paths and methods and keeps path-level parameters first', () => {
    const multi = {
      ...spec,
      paths: {
        '/api/z': { post: { responses: {} } },
        '/api/m': {
          parameters: [{ name: 'id', in: 'path', required: true, schema: ref('P') }],
          put: { responses: {} },
          get: { responses: {} },
          delete: { responses: {} },
        },
        '/api/a': { get: { responses: {} } },
      },
      components: { schemas: { P: { type: 'integer' } } },
    };
    const out = pruneSpec(multi, ['PUT /api/m', 'POST /api/z', 'GET /api/m', 'GET /api/a']);
    expect(Object.keys(out.paths)).toEqual(['/api/a', '/api/m', '/api/z']);
    expect(Object.keys(out.paths['/api/m'])).toEqual(['parameters', 'get', 'put']);
    expect(out.paths['/api/m'].parameters).toEqual(multi.paths['/api/m'].parameters);
    expect(Object.keys(out.components.schemas)).toEqual(['P']);
  });

  it('carries servers and security over, and leaves them out when the spec has none', () => {
    const servers = [{ url: 'https://api.example.test' }];
    const security = [{ Bearer: [] }];
    const out = pruneSpec({ ...spec, servers, security }, ['GET /api/a']);
    expect(out.servers).toEqual(servers);
    expect(out.security).toEqual(security);

    const bare = pruneSpec(spec, ['GET /api/a']);
    expect(bare).not.toHaveProperty('servers');
    expect(bare).not.toHaveProperty('security');
  });
});

describe('pruneSpec: schema references', () => {
  it('terminates on cycles and keeps every schema in them', () => {
    const cyclic = specReturning('A', {
      A: { type: 'object', properties: { b: ref('B'), self: ref('A') } },
      B: { type: 'object', properties: { a: ref('A') } },
      Unused: { type: 'object' },
    });
    const out = pruneSpec(cyclic, ['GET /api/x']);
    expect(Object.keys(out.components.schemas)).toEqual(['A', 'B']);
  });

  it('follows references inside allOf, oneOf, anyOf, items and additionalProperties', () => {
    const composed = specReturning('Root', {
      Root: {
        allOf: [ref('FromAllOf')],
        oneOf: [ref('FromOneOf')],
        anyOf: [ref('FromAnyOf')],
        properties: {
          list: { type: 'array', items: ref('FromItems') },
          map: { type: 'object', additionalProperties: ref('FromAdditional') },
        },
      },
      FromAllOf: { type: 'string' },
      FromOneOf: { type: 'string' },
      FromAnyOf: { type: 'string' },
      FromItems: { type: 'string' },
      FromAdditional: { type: 'string' },
      Unused: { type: 'string' },
    });
    const out = pruneSpec(composed, ['GET /api/x']);
    expect(Object.keys(out.components.schemas)).toEqual([
      'FromAdditional',
      'FromAllOf',
      'FromAnyOf',
      'FromItems',
      'FromOneOf',
      'Root',
    ]);
  });

  it('follows references in parameters and request bodies of the kept operations', () => {
    const wide = {
      ...spec,
      paths: {
        '/api/w': {
          post: {
            parameters: [{ name: 'q', in: 'query', schema: ref('Query') }],
            requestBody: { content: { 'application/json': { schema: ref('Body') } } },
            responses: {},
          },
        },
      },
      components: {
        schemas: {
          Query: { type: 'string' },
          Body: { type: 'object' },
          Unused: { type: 'object' },
        },
      },
    };
    const out = pruneSpec(wide, ['POST /api/w']);
    expect(Object.keys(out.components.schemas)).toEqual(['Body', 'Query']);
  });

  it('fails when a referenced schema is missing', () => {
    expect(() => pruneSpec(specReturning('Missing', {}), ['GET /api/x'])).toThrow(
      'schema referenced but missing: Missing',
    );
  });

  it('does not mistake an inherited object property for a schema', () => {
    expect(() => pruneSpec(specReturning('constructor', {}), ['GET /api/x'])).toThrow(
      'schema referenced but missing: constructor',
    );
  });

  it('fails on a reference outside #/components/schemas/', () => {
    const operationRef = {
      ...spec,
      paths: {
        '/api/p': { get: { parameters: [{ $ref: '#/components/parameters/Foo' }], responses: {} } },
      },
    };
    expect(() => pruneSpec(operationRef, ['GET /api/p'])).toThrow(
      'unsupported $ref: #/components/parameters/Foo',
    );

    const schemaRef = specReturning('A', {
      A: { type: 'object', properties: { x: { $ref: '#/definitions/X' } } },
    });
    expect(() => pruneSpec(schemaRef, ['GET /api/x'])).toThrow('unsupported $ref: #/definitions/X');
  });

  it('does not take a property that is named $ref for a reference', () => {
    const odd = specReturning('A', {
      A: { type: 'object', properties: { $ref: { type: 'string' } } },
    });
    const out = pruneSpec(odd, ['GET /api/x']);
    expect(Object.keys(out.components.schemas)).toEqual(['A']);
  });
});

// The pinned document says a lot in prose (descriptions, summaries, examples). Only its shape is kept: names,
// paths, types, enums, formats, limits, nullability and what is required.
describe('pruneSpec: no prose', () => {
  const prose = {
    openapi: '3.0.1',
    info: {
      title: 'An API',
      description: 'About the API.',
      termsOfService: 'https://example.test/terms',
      contact: { name: 'Support', email: 'support@example.test' },
      license: { name: 'Some licence' },
      version: 'v2.0',
    },
    servers: [{ url: 'https://api.example.test', description: 'Production' }],
    tags: [{ name: 'Things', description: 'All about things' }],
    externalDocs: { url: 'https://example.test/docs' },
    paths: {
      '/api/things': {
        description: 'A path item',
        summary: 'Things',
        parameters: [
          {
            name: 'PageNumber',
            in: 'query',
            description: 'The page',
            example: 1,
            schema: { type: 'integer', format: 'int32', minimum: 1, description: 'A page number' },
          },
        ],
        get: {
          tags: ['Things'],
          summary: 'List things',
          description: '<h2>List things</h2>',
          operationId: 'listThings',
          externalDocs: { url: 'https://example.test/list' },
          'x-internal': true,
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': {
                  schema: ref('Thing'),
                  example: { title: 'A title' },
                  examples: { one: { summary: 'One', value: { title: 'A title' } } },
                },
              },
            },
            default: {
              description: 'Anything else',
              content: { 'text/plain': { schema: { type: 'string', description: 'text' } } },
            },
          },
          security: [{ Bearer: [] }],
        },
      },
    },
    components: {
      schemas: {
        Thing: {
          title: 'Thing',
          description: 'A thing',
          type: 'object',
          required: ['title', 'kind'],
          'x-tag-group': 'things',
          properties: {
            title: { type: 'string', maxLength: 50, description: 'The title', example: 'A title' },
            kind: {
              type: 'integer',
              format: 'int32',
              enum: [1, 2],
              'x-enumNames': ['One', 'Two'],
              default: 1,
            },
            note: { type: 'string', nullable: true, readOnly: true, deprecated: true },
          },
        },
      },
      securitySchemes: {
        Bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'The token' },
      },
    },
  };

  it('drops every annotation, and keeps names, types, enums, defaults, limits and flags', () => {
    const out = pruneSpec(prose, ['GET /api/things']);
    expect(out).toEqual({
      openapi: '3.0.1',
      info: { version: 'v2.0' },
      servers: [{ url: 'https://api.example.test' }],
      paths: {
        '/api/things': {
          parameters: [
            {
              name: 'PageNumber',
              in: 'query',
              schema: { type: 'integer', format: 'int32', minimum: 1 },
            },
          ],
          get: {
            operationId: 'listThings',
            responses: {
              200: { content: { 'application/json': { schema: ref('Thing') } } },
              default: { content: { 'text/plain': { schema: { type: 'string' } } } },
            },
            security: [{ Bearer: [] }],
          },
        },
      },
      components: {
        schemas: {
          Thing: {
            type: 'object',
            required: ['title', 'kind'],
            properties: {
              title: { type: 'string', maxLength: 50 },
              kind: { type: 'integer', format: 'int32', enum: [1, 2], default: 1 },
              note: { type: 'string', nullable: true, readOnly: true, deprecated: true },
            },
          },
        },
        securitySchemes: { Bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
    });
  });

  it('leaves no annotation key anywhere, and does not change its input', () => {
    const before = structuredClone(prose);
    const out = pruneSpec(prose, ['GET /api/things']);
    expect(findProse(out)).toEqual([]);
    expect(prose).toEqual(before);
  });

  it('keeps a property called like an annotation, and drops the annotations of its schema', () => {
    const names = specReturning('Odd', {
      Odd: {
        type: 'object',
        required: ['description', 'title'],
        properties: {
          description: { type: 'string', description: 'prose about a property called description' },
          title: { type: 'string', title: 'Title', example: 'x' },
          summary: { type: 'string' },
          example: { type: 'string', example: 'y' },
          examples: { type: 'array', items: { type: 'string' }, example: ['z'] },
          tags: { type: 'array', items: { type: 'string' } },
          externalDocs: { type: 'string' },
          contact: { type: 'string' },
          'x-flag': { type: 'boolean', 'x-other': 1 },
          properties: { type: 'object', properties: { description: { type: 'integer' } } },
          default: { type: 'string', default: 'a' },
          enum: { type: 'string', enum: ['b'] },
        },
      },
    });
    const out = pruneSpec(names, ['GET /api/x']);
    expect(out.components.schemas.Odd).toEqual({
      type: 'object',
      required: ['description', 'title'],
      properties: {
        description: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        example: { type: 'string' },
        examples: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        externalDocs: { type: 'string' },
        contact: { type: 'string' },
        'x-flag': { type: 'boolean' },
        properties: { type: 'object', properties: { description: { type: 'integer' } } },
        default: { type: 'string', default: 'a' },
        enum: { type: 'string', enum: ['b'] },
      },
    });
    expect(findProse(out)).toEqual([]);
  });

  it('keeps a schema, a parameter and a security scheme that are called like an annotation', () => {
    const odd = {
      ...specReturning('title', {
        title: {
          type: 'object',
          properties: { description: { type: 'string', description: 'd' } },
        },
      }),
      components: {
        schemas: {
          title: {
            type: 'object',
            properties: { description: { type: 'string', description: 'd' } },
          },
        },
        securitySchemes: { summary: { type: 'http', scheme: 'bearer', description: 'd' } },
      },
    };
    odd.paths['/api/x'].get.parameters = [
      { name: 'tags', in: 'query', description: 'd', schema: { type: 'string' } },
    ];
    const out = pruneSpec(odd, ['GET /api/x']);
    expect(Object.keys(out.components.schemas)).toEqual(['title']);
    expect(out.components.schemas.title).toEqual({
      type: 'object',
      properties: { description: { type: 'string' } },
    });
    expect(out.components.securitySchemes).toEqual({ summary: { type: 'http', scheme: 'bearer' } });
    expect(out.paths['/api/x'].get.parameters).toEqual([
      { name: 'tags', in: 'query', schema: { type: 'string' } },
    ]);
  });

  it('copies the security requirements as they are: their keys are names of schemes', () => {
    const secured = {
      ...specReturning('A', { A: { type: 'string' } }),
      security: [{ tags: [], title: ['read'] }],
    };
    expect(pruneSpec(secured, ['GET /api/x']).security).toEqual([{ tags: [], title: ['read'] }]);
  });

  it('copies the value of a default, an enum and a const as it is', () => {
    const data = specReturning('D', {
      D: {
        type: 'object',
        default: { description: 'a value, not an annotation', title: 'also data' },
        properties: {
          kind: { enum: ['description', 'title', { example: 1 }], const: { summary: 's' } },
        },
      },
    });
    const out = pruneSpec(data, ['GET /api/x']);
    expect(out.components.schemas.D).toEqual({
      type: 'object',
      default: { description: 'a value, not an annotation', title: 'also data' },
      properties: {
        kind: { enum: ['description', 'title', { example: 1 }], const: { summary: 's' } },
      },
    });
  });

  it('findProse names where an annotation stands, and nothing else', () => {
    const found = findProse({
      info: { title: 't', version: 'v1' },
      paths: {
        '/api/x': {
          get: {
            summary: 's',
            responses: { 200: { description: 'ok' } },
            'x-a': 1,
          },
        },
      },
      components: {
        schemas: {
          Thing: { properties: { description: { type: 'string', example: 'e' } } },
        },
      },
    });
    expect(found).toEqual([
      '/info/title',
      '/paths/~1api~1x/get/summary',
      '/paths/~1api~1x/get/responses/200/description',
      '/paths/~1api~1x/get/x-a',
      '/components/schemas/Thing/properties/description/example',
    ]);
  });

  it('stripProse returns a document without annotations as an equal copy', () => {
    const plain = pruneSpec(prose, ['GET /api/things']);
    const again = stripProse(plain);
    expect(again).toEqual(plain);
    expect(again).not.toBe(plain);
  });
});
