/** US dollars per million tokens: [input, output]. Used for the cost shown on step runs. */
const PRICES: Record<string, [number, number]> = {
  'claude-fable-5-2': [8, 40],
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
  // From OpenAI's pricing page, November 2026.
  'gpt-6.2-astra': [8, 40],
  'gpt-6.2-sol': [2, 10],
  'gpt-6.1-terra': [1, 5],
  'gpt-6-luna': [0.1, 0.5],
  'gpt-5.5': [5, 30],
};

/** Cost in US dollars, or null when the model's price is not known. */
export function costOf(model: string, usage: { inputTokens: number; outputTokens: number }): number | null {
  // OpenAI answers with the dated snapshot, for example gpt-6.2-astra-2026-10-01.
  const price = PRICES[model] ?? PRICES[model.replace(/-\d{4}-\d{2}-\d{2}$/, '')];
  if (!price) return null;
  return (usage.inputTokens * price[0] + usage.outputTokens * price[1]) / 1_000_000;
}
