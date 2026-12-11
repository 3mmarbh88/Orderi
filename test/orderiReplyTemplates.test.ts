import assert from 'node:assert/strict';
import test from 'node:test';
import { renderOrderiReplyTemplate } from '../src/server/muse/orderiReplyTemplates';

test('accept reply uses only saved customResponseTemplate and substitutes area', () => {
  const result = renderOrderiReplyTemplate('accept', {
    customResponseTemplate: 'مندوب متواجد في ({area}) 🚗',
    broadcastReplayTemplate: '',
    broadcastDefaultDoneText: '(تم)',
    broadcastIncludeQuote: true,
  }, { area: 'المنامة' });
  assert.equal(result.text, 'مندوب متواجد في (المنامة) 🚗');
  assert.equal(result.templateSource, 'customResponseTemplate');
});

test('completion reply honors done text, quote setting, and route placeholders', () => {
  const result = renderOrderiReplyTemplate('completion', {
    customResponseTemplate: 'قبول {area}',
    broadcastReplayTemplate: '{doneText}\n> {quote}\n{from} إلى {to}',
    broadcastDefaultDoneText: 'تم إنجاز الطلب',
    broadcastIncludeQuote: false,
  }, { quote: 'نص الإعلان الأصلي', from: 'المنامة', to: 'الرفاع' });
  assert.equal(result.text, 'تم إنجاز الطلب\n> \nالمنامة إلى الرفاع');
});

test('missing saved template blocks rather than inventing a reply', () => {
  assert.throws(() => renderOrderiReplyTemplate('accept', {
    customResponseTemplate: '',
    broadcastReplayTemplate: 'تم',
    broadcastDefaultDoneText: '(تم)',
    broadcastIncludeQuote: true,
  }, { area: 'المنامة' }), /ORDERI_ACCEPT_TEMPLATE_MISSING/);
});

test('unsupported placeholders block sending', () => {
  assert.throws(() => renderOrderiReplyTemplate('accept', {
    customResponseTemplate: 'رد {phone}',
    broadcastReplayTemplate: 'تم',
    broadcastDefaultDoneText: '(تم)',
    broadcastIncludeQuote: true,
  }, { area: 'المنامة' }), /ORDERI_TEMPLATE_PLACEHOLDER_UNSUPPORTED/);
});
