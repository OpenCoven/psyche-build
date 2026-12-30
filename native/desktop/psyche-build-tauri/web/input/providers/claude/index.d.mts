export type ClaudeInputPlan =
  | { status: 'invalid'; code: 'version' | 'shape' | 'empty' | 'duplicate' | 'kind' }
  | { status: 'unsupported'; code: 'unavailable' }
  | { status: 'planned'; effect: 'reference' | 'native-image-paste'; ids: string[] };

export function planInput(request: unknown): ClaudeInputPlan;
