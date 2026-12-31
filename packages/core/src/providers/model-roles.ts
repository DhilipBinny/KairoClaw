/**
 * Which configured model roles depend on a provider, so a provider is never
 * removed while the default, fallback or another role still uses it.
 */
import type { GatewayConfig } from '@agw/types';

const MODEL_ROLE_LABELS = {
  primary: 'default', fallback: 'fallback', image: 'image', routing: 'routing', extraction: 'memory extraction',
} as const;

/** Model roles whose model ref points at this provider (removing it would break them). */
export function modelRolesUsing(providerId: string, config: GatewayConfig): string[] {
  const model = config.model ?? {};
  const routing = config.agent?.routing;
  // A bare provider name (no `/model`) means that provider's default model.
  const uses = (ref: string | undefined) => !!ref && (ref === providerId || ref.startsWith(`${providerId}/`));
  const roles: string[] = [];
  if (uses(model.primary)) roles.push(MODEL_ROLE_LABELS.primary);
  if (uses(model.fallback) || (model.fallbackChain ?? []).some(uses)) roles.push(MODEL_ROLE_LABELS.fallback);
  if (uses(model.image)) roles.push(MODEL_ROLE_LABELS.image);
  if (routing && [routing.forceModel, routing.fastModel, routing.powerfulModel].some(uses)) roles.push(MODEL_ROLE_LABELS.routing);
  if (uses(config.agent?.sessionMemory?.extractionModel)) roles.push(MODEL_ROLE_LABELS.extraction);
  return roles;
}
