import { ProrootsError, type BoundTool, type ZodLikeSchema } from './types.js';

function isZodLike(value: unknown): value is ZodLikeSchema {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.safeParse === 'function' ||
    typeof obj.toJSONSchema === 'function' ||
    typeof obj._def === 'object' ||
    typeof obj.def === 'object'
  );
}

function zodDef(schema: unknown): Record<string, unknown> | null {
  if (!schema || typeof schema !== 'object') return null;
  const obj = schema as Record<string, unknown>;
  if (obj._def && typeof obj._def === 'object') return obj._def as Record<string, unknown>;
  if (obj.def && typeof obj.def === 'object') return obj.def as Record<string, unknown>;
  return null;
}

function isZodOptional(schema: unknown): boolean {
  const def = zodDef(schema);
  if (!def) return false;
  const kind = String(def.typeName ?? def.type ?? '');
  return (
    kind === 'ZodOptional' ||
    kind === 'optional' ||
    kind === 'ZodDefault' ||
    kind === 'default'
  );
}

function convertZodNode(node: unknown): Record<string, unknown> {
  if (!node || typeof node !== 'object') return {};
  const obj = node as ZodLikeSchema;
  if (typeof obj.toJSONSchema === 'function') {
    return obj.toJSONSchema();
  }
  const def = zodDef(node);
  if (!def) {
    return node as Record<string, unknown>;
  }

  const kind = String(def.typeName ?? def.type ?? '');
  const desc =
    typeof obj.description === 'string'
      ? obj.description
      : typeof def.description === 'string'
        ? def.description
        : undefined;

  const attachDesc = (s: Record<string, unknown>): Record<string, unknown> => {
    if (desc && !s.description) s.description = desc;
    return s;
  };

  switch (kind) {
    case 'ZodString':
    case 'string':
      return attachDesc({ type: 'string' });
    case 'ZodNumber':
    case 'number':
      return attachDesc({ type: 'number' });
    case 'ZodBoolean':
    case 'boolean':
      return attachDesc({ type: 'boolean' });
    case 'ZodLiteral':
    case 'literal': {
      const val = 'value' in def ? def.value : Array.isArray(def.values) ? def.values[0] : undefined;
      return attachDesc({ enum: [val] });
    }
    case 'ZodEnum':
    case 'enum': {
      const vals = Array.isArray(def.values)
        ? def.values
        : def.entries && typeof def.entries === 'object'
          ? Object.values(def.entries as Record<string, unknown>)
          : [];
      return attachDesc({ type: 'string', enum: vals });
    }
    case 'ZodArray':
    case 'array': {
      const inner = def.type && typeof def.type === 'object' ? def.type : def.element;
      return attachDesc({ type: 'array', items: convertZodNode(inner) });
    }
    case 'ZodRecord':
    case 'record': {
      const valType = def.valueType;
      return attachDesc({ type: 'object', additionalProperties: convertZodNode(valType) });
    }
    case 'ZodOptional':
    case 'optional':
    case 'ZodDefault':
    case 'default':
    case 'ZodNullable':
    case 'nullable':
      return attachDesc(convertZodNode(def.innerType));
    case 'ZodUnion':
    case 'union': {
      const opts = Array.isArray(def.options) ? def.options : [];
      return attachDesc({ anyOf: opts.map((o) => convertZodNode(o)) });
    }
    case 'ZodObject':
    case 'object': {
      const rawShape = typeof def.shape === 'function' ? (def.shape as () => Record<string, unknown>)() : def.shape;
      const shape = rawShape && typeof rawShape === 'object' ? (rawShape as Record<string, unknown>) : {};
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        properties[key] = convertZodNode(fieldSchema);
        if (!isZodOptional(fieldSchema)) {
          required.push(key);
        }
      }
      const out: Record<string, unknown> = { type: 'object', properties };
      if (required.length > 0) {
        out.required = required;
      }
      return attachDesc(out);
    }
    default:
      return attachDesc({ type: 'object' });
  }
}

/**
 * Converts either a plain JSON Schema object or a Zod v3/v4 schema into a JSON Schema object.
 */
export function schemaFromZod(
  schema: Record<string, unknown> | ZodLikeSchema,
): Record<string, unknown> {
  if (!isZodLike(schema)) {
    return schema;
  }
  return convertZodNode(schema);
}

/** Validates structured JSON output against a Zod-like schema when provided. */
export function parseStructuredOutput<T = unknown>(
  raw: unknown,
  schema?: Record<string, unknown> | ZodLikeSchema<T>,
): T | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (schema && isZodLike(schema)) {
    if (typeof schema.safeParse === 'function') {
      const res = schema.safeParse(raw);
      if (!res.success) {
        throw new ProrootsError(
          `proroots: structured output failed schema validation: ${res.error?.message ?? 'invalid payload'}`,
        );
      }
      return res.data;
    }
    if (typeof schema.parse === 'function') {
      return schema.parse(raw);
    }
  }
  return raw as T;
}

export interface DefineToolOptions<In = Record<string, unknown>> {
  name: string;
  description: string;
  /** Plain JSON Schema object or Zod v3/v4 schema. */
  schema?: Record<string, unknown> | ZodLikeSchema<In>;
  /** Local TypeScript callback executed when the agent invokes this tool. */
  handler: (input: In) => unknown | Promise<unknown>;
}

/**
 * Defines a typed client-contributed tool (accepting either plain JSON Schema or
 * a Zod v3/v4 schema with automatic runtime validation) ready to pass to
 * `client.runTurn({ tools: [...] })`.
 */
export function defineTool<In = Record<string, unknown>>(
  options: DefineToolOptions<In>,
): BoundTool {
  const rawSchema = options.schema;
  const jsonSchema = rawSchema ? schemaFromZod(rawSchema) : { type: 'object' };

  return {
    definition: {
      name: options.name,
      description: options.description,
      schema: jsonSchema,
    },
    handler: async (input: Record<string, unknown>): Promise<string> => {
      let validated: unknown = input;
      if (rawSchema && isZodLike(rawSchema) && typeof rawSchema.safeParse === 'function') {
        const res = rawSchema.safeParse(input);
        if (!res.success) {
          throw new Error(`invalid input for ${options.name}: ${res.error?.message ?? 'validation failed'}`);
        }
        validated = res.data;
      }
      const out = await options.handler(validated as In);
      return typeof out === 'string' ? out : JSON.stringify(out);
    },
  };
}
