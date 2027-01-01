declare module '*.css?inline' {
  const css: string;
  export default css;
}

/** A data URL. */
declare module '*.wav?inline' {
  const url: string;
  export default url;
}
