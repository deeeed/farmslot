export interface ProviderRootRequest {
  /** The pool variable that names the root. */
  env: string;
  /**
   * The root as the pool names it; a leading `~/` is the node user's home. Absent when the pool
   * does not set the variable: the node then reads it from its own environment.
   */
  root?: string;
  /** The provider module, e.g. `<package>/provider`. */
  module: string;
  /** The declared package, then its aliases. */
  packages: string[];
  /** The provider's binary, when the pool names one beside the root. */
  bin?: string;
}

export interface ProviderRootFact {
  /** The root in effect on the node; empty when nothing names one. */
  root: string;
  /**
   * The package that owns the resolved module, or the root's own package when the module does not
   * resolve; null when there is none.
   */
  name: string | null;
  version: string | null;
  /** That package is not an installed one (it is outside every node_modules directory). */
  sourceCheckout: boolean;
  /** The file the module resolves to from the root, or null when it does not resolve. */
  resolved: string | null;
  /**
   * The named binary: `missing`, or the other package it belongs to (another copy of the provider,
   * or any other installed package). Null when it is the resolved copy's, or an operator's wrapper.
   */
  binMismatch: string | null;
}

/** One fact per requested provider, in order. */
export function main(request: {
  providers: ProviderRootRequest[];
}): Promise<{ facts: ProviderRootFact[] }>;
