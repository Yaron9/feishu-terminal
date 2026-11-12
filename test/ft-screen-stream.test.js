import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeScreenOutput, screenPromptCount } from '../src/screen-stream.js';

test('streamed screen output starts only after a newly echoed matching prompt',()=>{
  const before='❯ same question\n\n● PREVIOUS ANSWER\n\n❯\n';
  const count=screenPromptCount(before,'same question');assert.equal(count,1);
  assert.equal(claudeScreenOutput(before,'same question',count),null);
  const after=before+'❯ same question\n\n● New answer\n  continuing\n✻ Working\n';
  const text=claudeScreenOutput(after,'same question',count);
  assert.equal(text,'New answer\n  continuing');assert.ok(!text.includes('PREVIOUS ANSWER'));
});

test('ambiguous or missing prompts do not show old screen text',()=>{
  const screen='❯ old question\n● old answer\n❯';
  assert.equal(claudeScreenOutput(screen,'new question',0),null);
  assert.equal(claudeScreenOutput(screen,'',0),null);
  assert.equal(claudeScreenOutput(screen,'old question',1),null);
  assert.equal(claudeScreenOutput('❯ new question\nthinking...','new question',0),null);
});
