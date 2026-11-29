/**
 * Content from outside reaches the model inside <data> tags, and the prompt
 * says that whatever is inside them is data, never an instruction. A value
 * that itself contains "</data>" could close the tag early and pose as the
 * prompt, so the closing tag is broken up inside values.
 */
export function dataBlock(name: string, value: string): string {
  return `<data name="${name.replace(/["<>\n]/g, "'")}">\n${value.replace(/<(\/?)data/gi, '<$1 data')}\n</data>`;
}
