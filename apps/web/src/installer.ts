/**
 * In the installer, a step that is already set up has one button: it goes on,
 * saving any changes first. Without changes there is nothing to save.
 */
export interface InstallerStep {
  /** The last step finishes the installer; the others go to the next step. */
  last: boolean;
}

/** The label of a set-up step's one button. */
export function goOnLabel(step: InstallerStep, changed: boolean): string {
  if (changed) return step.last ? 'Save and finish' : 'Save and go on';
  return step.last ? 'Finish' : 'Next';
}
