import test from 'node:test';
import assert from 'node:assert/strict';
import { translateSentenceToVerifiedSign } from './signBridgeService';

test('translates an exact curated Hindi phrase locally without a model request', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  const fetchStub: typeof fetch = async () => {
    fetchCalled = true;
    throw new Error('Exact curated translations should not call the server.');
  };
  globalThis.fetch = fetchStub;

  try {
    const result = await translateSentenceToVerifiedSign('मुझे घर जाना है।', 'ISL');

    assert.equal(fetchCalled, false);
    assert.deepEqual(result.response.glossIds, ['I_ME', 'HOME', 'GO', 'WANT']);
    assert.equal(result.semanticSummary, 'I want to go home');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('does not replace a longer sentence with a partial curated phrase', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  const fetchStub: typeof fetch = async () => {
    fetchCalled = true;
    return new Response(JSON.stringify({ error: 'Test service unavailable.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  globalThis.fetch = fetchStub;

  try {
    await assert.rejects(
      translateSentenceToVerifiedSign('मुझे घर जाना है क्योंकि मेरी तबीयत ठीक नहीं है', 'ISL'),
      /Test service unavailable/
    );
    assert.equal(fetchCalled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
