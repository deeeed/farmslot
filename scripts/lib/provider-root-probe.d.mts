export interface ProviderRootRequest {
  /** The pool variable that names the root. */
  env: string;
  /** The root as the pool names it; a leading `~/` is the node user's home. */
  root: string;
  /** The provider module, e.g. `<package>/provider`. */
  module: string;
  /** The declared package, then its aliases. */
  packages: string[];
}

export interface ProviderRootFact {
  root: string;
  /** From the root's package.json; null when it has none or the root is missing. */
  name: string | null;
  version: string | null;
  /** The root is not an installed package (it is outside every node_modules directory). */
  sourceCheckout: boolean;
  /** The file the module resolves to from the root, or null when it does not resolve. */
  resolved: string | null;
}

/** Facts for each provider, keyed by its pool variable. */
export function main(request: {
  providers: ProviderRootRequest[];
}): Promise<Record<string, ProviderRootFact>>;
