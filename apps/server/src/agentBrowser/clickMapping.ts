/** Only bounded numbers and fixed tag/role names may leave a browser click. */
export interface ClickMapping {
  screen: [number | null, number | null];
  inner: [number | null, number | null];
  dpr: number | null;
  visual: [number | null, number | null, number | null];
  zoom: number | null;
  requested: [number | null, number | null];
  dispatched: [number | null, number | null] | null;
  hit: { tag: string; role: string; ownerRole?: string } | null;
  clickObserved?: boolean;
}
const tags = new Set(['a','button','div','input','label','span','svg','iframe','form','section','main','body','html','p','other']);
const roles = new Set(['button','radio','tab','slider','link','option','menuitem','dialog','group','other']);
const num = (x: unknown): number | null => typeof x === 'number' && Number.isFinite(x) ? Math.round(Math.max(-1000000, Math.min(1000000, x)) * 100) / 100 : null;
const pair = (x: unknown): [number | null, number | null] => Array.isArray(x) ? [num(x[0]), num(x[1])] : [null, null];
export function safeClickMapping(value: unknown): ClickMapping | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>, h = v.hit && typeof v.hit === 'object' && !Array.isArray(v.hit) ? v.hit as Record<string, unknown> : null;
  const visual = Array.isArray(v.visual) ? v.visual : [];
  return {screen:pair(v.screen), inner:pair(v.inner), dpr:num(v.dpr), visual:[num(visual[0]),num(visual[1]),num(visual[2])], zoom:num(v.zoom), requested:pair(v.requested), dispatched:v.dispatched === null || v.dispatched === undefined ? null : pair(v.dispatched), hit:h ? {tag:typeof h.tag === 'string' && tags.has(h.tag) ? h.tag : 'other', role:typeof h.role === 'string' && roles.has(h.role) ? h.role : 'other', ...(typeof h.ownerRole === 'string' ? {ownerRole:roles.has(h.ownerRole) ? h.ownerRole : 'other'} : {})} : null, ...(typeof v.clickObserved === 'boolean' ? {clickObserved:v.clickObserved} : {})};
}
