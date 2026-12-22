#!/usr/bin/env node
// Reduces facilioo's OpenAPI document to the endpoints this project uses, and to their shape alone: the text
// that explains them (descriptions, summaries, examples) is left out, so spec/pruned.json and the types
// generated from it carry none of it. The document itself is not part of the repository.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REF_PREFIX = '#/components/schemas/';
const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

// The keywords that carry text for readers, examples or links instead of shape. They are removed everywhere
// they are a keyword, and so are all extensions (x-...). Never a property, a schema, a parameter or a response
// that happens to be called like one of them: see NAME_MAPS.
export const PROSE_KEYS = Object.freeze(
  new Set([
    'description',
    'summary',
    'title',
    'example',
    'examples',
    'externalDocs',
    'tags',
    'contact',
    'termsOfService',
    'license',
    '$comment',
  ]),
);
const isProse = (key) => PROSE_KEYS.has(key) || key.startsWith('x-');

// Keys of these objects are names the document defines (of a property, a schema, a response code, a media
// type, a header ...), not keywords. A name is kept whatever it is; only what is inside its value is looked at.
// A key is read this way wherever it stands, which is right because none of them is also a keyword with a
// different meaning in a place that holds one of them (parameters and requestBodies are lists in an operation,
// and a list's items are never read as names).
const NAME_MAPS = new Set([
  'properties',
  'patternProperties',
  'schemas',
  'parameters',
  'requestBodies',
  'responses',
  'headers',
  'content',
  'links',
  'callbacks',
  'encoding',
  'mapping',
  'variables',
  'scopes',
  'securitySchemes',
  'paths',
]);

// The value of these keywords is data (a default, the allowed values, the security requirements, whose keys are
// the names of schemes), not a part of the document's own structure: it is copied as it is, and a key inside it
// is never an annotation.
const DATA_KEYS = new Set(['default', 'enum', 'const', 'security']);

/**
 * A copy of the document without its prose: every PROSE_KEYS key and every x- extension, where it is a keyword.
 * onDrop(pointer) is told where each one stood (a JSON pointer).
 */
function withoutProse(node, onDrop, pointer = '', inNames = false) {
  if (Array.isArray(node)) {
    return node.map((item, i) => withoutProse(item, onDrop, `${pointer}/${i}`));
  }
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    const at = `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
    if (!inNames && isProse(key)) {
      onDrop(at);
    } else if (!inNames && DATA_KEYS.has(key)) {
      out[key] = structuredClone(value);
    } else {
      out[key] = withoutProse(value, onDrop, at, !inNames && NAME_MAPS.has(key));
    }
  }
  return out;
}

/** A copy of an OpenAPI document with its prose removed (see PROSE_KEYS). */
export const stripProse = (spec) => withoutProse(spec, () => {});

/** The JSON pointers of the prose in an OpenAPI document; [] when there is none. */
export function findProse(spec) {
  const found = [];
  withoutProse(spec, (pointer) => found.push(pointer));
  return found;
}

export function pruneSpec(spec, endpointLines) {
  const wanted = new Map();
  for (const raw of endpointLines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [method, path, extra] = line.split(/\s+/);
    if (!method || !path || extra) throw new Error(`bad endpoints line: ${raw}`);
    const m = method.toLowerCase();
    // A whitelist and own-key lookups: "parameters", "constructor" or "__proto__" are keys of a path item,
    // not operations.
    if (!HTTP_METHODS.has(m)) throw new Error(`bad endpoints line (unknown HTTP method): ${raw}`);
    const item = spec.paths && Object.hasOwn(spec.paths, path) ? spec.paths[path] : undefined;
    if (!item || !Object.hasOwn(item, m)) {
      throw new Error(`endpoint not in spec: ${method.toUpperCase()} ${path}`);
    }
    if (!wanted.has(path)) wanted.set(path, new Set());
    wanted.get(path).add(m);
  }

  const paths = Object.fromEntries(
    [...wanted.keys()].sort().map((path) => {
      const source = spec.paths[path];
      const out = {};
      if (source.parameters) out.parameters = source.parameters;
      for (const m of [...wanted.get(path)].sort()) out[m] = source[m];
      return [path, out];
    }),
  );

  const schemas = spec.components?.schemas ?? {};
  const keep = new Set();
  const queue = [];
  const visit = (node) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (key === '$ref' && typeof value === 'string') {
          // Only schema references are followed. Anything else would be dropped by the pruning and
          // fail later, in the type generator, with a worse message.
          if (!value.startsWith(REF_PREFIX)) {
            if (value.startsWith('#/')) throw new Error(`unsupported $ref: ${value}`);
            continue;
          }
          const name = value.slice(REF_PREFIX.length);
          if (!keep.has(name)) {
            keep.add(name);
            queue.push(name);
          }
        } else {
          visit(value);
        }
      }
    }
  };
  visit(paths);
  while (queue.length > 0) {
    const name = queue.shift();
    if (!Object.hasOwn(schemas, name)) throw new Error(`schema referenced but missing: ${name}`);
    visit(schemas[name]);
  }

  const components = { schemas: Object.fromEntries([...keep].sort().map((n) => [n, schemas[n]])) };
  if (spec.components?.securitySchemes)
    components.securitySchemes = spec.components.securitySchemes;
  // Of info only the version stays: the rest (title, description, terms, contact) is text about the API.
  const info = spec.info?.version === undefined ? {} : { version: spec.info.version };
  const out = { openapi: spec.openapi, info, paths, components };
  if (spec.servers) out.servers = spec.servers;
  if (spec.security) out.security = spec.security;
  return stripProse(out);
}

// Compare real paths: import.meta.url resolves symlinks and junctions, process.argv[1] does not.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  // The spec files live next to this script's package, whatever the current directory is.
  const specDir = new URL('../spec/', import.meta.url);
  const source = new URL('swagger.v2.json', specDir);
  if (!existsSync(source)) {
    // The document is not in the repository (see spec/README.md): it is downloaded to this place.
    console.error(
      'spec/swagger.v2.json is not on disk. It is not part of the repository; run: npm run spec:update',
    );
    process.exit(1);
  }
  const spec = JSON.parse(readFileSync(source, 'utf8'));
  const lines = readFileSync(new URL('endpoints.txt', specDir), 'utf8').split(/\r?\n/);
  const pruned = pruneSpec(spec, lines);
  writeFileSync(new URL('pruned.json', specDir), JSON.stringify(pruned, null, 2) + '\n');
  console.log(
    `spec/pruned.json: ${Object.keys(pruned.paths).length} paths, ${Object.keys(pruned.components.schemas).length} schemas`,
  );
}
