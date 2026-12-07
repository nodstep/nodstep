/**
 * The actions that ship with Nodstep. Each is one module of this folder;
 * to add one, write its file and add it to the list below.
 */
import { StepError } from '../../engine/types';
import type { Connector } from '../connector';
import { downloadFileAction } from './download-file';
import { makeFileAction } from './make-file';
import { notifyInternal } from './notify-internal';
import { readAttachmentAction } from './read-attachment';
import { searchJobHistoryAction } from './search-job-history';
import { sendEmail } from './send-email';
import { spreadsheetToTextAction } from './spreadsheet-to-text';
import { tellPeopleAction } from './tell-people';
import type { ActionGuide, BuiltinAction } from './types';

export { withoutEmptyLines } from './email';
export type { ActionGuide, BuiltinAction } from './types';

/** In the order of the Actions page: the everyday actions first. */
export const BUILTIN_ACTIONS: BuiltinAction[] = [
  notifyInternal,
  tellPeopleAction,
  sendEmail,
  downloadFileAction,
  makeFileAction,
  searchJobHistoryAction,
  readAttachmentAction,
  spreadsheetToTextAction,
];

const byName = new Map(BUILTIN_ACTIONS.map((a) => [a.definition.name, a]));

/** A built-in action by its name, such as "send_email". */
export const builtinAction = (name: string): BuiltinAction | undefined => byName.get(name);

/** The built-in actions behind the interface every connector has. */
export const builtinConnector: Connector = {
  listActions: () => BUILTIN_ACTIONS.map((a) => a.definition),
  async call(action, params, identity, options) {
    const found = byName.get(action);
    if (!found) throw new StepError(`Unknown built-in action "${action}".`);
    return found.run(params, identity, { nodeId: options?.nodeId });
  },
};

/** What the Actions page says about each built-in action. */
export const BUILTIN_ACTION_GUIDE: Record<string, ActionGuide> = Object.fromEntries(BUILTIN_ACTIONS.map((a) => [a.definition.name, a.guide]));

/** Plain names for actions in a step list, such as "Email people inside the company" for notify_internal. */
export const actionNames = { action: (name: string): string | undefined => BUILTIN_ACTION_GUIDE[name]?.title };

/** What the workflow creator is told about single actions, one paragraph each. */
export const creatorHints = (): string[] => BUILTIN_ACTIONS.flatMap((a) => (a.creatorHint ? [a.creatorHint] : []));
