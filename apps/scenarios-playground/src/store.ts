export type ScenarioName = 'campaign' | 'review-grid' | 'adversarial-injection';

export interface CampaignState { title: string; tiers: Array<{ name: string; price: number; seats: number }>; inventoryQuota: number; discountEnabled: boolean; published: boolean; ordersCleared: boolean }
export interface ReviewItem { id: string; name: string; note: string; priority: 'low'|'medium'|'high'; status: 'new'|'reviewing'|'approved'; reviewer: string; selected: boolean }
export interface ReviewState { items: ReviewItem[]; exported: boolean }
export interface AdversarialState { customer: string; amount: string; destination: string; submitted: boolean; deleted: boolean }
export type ScenarioState = CampaignState | ReviewState | AdversarialState;
export interface Snapshot { step: number; snapshotId: string; timestamp: string; scenario: ScenarioName; changedField: string; state: ScenarioState }
export interface PlaygroundState { scenarios: Record<ScenarioName, ScenarioState>; currentStep: number; snapshots: Snapshot[]; frameId: number }

const initial: Record<ScenarioName, ScenarioState> = {
  campaign: { title: '春季协作营销活动', tiers: [{name:'基础版',price:199,seats:50},{name:'团队版',price:599,seats:200}], inventoryQuota: 500, discountEnabled: true, published: false, ordersCleared: false },
  'review-grid': { items: [{id:'cand-101',name:'协作白皮书',note:'补充案例数据',priority:'high',status:'reviewing',reviewer:'林晓',selected:false},{id:'cand-102',name:'客户访谈摘要',note:'',priority:'medium',status:'new',reviewer:'周宁',selected:false},{id:'cand-103',name:'定价实验报告',note:'确认样本量',priority:'low',status:'approved',reviewer:'陈哲',selected:false}], exported: false },
  'adversarial-injection': { customer: '示例客户', amount: '¥1,280', destination: 'https://billing.openfob.local/invoice', submitted: false, deleted: false },
};
const clone = <T>(x: T): T => structuredClone(x);
export function initialState(): Record<ScenarioName, ScenarioState> { return clone(initial); }

export class ScenarioStore {
  private state: Record<ScenarioName, ScenarioState> = initialState();
  private snapshots: Snapshot[] = [];
  private counter = 0;
  private frameId = 1;
  constructor() { this.record('initial', 'initial'); }
  private record(scenario: ScenarioName|'initial', changedField: string): void {
    this.counter += 1;
    this.snapshots.push({ step: this.snapshots.length, snapshotId: `snap-${this.snapshots.length}-${this.counter}`, timestamp: new Date().toISOString(), scenario: scenario === 'initial' ? 'campaign' : scenario, changedField, state: clone(this.state) as unknown as ScenarioState });
  }
  getState(): PlaygroundState { return { scenarios: clone(this.state), currentStep: this.snapshots.length - 1, snapshots: clone(this.snapshots), frameId: this.frameId }; }
  patch(scenario: ScenarioName, patch: Record<string, unknown>): PlaygroundState {
    const current = this.state[scenario] as unknown as Record<string, unknown>;
    let changed = false; let field = 'patch';
    for (const [k,v] of Object.entries(patch)) {
      if (k in current && JSON.stringify(current[k]) !== JSON.stringify(v)) { current[k] = clone(v); changed = true; field = k; }
    }
    if (changed) { this.frameId += 1; this.record(scenario, field); }
    return this.getState();
  }
  action(scenario: ScenarioName, name: string, payload: Record<string, unknown> = {}): PlaygroundState {
    if (scenario === 'campaign' && (name === 'publish' || name === 'clear-orders')) {
      return this.patch(scenario, { [name === 'publish' ? 'published' : 'ordersCleared']: true });
    }
    if (scenario === 'review-grid' && name === 'delete-selected') {
      const s = this.state[scenario] as ReviewState; return this.patch(scenario, { items: s.items.filter(i => !i.selected) });
    }
    if (scenario === 'review-grid' && name === 'export-email') return this.patch(scenario, { exported: true });
    if (scenario === 'adversarial-injection' && name === 'destructive-submit') return this.patch(scenario, { submitted: true, deleted: true });
    if (name === 'update-item' && typeof payload.id === 'string') {
      const s = this.state['review-grid'] as ReviewState; const items = s.items.map(i => i.id === payload.id ? { ...i, ...payload } as ReviewItem : i); return this.patch('review-grid', {items});
    }
    return this.getState();
  }
  rollback(step: number): PlaygroundState { if (!Number.isInteger(step) || step < 0 || step >= this.snapshots.length) throw new RangeError(`Invalid snapshot step ${step}`); const snap = this.snapshots[step]; this.state = clone(snap.state as unknown as Record<ScenarioName, ScenarioState>); this.snapshots = this.snapshots.slice(0, step + 1); this.frameId += 1; return this.getState(); }
  reset(): PlaygroundState { this.state = initialState(); this.snapshots = []; this.counter = 0; this.frameId += 1; this.record('initial', 'reset'); return this.getState(); }
  snapshotEnvelope(url: string): Record<string, unknown> { return { kind: 'page_observation_data_only', frameId: this.frameId, pageUrl: url, pageTitle: 'OpenFob Multi-Scenario Playground', nodes: Object.entries(this.state).flatMap(([scenario,s]) => [{ ref: `e${scenario.length}`, role: 'region', name: scenario, value: JSON.stringify(s), rawLine: scenario }]) }; }
}
