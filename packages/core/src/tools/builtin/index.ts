// Generic tools — re-exported from @agw/tools-common
import { commonTools } from '@agw/tools-common';

// Product-specific tools — stay in core
import { messagingTools } from './messaging.js';
import { pluginTools } from './plugins.js';
import { subagentTools } from './subagent.js';
import { browseTools } from './browse.js';
import { desktopTools } from './desktop.js';
import { imageGenerateTools } from './image-generate.js';
import type { ToolRegistration } from '@agw/tool-platform';

export const builtinTools: ToolRegistration[] = [
  ...commonTools,
  ...messagingTools,
  ...pluginTools,
  ...subagentTools,
  ...browseTools,
  ...desktopTools,
  ...imageGenerateTools,
];

// Re-exports for backward compatibility
export {
  fileTools,
  execTools,
  webTools,
  memoryTools,
  memoryWriteTools,
  emailTools,
  pdfTools,
  toolSearchTools,
  grepTools,
  globTools,
  todoTools,
  sleepTools,
  applyPatchTools,
  planModeTools,
} from '@agw/tools-common';
export { setMemorySystem } from '@agw/tools-common';
export { safePath } from '@agw/tools-common';
export { messagingTools } from './messaging.js';
export { pluginTools } from './plugins.js';
export { subagentTools } from './subagent.js';
export { browseTools } from './browse.js';
export { desktopTools, setDesktopManager } from './desktop.js';
export { imageGenerateTools } from './image-generate.js';
