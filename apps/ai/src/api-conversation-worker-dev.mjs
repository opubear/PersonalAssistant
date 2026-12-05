// Source launches resolve TypeScript imports. The desktop build bundles this entry.
import { tsImport } from 'tsx/esm/api';

await tsImport('./api-conversation-worker.ts', import.meta.url);
