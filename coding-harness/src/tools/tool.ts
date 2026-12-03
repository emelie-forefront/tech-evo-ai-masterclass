export interface Tool {
  description: string;
  parameters: Record<string, unknown>;
  run: (input: any, signal: AbortSignal) => Promise<string>;
}

// JSON Schema for the arguments of a tool.
export function schema(properties: Record<string, { type: string; description: string }>, required: string[]) {
  return { type: "object", properties, required, additionalProperties: false };
}
