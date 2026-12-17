import { z } from "zod";
import type { PanelTool } from "./panel-tools";

// A decoder that must fill every key needs a sentinel for omission. Native
// nullable inputs (notably write_note.expected_version) own their null.
function nullMeansAbsent(field: z.core.$ZodType) {
  return z.safeParse(field, undefined).success && !z.safeParse(field, null).success;
}

type Schema = z.core.JSONSchema.JSONSchema;

// Pi strict sampling rejects array unions in anyOf. Keep enums in a
// separate branch so Gemini only sees string enum members.
function nullable(field: Schema): Schema {
  if (
    typeof field.type === "string" &&
    field.type !== "object" &&
    !field.enum &&
    !("const" in field)
  )
    return { ...field, type: [field.type, "null"] };
  const { description, ...inner } = field;
  return { description, anyOf: [inner, { type: "null" }] };
}

export function panelToolJsonSchema(tool: PanelTool, { omitEmptyStringEnums = false } = {}) {
  const root = z.object(tool.shape);
  const { $schema: _, ...schema } = z.toJSONSchema(root, {
    io: "input",
    override({ zodSchema, jsonSchema: s }) {
      // Gemini rejects empty enum members. The host still enforces the original enum.
      if (omitEmptyStringEnums && s.enum?.includes("")) {
        s.description = [s.description, `One of ${s.enum.map((v) => JSON.stringify(v)).join(", ")}`]
          .filter(Boolean)
          .join(". ");
        delete s.enum;
      }
      if (!(zodSchema instanceof z.ZodObject) || !s.properties) return;
      if (zodSchema !== root || tool.strictArgs !== false) s.additionalProperties ??= false;
      const shape: z.ZodRawShape = zodSchema.shape;
      for (const [key, field] of Object.entries(s.properties)) {
        if (typeof field === "object" && nullMeansAbsent(shape[key]))
          s.properties[key] = nullable(field);
      }
    },
  });
  return schema;
}

function normalizeValue(schema: z.core.$ZodType, value: unknown): unknown {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable)
    return normalizeValue(schema.unwrap(), value);
  if (schema instanceof z.ZodArray && Array.isArray(value))
    return value.map((item) => normalizeValue(schema.element, item));
  if (schema instanceof z.ZodObject && z.util.isObject(value))
    return normalizePanelToolArgs(schema.shape, value);
  return value;
}

export function normalizePanelToolArgs(shape: z.ZodRawShape, args: Record<string, unknown>) {
  const result = { ...args };
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(shape, key)) continue;
    const field = shape[key];
    if (value === null && nullMeansAbsent(field)) delete result[key];
    else if (value && typeof value === "object") result[key] = normalizeValue(field, value);
  }
  return result;
}
