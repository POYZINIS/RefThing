import { fontFamily, fontGeneration, fontString, type NoteFont } from '@/canvas/nodes/noteText';

/** The weights a font can draw: any between two, or only certain ones. */
export type Weights = { from: number; to: number } | { steps: number[] };

const TRIED = [100, 200, 300, 350, 400, 500, 600, 700, 800, 900];
const cache = new Map<string, Weights>();

/**
 * A variable font the user added draws every weight in its range. Any other
 * font is asked: its text is drawn at each weight, and the ones that look
 * the same are one step (installed fonts snap to the weights they come in).
 */
export function weightsOf(font: NoteFont): Weights {
  if (typeof font !== 'string') {
    const from = Math.min(...font.files.map((file) => file.weight[0]));
    const to = Math.max(...font.files.map((file) => file.weight[1]));
    if (font.files.some((file) => file.weight[0] < file.weight[1])) return { from, to };
  }
  const family = fontFamily(font);
  const key = `${fontGeneration()}|${family}`;
  const known = cache.get(key);
  if (known) return known;
  const weights = { steps: distinctWeights(TRIED, inkOf(family)) };
  cache.set(key, weights);
  return weights;
}

/** How much ink a line of text takes at a weight. */
function inkOf(family: string): (weight: number) => number {
  const canvas = new OffscreenCanvas(420, 56);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  return (weight) => {
    if (!context) return 0;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.font = fontString(family, 40, { weight });
    context.fillText('Hamburgefonstiv', 4, 40);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let ink = 0;
    for (let at = 3; at < data.length; at += 4) ink += data[at] ?? 0;
    return ink;
  };
}

/** One weight for each look, named by the usual number for it. */
export function distinctWeights(
  weights: readonly number[],
  look: (weight: number) => number,
): number[] {
  const groups: { look: number; weights: number[] }[] = [];
  for (const weight of weights) {
    const drawn = look(weight);
    const last = groups.at(-1);
    if (last && last.look === drawn) last.weights.push(weight);
    else groups.push({ look: drawn, weights: [weight] });
  }
  return groups.map(
    (group) =>
      [400, 700].find((usual) => group.weights.includes(usual)) ?? (group.weights.at(-1) as number),
  );
}

/** The step nearest a weight (its index). */
export function nearestStep(steps: readonly number[], weight: number): number {
  let best = 0;
  for (const [index, step] of steps.entries()) {
    if (Math.abs(step - weight) < Math.abs((steps[best] as number) - weight)) best = index;
  }
  return best;
}
