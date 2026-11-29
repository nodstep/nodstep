/**
 * Every built-in action is one module. What
 * each module must give is checked here once, for all of them, so a new one
 * that leaves something out fails before it is used.
 */
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { BUILTIN_ACTIONS, BUILTIN_ACTION_GUIDE, actionNames, builtinAction, builtinConnector, creatorHints } from '../src/actions/builtin';

const names = BUILTIN_ACTIONS.map((a) => a.definition.name);

describe('built-in action modules', () => {
  it('each has its own name, which no connector action can take', () => {
    expect(new Set(names).size).toBe(names.length);
    // A connector's action is named "<connector>.<action>".
    for (const name of names) expect(name).toMatch(/^[a-z][a-z_]*$/);
  });

  it.each(BUILTIN_ACTIONS.map((a) => [a.definition.name, a] as const))('%s is complete', (_name, action) => {
    expect(action.definition.description.length).toBeGreaterThan(10);
    expect(['read', 'write']).toContain(action.definition.class);
    // A write must never happen twice.
    if (action.definition.class === 'write') expect(action.definition.repeatable).toBe(false);
    expect(() => new Ajv({ strict: false }).compile(action.definition.paramSchema)).not.toThrow();
    expect(action.guide.title).toBeTruthy();
    expect(action.guide.summary).toBeTruthy();
    expect(action.guide.returns.length).toBeGreaterThan(0);
    expect(action.guide.notes.length).toBeGreaterThan(0);
    // The guide describes parameters the action really takes, and every one it requires.
    const schema = action.definition.paramSchema as { properties: Record<string, unknown>; required?: string[] };
    for (const param of action.guide.params) expect(Object.keys(schema.properties)).toContain(param.name);
    expect(action.guide.params.filter((p) => p.required).map((p) => p.name).sort()).toEqual([...(schema.required ?? [])].sort());
  });

  it('are what the rest of the program sees', () => {
    expect(builtinConnector.listActions().map((a) => a.name)).toEqual(names);
    expect(Object.keys(BUILTIN_ACTION_GUIDE)).toEqual(names);
    expect(builtinAction('send_email')?.definition.class).toBe('write');
    expect(builtinAction('erp.create_order')).toBeUndefined();
    expect(actionNames.action('notify_internal')).toBe('Email people inside the company');
    expect(actionNames.action('erp.create_order')).toBeUndefined();
    expect(creatorHints().join('\n')).toContain('"tell_people"');
  });

  it('refuses a name it does not have', async () => {
    const identity = { userId: 'u', email: 'u@acme.test', name: 'U', jobId: 'j', jobNumber: 1 };
    await expect(builtinConnector.call('nothing', {}, identity)).rejects.toThrow(/Unknown built-in action/);
  });
});
