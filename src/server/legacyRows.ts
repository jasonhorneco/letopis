import type { View } from './views';
import { inside } from './views';
import { setImmediate as nextTurn } from 'node:timers/promises';

// Emit one valid JSON message without materializing millions of nested arrays.
// The caller holds this completed frame until the final chunk or cancellation.
export async function* legacyRows(message: object, rows: Float64Array, view: View) {
  yield JSON.stringify({ ...message, people: undefined }).slice(0, -1) + ',"people":[';
  let first = true;
  for (let start = 0; start < rows.length; start += 4096 * 9) {
    let chunk = '';
    const end = Math.min(rows.length, start + 4096 * 9);
    for (let i = start; i < end; i += 9) {
      if (view.map && !inside(view, rows[i+1] / 10, rows[i+2] / 10)) continue;
      const row = Array.from(rows.subarray(i, i + 9));
      row[1] -= view.x0 * 10;
      row[2] -= view.y0 * 10;
      chunk += (first ? '' : ',') + JSON.stringify(row);
      first = false;
    }
    if (chunk) yield chunk;
    await nextTurn();
  }
  yield ']}';
}
