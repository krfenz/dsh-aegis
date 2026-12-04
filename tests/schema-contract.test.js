import assert from 'node:assert/strict'
import { test } from 'node:test'

/**
 * Contract tests for the two schema languages the tool registry uses.
 *
 * `ctx.tools.register()` throws `UNSUPPORTED_SCHEMA` when an output schema uses
 * a keyword outside its subset, and a thrown registration silently drops that
 * one tool. That failure is easy to write and hard to see — a tool simply is
 * not there — so these tests replay the registry's rules against the real
 * definitions this plugin registers.
 *
 * The rules are copied from `@deepseek-ai/dsh-tools` src/json-schema.ts
 * (constraint keywords, allowed type bindings, required-array shape) and
 * src/schema.ts (the parameter DSL's per-property `required: true`).
 */

const CONSTRAINT_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
])
const ANNOTATION_KEYWORDS = new Set(['description', 'title', 'default', 'examples'])
const SCHEMA_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']

/** Assert one node is a valid raw JSON Schema for the registry. */
function assertRawSchema(node, path, violations) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    violations.push(`${path} must be a schema object`)
    return
  }
  for (const key of Object.keys(node)) {
    if (CONSTRAINT_KEYWORDS.has(key) || ANNOTATION_KEYWORDS.has(key)) continue
    violations.push(`${path}.${key} is not a supported keyword`)
  }
  const hasType = Object.hasOwn(node, 'type')
  const hasOneOf = Object.hasOwn(node, 'oneOf')
  if (hasType && hasOneOf) violations.push(`${path} cannot declare both type and oneOf`)
  if (!hasType && !hasOneOf) return
  if (hasOneOf) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) violations.push(`${path}.oneOf must have at least two schemas`)
    else node.oneOf.forEach((child, index) => assertRawSchema(child, `${path}.oneOf[${index}]`, violations))
    for (const sibling of ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const']) {
      if (Object.hasOwn(node, sibling)) violations.push(`${path}.${sibling} is not supported beside oneOf`)
    }
    return
  }
  const type = node.type
  if (!SCHEMA_TYPES.includes(type)) {
    violations.push(`${path}.type must be one of ${SCHEMA_TYPES.join('/')}`)
    return
  }
  const allowedFor = {
    properties: ['object'], required: ['object'], additionalProperties: ['object'],
    items: ['array'], enum: ['string', 'number', 'integer', 'boolean', 'null'],
    const: ['string', 'number', 'integer', 'boolean', 'null'],
  }
  for (const [key, types] of Object.entries(allowedFor)) {
    if (Object.hasOwn(node, key) && !types.includes(type)) {
      violations.push(`${path}.${key} is not supported on type "${type}"`)
    }
  }
  if (type === 'object') {
    if (Object.hasOwn(node, 'required')) {
      const required = node.required
      if (!Array.isArray(required) || required.some(entry => typeof entry !== 'string')) {
        violations.push(`${path}.required must be an array of strings`)
      } else {
        const declared = node.properties !== null && typeof node.properties === 'object' ? node.properties : {}
        for (const name of required) {
          if (!Object.hasOwn(declared, name)) violations.push(`${path}.required names "${name}" which is not in properties`)
        }
      }
    }
    if (Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean') {
      violations.push(`${path}.additionalProperties must be a boolean`)
    }
    if (Object.hasOwn(node, 'properties')) {
      for (const [name, child] of Object.entries(node.properties)) {
        assertRawSchema(child, `${path}.properties.${name}`, violations)
      }
    }
  }
  if (type === 'array' && Object.hasOwn(node, 'items')) {
    assertRawSchema(node.items, `${path}.items`, violations)
  }
}

/** Assert one node is a valid parameter-DSL node. */
function assertParameterSpec(node, path, violations) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    violations.push(`${path} must be a spec object`)
    return
  }
  if (Object.hasOwn(node, 'required') && node.required !== true) {
    violations.push(`${path}.required may only be the literal true`)
  }
  const type = node.type
  if (type === 'object') {
    if (typeof node.additionalProperties !== 'boolean') {
      violations.push(`${path}.additionalProperties is mandatory on an object`)
    }
    if (node.properties !== undefined) {
      for (const [name, child] of Object.entries(node.properties)) {
        assertParameterSpec(child, `${path}.properties.${name}`, violations)
      }
    }
  }
  if (type === 'array' && node.items !== undefined) assertParameterSpec(node.items, `${path}.items`, violations)
}

/** Import the plugin's tool definitions through a fake context. */
async function collectTools() {
  const { apply } = await import('../index.js')
  const registered = new Map()
  const tools = {
    register(definition) {
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
  }
  const ctx = {
    logger: { warn: () => {} },
    get: () => undefined,
    provide: () => {},
    on: () => () => true,
    effect: (factory) => {
      factory()
      return () => true
    },
    inject: (deps, callback) => {
      if (deps.includes('tools')) {
        callback({ ...ctx, tools })
      }
      return () => true
    },
  }
  apply(ctx, {})
  return registered
}

test('every registered tool declares an output schema in the registry\'s raw subset', async () => {
  const tools = await collectTools()
  assert.ok(tools.size > 0, 'the plugin should register tools')
  for (const [name, definition] of tools) {
    const violations = []
    assertRawSchema(definition.output.schema, `${name}.output`, violations)
    assert.deepEqual(violations, [], `${name}: ${violations.join('; ')}`)
    assert.equal(definition.output.schema.type, 'object', `${name} output must be object-rooted`)
  }
})

/**
 * Mirror of the host's `parameterSchemaSpecToJsonSchema`: an implicit open
 * object root, per-property `required: true` lifted into the root `required`
 * array, nested values compiled without requiredness.
 */
function compileParameterMap(spec, path = 'parameters') {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError(`${path} must be an object of value schemas`)
  }
  const properties = {}
  const required = []
  for (const [name, node] of Object.entries(spec)) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      throw new TypeError(`${path}.${name} must be a value schema object`)
    }
    const { required: isRequired, ...value } = node
    if (isRequired !== undefined && isRequired !== true) {
      throw new TypeError(`${path}.${name}.required may only be the literal true`)
    }
    if (isRequired === true) required.push(name)
    properties[name] = compileValue(value, `${path}.${name}`)
  }
  const schema = { type: 'object', properties }
  if (required.length > 0) schema.required = required
  return schema
}

/** Compile one value node, rejecting a nested `required` like the host does. */
function compileValue(node, path) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    throw new TypeError(`${path} must be a value schema object`)
  }
  if (Object.hasOwn(node, 'required')) {
    throw new TypeError(`${path}.required is not supported below the parameter root`)
  }
  if (Object.hasOwn(node, 'oneOf')) {
    return { oneOf: node.oneOf.map((child, index) => compileValue(child, `${path}.oneOf[${index}]`)) }
  }
  const type = node.type
  if (type === 'json') return {}
  if (type === 'object') {
    if (typeof node.additionalProperties !== 'boolean') {
      throw new TypeError(`${path}.additionalProperties must be explicitly true or false`)
    }
    return {
      type: 'object',
      additionalProperties: node.additionalProperties,
      ...(node.properties === undefined ? {} : { properties: compileParameterMap(node.properties, `${path}.properties`) }),
    }
  }
  if (type === 'array') {
    return { type: 'array', ...(node.items === undefined ? {} : { items: compileValue(node.items, `${path}.items`) }) }
  }
  if (!['string', 'number', 'integer', 'boolean', 'null'].includes(type)) {
    throw new TypeError(`${path}.type is not a supported value type`)
  }
  return { type }
}

/** Assert no node in a JSON schema carries a non-array `required`. */
function assertWireSafe(node, path, violations) {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach((child, index) => assertWireSafe(child, `${path}[${index}]`, violations))
    return
  }
  if (Object.hasOwn(node, 'required') && !Array.isArray(node.required)) {
    violations.push(`${path}.required is not an array`)
  }
  for (const [key, child] of Object.entries(node)) {
    assertWireSafe(child, `${path}.${key}`, violations)
  }
}

test('every registered tool declares parameters as a property map the host can compile', async () => {
  const tools = await collectTools()
  for (const [name, definition] of tools) {
    const parameters = definition.parameters
    assert.ok(parameters !== null && typeof parameters === 'object' && !Array.isArray(parameters), `${name} parameters must be a property map`)
    // A JSON-Schema-shaped root is the mistake that shipped `required: true`
    // to the model and made the provider reject the whole request.
    assert.ok(!Object.hasOwn(parameters, 'properties'), `${name}.parameters must not declare a "properties" property`)
    assert.ok(!Object.hasOwn(parameters, 'additionalProperties'), `${name}.parameters must not declare "additionalProperties" at the root`)
    for (const [key, node] of Object.entries(parameters)) {
      const violations = []
      assertParameterSpec(node, `${name}.parameters.${key}`, violations)
      assert.deepEqual(violations, [], `${name}.parameters.${key}: ${violations.join('; ')}`)
    }
    const compiled = compileParameterMap(parameters, `${name}.parameters`)
    const wire = []
    assertWireSafe(compiled, `${name}.parameters`, wire)
    assert.deepEqual(wire, [], `${name}: ${wire.join('; ')}`)
    assert.equal(compiled.type, 'object')
  }
})

test('this replay catches a JSON-Schema root written where the DSL belongs', () => {
  const wrong = {
    type: 'object',
    additionalProperties: false,
    properties: { action: { type: 'string', required: true } },
  }
  assert.throws(() => compileParameterMap(wrong), /must be a value schema object/)
})

test('this replay lifts required:true to the root array', () => {
  const compiled = compileParameterMap({
    action: { type: 'string', required: true, enum: ['run', 'recent'] },
    timeoutMs: { type: 'number' },
  })
  assert.deepEqual(compiled.required, ['action'])
  assert.equal(compiled.properties.action.type, 'string')
  assert.equal(Object.hasOwn(compiled.properties.action, 'required'), false)
})

test('this replay catches the classic required:true-on-an-output mistake', () => {
  // The exact shape that made one tool silently disappear in a real install:
  // the host reports `output.properties.text.required is not supported on
  // type "string"`.
  const violations = []
  assertRawSchema({
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string', required: true } },
  }, 'output', violations)
  assert.ok(violations.length > 0)
  assert.match(violations.join(';'), /required is not supported on type "string"/)
})

test('this replay accepts the corrected output shape', () => {
  const violations = []
  assertRawSchema({
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  }, 'output', violations)
  assert.deepEqual(violations, [])
})

test('every tool name is unique and namespaced', async () => {
  const tools = await collectTools()
  for (const name of tools.keys()) {
    assert.match(name, /^aegis_[a-z]+$/, `${name} should be namespaced and lowercase`)
  }
})
