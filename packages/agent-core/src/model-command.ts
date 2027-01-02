/**
 * `/model`: show or change the model this conversation uses.
 *
 * Reads and writes only the session's `model_override`. `/model auto` removes
 * it. An administrator's force model blocks changes. The host decides who may
 * change a conversation's model: the workspace setting (`choiceAllowed`) and
 * ownership (`canChangeModel`). Only a caller allowed both is shown the choices.
 */

import type { GatewayConfig } from '@agw/types';
import {
  MODEL_AUTO_ARGUMENT,
  MODEL_CHANGE_FAILED_TEXT,
  MODEL_CHOICE_MANAGED_TEXT,
  MODEL_CHANGE_NOT_ALLOWED_TEXT,
} from './constants.js';
import {
  clearModelChoice,
  isProviderConfigured,
  readModelOverride,
  selectableModels,
  selectModel,
  storeModelChoice,
  type ModelSelection,
  type PinRule,
  type ProviderAvailability,
} from './model-selection.js';

/** What `/model` needs from the slash command context. */
export interface ModelCommandContext {
  config: GatewayConfig;
  sessionId: string;
  sessionMetadata: string | null | undefined;
  mutateMetadata(id: string, mutate: (meta: Record<string, unknown>) => void, opts?: { touch?: boolean }): Promise<unknown>;
  isProviderAvailable?: ProviderAvailability;
  /** The caller owns this chat (or is a linked admin in a group). */
  canChangeModel?: boolean;
  /** The model choice setting lets this caller choose. Default false. */
  choiceAllowed?: boolean;
  /** The setting still lets this chat's stored choice count. Default true. */
  pinApplies?: PinRule;
}

export interface ModelCommandResult {
  text: string;
  /** The stored choice changed, so per-conversation routing memory is stale. */
  modelChanged?: boolean;
  /** A change was asked for and not made (forced, not allowed, unknown, unavailable or not stored). */
  refused?: boolean;
}

const code = (model: string) => `\`${model}\``;

/** One line naming the model in use and why. */
export function describeSelection(selection: ModelSelection, config: GatewayConfig): string {
  switch (selection.source) {
    case 'forced':
      return `${code(selection.model)} (fixed by the administrator)`;
    case 'session':
      return `${code(selection.model)} (chosen for this chat)`;
    default: {
      const auto = config.agent?.routing?.enabled ? 'Auto (routed per message)' : `Auto (${code(config.model.primary)})`;
      if (selection.pausedOverride) return `${auto}; the saved ${code(selection.pausedOverride)} is paused by the workspace's model choice setting`;
      return selection.staleOverride
        ? `${auto}; the chosen ${code(selection.staleOverride)} is not available right now`
        : auto;
    }
  }
}

function availableList(config: GatewayConfig): string {
  return [...selectableModels(config).map(code), code(MODEL_AUTO_ARGUMENT)].join(', ');
}

function showModel(selection: ModelSelection, config: GatewayConfig, mayChoose: boolean): ModelCommandResult {
  const lines = [`Current model: ${describeSelection(selection, config)}`];
  if (selection.source !== 'forced' && mayChoose) {
    lines.push(`Available: ${availableList(config)}`, `Usage: \`/model provider/model-name\` or \`/model ${MODEL_AUTO_ARGUMENT}\``);
  }
  return { text: lines.join('\n') };
}

/** Validate a requested model; returns a refusal text, or null when it may be stored. */
function refuseChoice(model: string, context: ModelCommandContext): string | null {
  const { config } = context;
  if (!selectableModels(config).includes(model)) {
    return `Unknown model: ${code(model)}\nAvailable: ${availableList(config)}`;
  }
  if (!isProviderConfigured(model, config, context.isProviderAvailable)) {
    return `${code(model)} is not available right now: its provider has no credentials.`;
  }
  return null;
}

/** Store the change; false when the session was gone by the time its row was locked. */
async function writeChoice(context: ModelCommandContext, mutate: (meta: Record<string, unknown>) => void): Promise<boolean> {
  return (await context.mutateMetadata(context.sessionId, mutate, { touch: true })) !== false;
}

/** Run `/model` with its argument text. */
export async function runModelCommand(arg: string, context: ModelCommandContext): Promise<ModelCommandResult> {
  const { config } = context;
  const selection = selectModel(config, context.sessionMetadata, context.isProviderAvailable, context.pinApplies ?? true);
  const requested = arg.trim();
  if (!requested) return showModel(selection, config, !!context.choiceAllowed && !!context.canChangeModel);

  if (selection.source === 'forced') {
    return { text: `The administrator has fixed the model to ${code(selection.model)}; it cannot be changed per chat.`, refused: true };
  }
  if (!context.choiceAllowed) return { text: MODEL_CHOICE_MANAGED_TEXT, refused: true };
  if (!context.canChangeModel) return { text: MODEL_CHANGE_NOT_ALLOWED_TEXT, refused: true };

  if (requested.toLowerCase() === MODEL_AUTO_ARGUMENT) {
    // Anything stored, dormant included, is cleared.
    if (!readModelOverride(context.sessionMetadata)) {
      return { text: `This chat is already on ${describeSelection({ source: 'auto' }, config)}.` };
    }
    if (!(await writeChoice(context, clearModelChoice))) return { text: MODEL_CHANGE_FAILED_TEXT, refused: true };
    return { text: `Model set to ${describeSelection({ source: 'auto' }, config)} for this chat.`, modelChanged: true };
  }

  const refusal = refuseChoice(requested, context);
  if (refusal) return { text: refusal, refused: true };
  if (selection.source === 'session' && selection.model === requested) {
    return { text: `This chat already uses ${code(requested)}.` };
  }
  if (!(await writeChoice(context, (meta) => storeModelChoice(meta, requested)))) return { text: MODEL_CHANGE_FAILED_TEXT, refused: true };
  return { text: `Model switched for this chat: ${code(requested)}`, modelChanged: true };
}
