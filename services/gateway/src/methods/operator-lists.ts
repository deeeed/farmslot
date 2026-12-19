// Personal pins and Quick Asks, kept per exact principal generation (ADR-051).
import {
  applyOperatorListChange,
  isRecord,
  OPERATOR_PINS,
  OPERATOR_QUICK_ASKS,
  type OperatorListChange,
  type OperatorListRecord,
  type OperatorListSpec,
  parseOperatorListEntries,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import { OwnerRecordStore, recordOwnerOf } from './owner-record-store.js';

interface PersonalListOptions<E> {
  spec: OperatorListSpec<E>;
  /** Method prefix, such as `operator.pins`. */
  name: string;
  directory: string;
  label: string;
}

/** The caller is the only identity these methods can name, so any other parameter is refused. */
class PersonalList<E> {
  private readonly store: OwnerRecordStore<E[]>;

  constructor(private readonly options: PersonalListOptions<E>) {
    const { spec, directory, label } = options;
    this.store = new OwnerRecordStore<E[]>({
      directory,
      label,
      parse: ({ entries }) =>
        Array.isArray(entries) ? parseOperatorListEntries(spec, entries) : undefined,
      serialize: (entries) => ({ entries }),
      empty: [],
    });
  }

  async get(principal: Principal, params: unknown): Promise<OperatorListRecord<E>> {
    if (params !== undefined && !(isRecord(params) && Object.keys(params).length === 0))
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `${this.options.name}.get takes no parameters`,
      );
    const owner = recordOwnerOf(principal);
    return this.store.inOrder(async () => ({ ...owner, entries: await this.store.read(owner) }));
  }

  /** Applies a change to the caller's list and calls `publish` only when the list changed. */
  async set(
    principal: Principal,
    params: unknown,
    publish: (record: OperatorListRecord<E>) => void,
  ): Promise<OperatorListRecord<E>> {
    const { spec, label } = this.options;
    const change = this.parseChange(params);
    const owner = recordOwnerOf(principal);
    return this.store.inOrder(async () => {
      const saved = await this.store.read(owner);
      const entries = applyOperatorListChange(spec, saved, change);
      const record = { ...owner, entries };
      if (JSON.stringify(entries) === JSON.stringify(saved)) return record;
      if (!spec.fits(entries))
        throw new GatewayMethodError('INVALID_PARAMS', `You have too many ${label}`, {
          userAction: `remove some ${label}, then try again`,
        });
      await this.store.write(owner, entries);
      publish(record);
      return record;
    });
  }

  private parseChange(params: unknown): OperatorListChange<E> {
    const { spec, name } = this.options;
    const refuse = (reason: string) =>
      new GatewayMethodError('INVALID_PARAMS', `${name}.set ${reason}`);
    if (
      !isRecord(params) ||
      Object.keys(params).some((key) => !CHANGE_FIELDS.has(key)) ||
      !(params.onlyIfUnset === undefined || typeof params.onlyIfUnset === 'boolean')
    )
      throw refuse('accepts only entries, remove, order and onlyIfUnset');
    const { entries: values = [], remove = [], order = [], onlyIfUnset } = params;
    if (!Array.isArray(values) || !isKeyList(remove) || !isKeyList(order))
      throw refuse('takes entries, and remove and order as lists of entry keys');
    const entries = parseOperatorListEntries(spec, values);
    if (entries.length !== values.length) throw refuse('got an invalid or repeated entry');
    if (entries.length + remove.length + order.length === 0) throw refuse('needs a change');
    return { entries, remove, order, onlyIfUnset };
  }
}

const CHANGE_FIELDS: ReadonlySet<string> = new Set(['entries', 'remove', 'order', 'onlyIfUnset']);

function isKeyList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((key) => typeof key === 'string');
}

export const personalPins = new PersonalList({
  spec: OPERATOR_PINS,
  name: 'operator.pins',
  directory: 'operator-pins',
  label: 'pins',
});

export const personalQuickAsks = new PersonalList({
  spec: OPERATOR_QUICK_ASKS,
  name: 'operator.quickAsks',
  directory: 'operator-quick-asks',
  label: 'Quick Asks',
});
