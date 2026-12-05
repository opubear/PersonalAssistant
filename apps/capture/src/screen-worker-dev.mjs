// The source invocation resolves TypeScript modules; production bundles the worker.
import { tsImport } from 'tsx/esm/api';

await tsImport('./screen-worker.ts', import.meta.url);
