import { describe, it, expect } from 'vitest';
import { isPickerHidden, isPickerLocked, keepDraft, modelLabel, optionLabels, parseModelResult, pickerValue, wireModel, type ModelView } from '../chat-model';

const BASE = {
  available: true, sessionKey: 'main', selectionId: 'sel-1', sessionId: 's1', canChange: true, forced: null,
  options: [{ id: 'anthropic/sonnet', available: true }, { id: 'openai/gpt-5', available: false }],
  selection: { source: 'auto' },
};

function view(over: Record<string, unknown> = {}): ModelView {
  return parseModelResult({ ...BASE, ...over })!;
}

describe('parseModelResult', () => {
  it('is null for a view the picker does not apply to', () => {
    expect(parseModelResult({ available: false, sessionKey: 'main' })).toBeNull();
  });

  it('reads the chat\'s choice', () => {
    expect(view({ selection: { source: 'session', model: 'anthropic/sonnet' } })).toMatchObject({ source: 'session', model: 'anthropic/sonnet' });
  });

  it('treats an unknown source as Auto', () => {
    expect(view({ selection: { source: 'weird' } }).source).toBe('auto');
  });

  it('keeps only well-formed options', () => {
    expect(view({ options: [{ id: 'a/b', available: true }, { nope: 1 }] }).options).toEqual([{ id: 'a/b', available: true }]);
  });
});

describe('pickerValue', () => {
  it('shows the forced model', () => {
    expect(pickerValue(view({ forced: 'openai/gpt-5', selection: { source: 'forced', model: 'openai/gpt-5' } }), null)).toBe('openai/gpt-5');
  });

  it('shows the chat\'s choice over a leftover draft', () => {
    expect(pickerValue(view({ selection: { source: 'session', model: 'anthropic/sonnet' } }), 'openai/gpt-5')).toBe('anthropic/sonnet');
  });

  it('shows a new chat\'s draft', () => {
    expect(pickerValue(view({ sessionId: null }), 'anthropic/sonnet')).toBe('anthropic/sonnet');
  });

  it('shows Auto for a started chat with no choice, whatever the draft', () => {
    expect(pickerValue(view(), 'anthropic/sonnet')).toBe('auto');
  });
});

describe('isPickerLocked', () => {
  it('locks for a forced model', () => {
    expect(isPickerLocked(view({ forced: 'a/b', selection: { source: 'forced', model: 'a/b' } }))).toBe(true);
  });

  it('locks when this account may not change it', () => {
    expect(isPickerLocked(view({ canChange: false }))).toBe(true);
  });

  it('is open otherwise', () => {
    expect(isPickerLocked(view())).toBe(false);
  });
});

describe('isPickerHidden', () => {
  it('hides the picker when the setting does not let this account choose', () => {
    expect(isPickerHidden(view({ managed: true, canChange: false, options: [] }))).toBe(true);
  });

  it('hides the picker when the administrator fixed the model', () => {
    expect(isPickerHidden(view({ forced: 'a/b', selection: { source: 'forced', model: 'a/b' } }))).toBe(true);
  });

  it('shows the picker to an account that may choose', () => {
    expect(isPickerHidden(view())).toBe(false);
  });

  it('treats a reply without the field (an older server) as not managed', () => {
    expect(view().managed).toBe(false);
  });
});

describe('a managed view', () => {
  it('drops a draft made before the setting tightened', () => {
    expect(keepDraft(view({ sessionId: null, managed: true, canChange: false, options: [] }), 'anthropic/sonnet')).toBeNull();
  });

  it('sends Auto as the message\'s model check', () => {
    expect(wireModel(view({ managed: true, canChange: false, options: [] }), null).model).toBe('auto');
  });
});

describe('keepDraft', () => {
  it('drops the draft once the chat has started', () => {
    expect(keepDraft(view(), 'anthropic/sonnet')).toBeNull();
  });

  it('keeps an available draft for a new chat', () => {
    expect(keepDraft(view({ sessionId: null }), 'anthropic/sonnet')).toBe('anthropic/sonnet');
  });

  it('drops a draft whose model became unavailable', () => {
    expect(keepDraft(view({ sessionId: null }), 'openai/gpt-5')).toBeNull();
  });
});

describe('modelLabel', () => {
  it('drops the provider prefix', () => {
    expect(modelLabel('anthropic/claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
  });

  it('keeps a bare id', () => {
    expect(modelLabel('gpt-5')).toBe('gpt-5');
  });
});

describe('optionLabels', () => {
  it('shows the provider only where two serve the same model name', () => {
    const labels = optionLabels(['openai/gpt-5', 'nvidia/gpt-5', 'anthropic/sonnet']);

    expect([...labels.values()]).toEqual(['openai/gpt-5', 'nvidia/gpt-5', 'sonnet']);
  });
});

describe('parseModelResult binding', () => {
  it('keeps the selection the state was read for', () => {
    expect(view().selectionId).toBe('sel-1');
  });
});

describe('wireModel', () => {
  it('sends a new chat\'s explicit pick with no session', () => {
    expect(wireModel(view({ sessionId: null }), 'anthropic/sonnet')).toEqual({ model: 'anthropic/sonnet', sessionId: null });
  });

  it('sends the chat\'s choice with its session', () => {
    expect(wireModel(view({ selection: { source: 'session', model: 'anthropic/sonnet' } }), null)).toEqual({ model: 'anthropic/sonnet', sessionId: 's1' });
  });

  it('never sends an administrator\'s force model as a pick', () => {
    const forced = view({ sessionId: null, forced: 'openai/gpt-5', selection: { source: 'forced', model: 'openai/gpt-5' } });

    expect(wireModel(forced, null)).toEqual({ model: 'auto', sessionId: null });
  });
});
