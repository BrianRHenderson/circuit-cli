import { Ajv, type Options } from 'ajv';
import formats from 'ajv-formats';

/** Every JSON Schema in Circuit is compiled here, so formats such as `email` work the same everywhere. */
export function jsonSchemas(options: Options = {}) {
  return formats.default(new Ajv({ allErrors: true, ...options }));
}
