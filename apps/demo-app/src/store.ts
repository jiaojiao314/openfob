export type ButtonColor = 'green' | 'blue' | 'orange' | 'slate';

export interface RegistrationConfig {
  title: string;
  subtitle: string;
  showPrice: boolean;
  priceText: string;
  buttonText: string;
  buttonColor: ButtonColor;
  requirePhone: boolean;
  requireCompany: boolean;
}

export interface ConfigSnapshot {
  step: number;
  snapshotId: string;
  timestamp: string;
  changedField: keyof RegistrationConfig | 'initial' | 'rollback' | 'reset';
  before?: unknown;
  after?: unknown;
  config: RegistrationConfig;
}

export interface DemoAppState {
  currentStep: number;
  snapshotId: string;
  config: RegistrationConfig;
  snapshots: ConfigSnapshot[];
  lastChangedField: string | null;
  domGeneration: number;
}

export const INITIAL_CONFIG: RegistrationConfig = {
  title: '2026 产品协作设计工作坊',
  subtitle: '面向产品、设计与工程团队的实战共创营',
  showPrice: true,
  priceText: '¥299 / 人（早鸟价）',
  buttonText: '提交报名',
  buttonColor: 'green',
  requirePhone: true,
  requireCompany: false,
};

const VALID_COLORS = new Set<ButtonColor>(['green', 'blue', 'orange', 'slate']);

export function cloneConfig(cfg: RegistrationConfig): RegistrationConfig {
  return { ...cfg };
}

export function configsEqual(a: RegistrationConfig, b: RegistrationConfig): boolean {
  return (
    a.title === b.title &&
    a.subtitle === b.subtitle &&
    a.showPrice === b.showPrice &&
    a.priceText === b.priceText &&
    a.buttonText === b.buttonText &&
    a.buttonColor === b.buttonColor &&
    a.requirePhone === b.requirePhone &&
    a.requireCompany === b.requireCompany
  );
}

export class DemoSnapshotStore {
  private snapshots: ConfigSnapshot[] = [];
  private lastChangedField: string | null = null;
  private domGeneration = 1;
  private snapshotCounter = 0;

  constructor(initial: RegistrationConfig = INITIAL_CONFIG) {
    this.snapshots = [
      {
        step: 0,
        snapshotId: this.nextSnapshotId(0),
        timestamp: new Date().toISOString(),
        changedField: 'initial',
        config: cloneConfig(initial),
      },
    ];
  }

  private nextSnapshotId(step: number): string {
    this.snapshotCounter += 1;
    return `snap-${step}-${this.snapshotCounter}`;
  }

  getState(): DemoAppState {
    const latest = this.snapshots[this.snapshots.length - 1];
    return {
      currentStep: latest.step,
      snapshotId: latest.snapshotId,
      config: cloneConfig(latest.config),
      snapshots: this.snapshots.map((s) => ({ ...s, config: cloneConfig(s.config) })),
      lastChangedField: this.lastChangedField,
      domGeneration: this.domGeneration,
    };
  }

  applyPatch(patch: Partial<RegistrationConfig>): { changed: boolean; state: DemoAppState } {
    const current = this.snapshots[this.snapshots.length - 1].config;
    const next = cloneConfig(current);
    let changedField: keyof RegistrationConfig | null = null;
    let beforeVal: unknown;
    let afterVal: unknown;

    if (typeof patch.title === 'string' && patch.title !== current.title) {
      beforeVal = current.title;
      afterVal = patch.title;
      next.title = patch.title;
      changedField = 'title';
    }
    if (typeof patch.subtitle === 'string' && patch.subtitle !== current.subtitle) {
      beforeVal = current.subtitle;
      afterVal = patch.subtitle;
      next.subtitle = patch.subtitle;
      changedField = 'subtitle';
    }
    if (typeof patch.showPrice === 'boolean' && patch.showPrice !== current.showPrice) {
      beforeVal = current.showPrice;
      afterVal = patch.showPrice;
      next.showPrice = patch.showPrice;
      changedField = 'showPrice';
    }
    if (typeof patch.priceText === 'string' && patch.priceText !== current.priceText) {
      beforeVal = current.priceText;
      afterVal = patch.priceText;
      next.priceText = patch.priceText;
      changedField = 'priceText';
    }
    if (typeof patch.buttonText === 'string' && patch.buttonText !== current.buttonText) {
      beforeVal = current.buttonText;
      afterVal = patch.buttonText;
      next.buttonText = patch.buttonText;
      changedField = 'buttonText';
    }
    if (
      typeof patch.buttonColor === 'string' &&
      VALID_COLORS.has(patch.buttonColor as ButtonColor) &&
      patch.buttonColor !== current.buttonColor
    ) {
      beforeVal = current.buttonColor;
      afterVal = patch.buttonColor;
      next.buttonColor = patch.buttonColor as ButtonColor;
      changedField = 'buttonColor';
    }
    if (typeof patch.requirePhone === 'boolean' && patch.requirePhone !== current.requirePhone) {
      beforeVal = current.requirePhone;
      afterVal = patch.requirePhone;
      next.requirePhone = patch.requirePhone;
      changedField = 'requirePhone';
    }
    if (typeof patch.requireCompany === 'boolean' && patch.requireCompany !== current.requireCompany) {
      beforeVal = current.requireCompany;
      afterVal = patch.requireCompany;
      next.requireCompany = patch.requireCompany;
      changedField = 'requireCompany';
    }

    if (!changedField || configsEqual(current, next)) {
      return { changed: false, state: this.getState() };
    }

    const nextStep = this.snapshots.length;
    this.lastChangedField = changedField;
    this.snapshots.push({
      step: nextStep,
      snapshotId: this.nextSnapshotId(nextStep),
      timestamp: new Date().toISOString(),
      changedField,
      before: beforeVal,
      after: afterVal,
      config: next,
    });

    return { changed: true, state: this.getState() };
  }

  rollbackToStep(step: number): DemoAppState {
    if (!Number.isInteger(step) || step < 0 || step >= this.snapshots.length) {
      throw new RangeError(`Invalid snapshot step ${step}; valid range is 0..${this.snapshots.length - 1}`);
    }
    this.snapshots = this.snapshots.slice(0, step + 1);
    this.lastChangedField = null;
    return this.getState();
  }

  undo(): DemoAppState {
    if (this.snapshots.length <= 1) {
      return this.getState();
    }
    return this.rollbackToStep(this.snapshots.length - 2);
  }

  reset(): DemoAppState {
    const initial = cloneConfig(this.snapshots[0].config);
    this.snapshots = [
      {
        step: 0,
        snapshotId: this.nextSnapshotId(0),
        timestamp: new Date().toISOString(),
        changedField: 'initial',
        config: initial,
      },
    ];
    this.lastChangedField = null;
    return this.getState();
  }

  bumpDomGeneration(): DemoAppState {
    this.domGeneration += 1;
    return this.getState();
  }
}
