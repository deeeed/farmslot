declare module 'monaco-editor/esm/vs/language/typescript/monaco.contribution' {
  export const typescriptDefaults: {
    setDiagnosticsOptions(options: {
      noSemanticValidation?: boolean;
      noSyntaxValidation?: boolean;
      noSuggestionDiagnostics?: boolean;
    }): void;
  };
  export const javascriptDefaults: typeof typescriptDefaults;
}

/** Vite builds `?worker&url` imports as their own bundle and gives back its URL (mermaid frame). */
declare module '*?worker&url' {
  const url: string;
  export default url;
}
