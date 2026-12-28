// What esbuild puts in (mise.toml), and what Chromium has and TypeScript does not know here.
declare const TABERNETES_VERSION: string;

interface Navigator {
  /** Chromium only */
  readonly userAgentData?: { readonly platform: string; getHighEntropyValues(hints: string[]): Promise<{ architecture: string }> };
}
