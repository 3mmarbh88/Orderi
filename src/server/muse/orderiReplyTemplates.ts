import type { OrderFilter } from '../../types';

export type OrderiReplyKind = 'accept' | 'completion';

export interface OrderiReplyContext {
  area?: string;
  from?: string;
  to?: string;
  quote?: string;
}

export interface RenderedOrderiReply {
  kind: OrderiReplyKind;
  text: string;
  templateSource: 'customResponseTemplate' | 'broadcastReplayTemplate';
}

/**
 * Render only the captain's saved Orderi filter template.
 * This module deliberately contains no AI-generated fallback or default message.
 */
export function renderOrderiReplyTemplate(
  kind: OrderiReplyKind,
  filter: Pick<OrderFilter,
    'customResponseTemplate' |
    'broadcastReplayTemplate' |
    'broadcastDefaultDoneText' |
    'broadcastIncludeQuote'
  >,
  context: OrderiReplyContext
): RenderedOrderiReply {
  const template = kind === 'accept'
    ? String(filter.customResponseTemplate || '')
    : String(filter.broadcastReplayTemplate || '');

  if (!template.trim()) {
    throw new Error(kind === 'accept'
      ? 'ORDERI_ACCEPT_TEMPLATE_MISSING'
      : 'ORDERI_COMPLETION_TEMPLATE_MISSING');
  }

  const values: Record<string, string> = kind === 'accept'
    ? { area: context.area || '' }
    : {
        doneText: filter.broadcastDefaultDoneText || '(تم) ✅',
        quote: filter.broadcastIncludeQuote === false ? '' : (context.quote || ''),
        from: context.from || '',
        to: context.to || '',
      };

  const allowed = new Set(Object.keys(values));
  const rendered = template.replace(/\{([^{}]+)\}/g, (_match, rawKey: string) => {
    const key = rawKey.trim();
    if (!allowed.has(key)) throw new Error('ORDERI_TEMPLATE_PLACEHOLDER_UNSUPPORTED');
    const value = values[key];
    if (key !== 'quote' && !value.trim()) {
      throw new Error('ORDERI_TEMPLATE_CONTEXT_MISSING:' + key);
    }
    return value;
  });

  if (!rendered.trim()) throw new Error('ORDERI_RENDERED_REPLY_EMPTY');
  return {
    kind,
    text: rendered,
    templateSource: kind === 'accept' ? 'customResponseTemplate' : 'broadcastReplayTemplate',
  };
}
