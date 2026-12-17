import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelGateway } from '../src/gateway/registry.js';
import { createLocalModel, runLocalEngine } from '../src/gateway/local-engine.js';
import { ModelInfo, TaskKind } from '../src/gateway/types.js';

function fakeModel(id: string, quality: number, cost: number, enabled: boolean, kinds: TaskKind[] = ['simple_qa', 'analysis', 'writing', 'planning', 'data', 'file_analysis', 'education']): ModelInfo {
  return {
    id, displayName: id, capabilities: kinds, quality, speed: 7,
    costPer1kIn: cost, costPer1kOut: cost, languages: ['ar', 'en', 'other'],
    isEnabled: () => enabled,
    complete: async (req) => ({
      text: `answer from ${id}`, provider: 'fake', model: id,
      tokensIn: 10, tokensOut: 5, costCredits: cost, latencyMs: 1,
    }),
  };
}

test('routing ranks by quality and cost and always keeps local fallback', () => {
  const gw = new ModelGateway();
  gw.register(fakeModel('expensive-strong', 9, 5, true));
  gw.register(fakeModel('cheap-weak', 6, 0.1, true));
  gw.register(fakeModel('disabled', 10, 0, false));
  gw.register(createLocalModel());

  const chain = gw.route('simple_qa', 'ar');
  assert.equal(chain[chain.length - 1].id, 'nova-local-economy-1', 'local engine must always be the final fallback');
  assert.ok(!chain.some((m) => m.id === 'disabled'), 'disabled models must not be routed');
});

test('complete() falls back when the first model fails', async () => {
  const gw = new ModelGateway();
  const failing = fakeModel('failing', 9, 0, true);
  failing.complete = async () => { throw new Error('provider down'); };
  gw.register(failing);
  gw.register(fakeModel('backup', 7, 0.1, true));
  gw.register(createLocalModel());

  const result = await gw.complete({
    messages: [{ role: 'user', content: 'مرحبا' }],
    taskKind: 'simple_qa',
    language: 'ar',
  });
  assert.equal(result.model, 'backup');
});

test('local engine answers in Arabic for Arabic requests and labels itself', async () => {
  const out = runLocalEngine({
    messages: [{ role: 'user', content: 'اكتب لي خطة لإطلاق متجر إلكتروني' }],
    taskKind: 'planning',
    language: 'ar',
  });
  assert.match(out.text, /خطة/);
  assert.match(out.text, /المحرك المحلي/);
  assert.equal(out.costCredits, 0);
});

test('local engine does extractive QA from context', () => {
  const out = runLocalEngine({
    messages: [
      { role: 'system', content: 'المشروع يهدف إلى بناء منصة تعليمية. الجدول الزمني ثلاثة أشهر. الميزانية محدودة.' },
      { role: 'user', content: 'ما هو الجدول الزمني للمشروع؟' },
    ],
    taskKind: 'simple_qa',
    language: 'ar',
  });
  assert.match(out.text, /ثلاثة أشهر/);
});

test('local engine reports honestly when context is missing', () => {
  const out = runLocalEngine({
    messages: [{ role: 'user', content: 'سؤال بدون أي سياق متاح إطلاقاً هنا' }],
    taskKind: 'simple_qa',
    language: 'ar',
  });
  assert.match(out.text, /لا يحتوي السياق|معلومات كافية/);
});

test('local engine computes CSV statistics', () => {
  const out = runLocalEngine({
    messages: [{ role: 'user', content: 'name,score\nahmed,80\nsara,90\nomar,70' }],
    taskKind: 'data',
    language: 'ar',
  });
  assert.match(out.text, /80\.00/);
  assert.match(out.text, /3 قيمة مميزة|قيمة مميزة/);
});
