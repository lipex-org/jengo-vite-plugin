
import { Plugin, UserConfig, ConfigEnv } from 'vite';
import { execSync } from 'child_process';
import { existsSync } from 'fs';
import { extname, resolve } from 'path';

export interface JengoPluginOptions {
  /**
   * Path to the SSR entrypoint relative to project root (with or without extension).
   * Overrides both Spark config and the default `resources/js/inertia/ssr.{tsx,ts,jsx,js,mts,mjs}`.
   * Pass `false` to disable Jengo's SSR build handling.
   */
  ssr?: string | false;
  /**
   * Set to `false` to disable automatic FormHandler TypeScript generation (`.jengo/generated/forms.d.ts`).
   */
  types?: boolean;
}

interface JengoConfig {
  entrypoints: string[];
  ssr?: string;
}

const DEFAULT_SSR_BASE = 'resources/js/inertia/ssr';
const SSR_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mts', '.mjs'];

const CLIENT_OUT_DIR = 'public/dist';
const SSR_OUT_DIR = 'writable/ssr';

function resolveScriptPath(root: string, target: string): string | null {
  const fullPath = resolve(root, target);

  // If an explicit extension was provided (e.g. ssr.ts, ssr.jsx, ssr.js), check it directly
  if (extname(fullPath)) {
    return existsSync(fullPath) ? fullPath : null;
  }

  // Otherwise probe supported JS/TS/JSX/TSX extensions for Vue, React, and Svelte
  for (const ext of SSR_EXTENSIONS) {
    const candidate = `${fullPath}${ext}`;
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

export default function jengo(options: JengoPluginOptions = {}): Plugin[] {
  let cachedSparkConfig: JengoConfig | null = null;

  function loadSparkConfig(): JengoConfig | null {
    if (cachedSparkConfig) return cachedSparkConfig;

    try {
      const output = execSync('php spark jengo:vite config', { encoding: 'utf-8' });
      const jsonStart = output.indexOf('{');
      const jsonEnd = output.lastIndexOf('}');

      if (jsonStart === -1 || jsonEnd === -1) {
        console.warn('[Jengo] Could not find JSON configuration in Spark output.');
        return null;
      }

      const parsed: JengoConfig = JSON.parse(output.substring(jsonStart, jsonEnd + 1));

      if (!parsed || !Array.isArray(parsed.entrypoints)) {
        console.warn('[Jengo] Invalid configuration format from Spark.');
        return null;
      }

      cachedSparkConfig = parsed;
      return parsed;
    } catch (error) {
      console.error('[Jengo] Failed to load configuration:', error);
      return null;
    }
  }

  function resolveSsrEntry(root: string, sparkConfig: JengoConfig | null): string | null {
    if (options.ssr === false) return null;

    // 1. Explicit user override in vite.config.ts
    if (typeof options.ssr === 'string') {
      return resolveScriptPath(root, options.ssr);
    }

    // 2. Spark config value if provided
    if (sparkConfig?.ssr) {
      return resolveScriptPath(root, sparkConfig.ssr);
    }

    // 3. Default path across React/Vue/Svelte extensions
    return resolveScriptPath(root, DEFAULT_SSR_BASE);
  }

  function generateFormTypes(): void {
    if (options.types === false) return;

    try {
      execSync('php spark jengo:types', { stdio: 'ignore' });
    } catch {
      // Non-fatal: Spark may not be available in isolated frontend-only environments
    }
  }

  const corePlugin: Plugin = {
    name: 'jengo-vite-plugin',
    buildStart() {
      generateFormTypes();
    },
    configureServer(server) {
      if (options.types === false) return;

      server.watcher.on('change', (file) => {
        if (file.endsWith('.php') && (file.includes('/app/') || file.includes('/modules/'))) {
          generateFormTypes();
        }
      });
    },
    config(config: UserConfig, { command, isSsrBuild }: ConfigEnv): UserConfig {
      if (command !== 'build' && command !== 'serve') {
        return {};
      }

      const root = config.root || process.cwd();
      const isSsr = isSsrBuild === true;

      if (isSsr) {
        if (options.ssr === false) {
          return {};
        }

        const sparkConfig = typeof options.ssr === 'string' ? null : loadSparkConfig();
        const ssrEntry = resolveSsrEntry(root, sparkConfig);

        if (!ssrEntry) {
          const exts = SSR_EXTENSIONS.map((e) => e.slice(1)).join(',');
          console.warn(
            `[Jengo] SSR build triggered, but no SSR entrypoint was found at "${DEFAULT_SSR_BASE}.{${exts}}".`
          );
          return {};
        }

        return {
          publicDir: false,
          build: {
            ssr: ssrEntry,
            outDir: SSR_OUT_DIR,
            manifest: false,
            emptyOutDir: true,
            rollupOptions: {
              input: ssrEntry,
            },
          },
        };
      }

      const sparkConfig = loadSparkConfig();

      const inputs: Record<string, string> = {};
      const ssrEntry = resolveSsrEntry(root, sparkConfig);

      if (sparkConfig) {
        sparkConfig.entrypoints.forEach((entry: string) => {
          const cleanEntry = entry.startsWith('/') ? entry.substring(1) : entry;
          const resolvedEntry = resolve(root, cleanEntry);

          if (ssrEntry && resolvedEntry === ssrEntry) {
            return;
          }

          const name = cleanEntry.replace(/\//g, '_').replace(/\./g, '_');
          inputs[name] = resolvedEntry;
        });
      }

      return {
        build: {
          manifest: true,
          outDir: CLIENT_OUT_DIR,
          emptyOutDir: true,
          rollupOptions: {
            input: inputs,
          },
        },
        publicDir: 'resources/static',
        server: {
          watch: {
            ignored: ['**/.jengo/**', '**/writable/**', '**/vendor/**'],
          },
        },
      };
    },
  };

  // Post-enforcement guard: prevents @inertiajs/vite from overriding
  // Jengo's outDir, manifest, or rollupOptions.input during client/SSR builds.
  const buildGuardPlugin: Plugin = {
    name: 'jengo-vite-build-guard',
    enforce: 'post',
    config(config: UserConfig, { command, isSsrBuild }: ConfigEnv): UserConfig | void {
      if (command !== 'build') return;

      const root = config.root || process.cwd();
      const sparkConfig = loadSparkConfig();
      const isSsr = isSsrBuild === true;

      if (isSsr) {
        const ssrEntry = resolveSsrEntry(root, sparkConfig);
        if (!ssrEntry) return;

        return {
          build: {
            outDir: SSR_OUT_DIR,
            manifest: false,
            emptyOutDir: true,
            rollupOptions: {
              input: ssrEntry,
            },
          },
        };
      }

      const existingInput = config.build?.rollupOptions?.input;
      if (existingInput && typeof existingInput === 'object' && !Array.isArray(existingInput)) {
        return {
          build: {
            outDir: CLIENT_OUT_DIR,
            manifest: true,
            emptyOutDir: true,
            rollupOptions: {
              input: existingInput,
            },
          },
        };
      }
    },
  };

  return [corePlugin, buildGuardPlugin];
}
