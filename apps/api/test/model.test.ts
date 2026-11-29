import { describe, expect, it } from 'vitest';
import { MockAdapter, ModelError } from '../src/model';

const schema = {
  type: 'object',
  properties: { amount: { type: 'number' }, currency: { type: 'string' } },
  required: ['amount', 'currency'],
  additionalProperties: false,
};
const request = { messages: [{ role: 'user' as const, content: 'HKD 3,480' }], jsonSchema: schema };

describe('model adapter contract', () => {
  it('returns a schema-valid structured response', async () => {
    const adapter = new MockAdapter(() => ({ amount: 3480, currency: 'HKD' }));
    const result = await adapter.complete<{ amount: number; currency: string }>(request);
    expect(result.structured).toEqual({ amount: 3480, currency: 'HKD' });
    expect(adapter.calls).toHaveLength(1);
  });

  it('rejects a response that does not match the schema', async () => {
    const adapter = new MockAdapter(() => ({ amount: 'a lot', currency: 'HKD' }));
    await expect(adapter.complete(request)).rejects.toMatchObject({ name: 'ModelError', kind: 'invalid_output' });
  });

  it('rejects a response that is not JSON', async () => {
    const adapter = new MockAdapter(() => 'Sure! Here is the JSON you asked for');
    await expect(adapter.complete(request)).rejects.toBeInstanceOf(ModelError);
  });
});
