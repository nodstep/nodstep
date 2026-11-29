import { Ajv } from 'ajv';
import { ModelError, type JsonSchema } from './adapter';

const ajv = new Ajv({ allErrors: true, strict: false });

/**
 * Parse a model's text response and check it against the schema. This runs
 * for every provider, so the platform never trusts a provider's own
 * guarantee of schema conformance.
 */
export function parseStructured<T>(text: string, schema: JsonSchema): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new ModelError('invalid_output', 'The model response was not valid JSON.', false, { cause });
  }
  const validate = ajv.compile(schema);
  if (!validate(value)) {
    throw new ModelError('invalid_output', `The model response did not match the schema: ${ajv.errorsText(validate.errors)}`);
  }
  return value as T;
}
