import { readFileSync } from 'node:fs';
import AjvModule from 'ajv';
import addFormatsModule from 'ajv-formats';

// Both packages are CommonJS with a `default` export. Under NodeNext the default import is typed as the
// module namespace, whose `.default` is the class / function; at run time either may be what we get.
type AjvClass = typeof AjvModule.default;
const Ajv = ((AjvModule as unknown as { default?: AjvClass }).default ??
  AjvModule) as unknown as AjvClass;
type AddFormats = typeof addFormatsModule.default;
const addFormats = ((addFormatsModule as unknown as { default?: AddFormats }).default ??
  addFormatsModule) as unknown as AddFormats;

const SPEC_ID = 'https://facilioo.test/pruned.json';
const spec = JSON.parse(
  readFileSync(new URL('../../../spec/pruned.json', import.meta.url), 'utf8'),
) as {
  components: unknown;
};

/**
 * OpenAPI 3.0 allows `nullable` beside `allOf` (a wrapped $ref, as in `priority`). ajv refuses `nullable`
 * without a `type`, even in non-strict mode, so such a node becomes `anyOf: [the node, null]`: the same
 * meaning. Applied to the in-memory copy only; spec/pruned.json is not touched.
 */
function allowNull(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(allowNull);
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) out[key] = allowNull(value);
  if (typeof out.nullable === 'boolean' && out.type === undefined) {
    const { nullable, ...rest } = out;
    return nullable ? { anyOf: [rest, { type: 'null' }] } : rest;
  }
  return out;
}

const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int32', 'int64', 'double', 'float']) ajv.addFormat(format, true);
ajv.addSchema({ $id: SPEC_ID, components: allowNull(spec.components) });

/** Validates a request body against a schema of the official spec; [] means valid. */
export function bodyErrors(schemaName: string, body: unknown): string[] {
  const validate = ajv.compile({ $ref: `${SPEC_ID}#/components/schemas/${schemaName}` });
  return validate(body)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || '(root)'} ${e.message}`);
}
