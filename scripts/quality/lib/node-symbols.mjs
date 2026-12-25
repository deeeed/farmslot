import ts from 'typescript';

/**
 * Resolves the symbol a node names, following import aliases and shorthand properties.
 * The checker does not cache name resolution per node, and the offline-first guard asks
 * for the same nodes many times, so each node is resolved once.
 */
export function nodeSymbolResolver(checker) {
  const symbols = new Map();
  return (node) => {
    if (symbols.has(node)) return symbols.get(node);
    const shorthand =
      node?.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? node.parent
        : undefined;
    // A shorthand property's own symbol differs from the local value that flow facts bind.
    let result = shorthand
      ? checker.getShorthandAssignmentValueSymbol(shorthand)
      : node && checker.getSymbolAtLocation(node);
    if (result?.flags & ts.SymbolFlags.Alias) result = checker.getAliasedSymbol(result);
    symbols.set(node, result);
    return result;
  };
}
