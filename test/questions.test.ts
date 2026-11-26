import test from 'node:test';
import assert from 'node:assert/strict';
import { filterCandidates } from '../src/questions/filter.ts';
import { formatQuestionMessage } from '../src/questions/format.ts';
import { parseShorthand } from '../src/questions/parse.ts';
import { DEFAULT_PARAMS } from '../src/rules/load.ts';
import type { CandidateQuestion } from '../src/core/types.ts';

function question(overrides: Partial<CandidateQuestion> = {}): CandidateQuestion {
  return {
    text: '金额含不含税？',
    options: ['含税', '不含税'],
    recommended: '含税',
    reason: '和对账单一致',
    kind: 'requirement',
    visibleToRequester: true,
    costIfWrong: 'high',
    searched: ['src/orders/export.ts'],
    ...overrides,
  };
}

test('按 5.3 的顺序过滤', () => {
  const result = filterCandidates(
    [
      question({ text: '有出处', answerableFrom: 'src/orders/export.ts', costIfWrong: 'low' }),
      question({ text: '实现细节', kind: 'implementation' }),
      question({ text: '看不见', visibleToRequester: false }),
      question({ text: '低代价', costIfWrong: 'low' }),
      question({ text: '高代价' }),
    ],
    { round: 1, params: DEFAULT_PARAMS, usedQuestions: 0 },
  );
  assert.equal(result.send.length, 1);
  assert.equal(result.send[0]!.text, '高代价');
  assert.deepEqual(
    result.filtered.map((item) => item.reason),
    ['answerable', 'implementation', 'implementation', 'low_cost'],
  );
  assert.equal(result.assumptions.length, 1);
  assert.equal(result.answerable.length, 1);
});

test('没查过的问题退回模型，不静默发出', () => {
  assert.throws(
    () => filterCandidates([question({ searched: [] })], { round: 1, params: DEFAULT_PARAMS, usedQuestions: 0 }),
    /先查再问/,
  );
});

test('每轮上限和任务预算', () => {
  const many = Array.from({ length: 6 }, (_, index) => question({ text: `问题${index}` }));
  const perRound = filterCandidates(many, { round: 1, params: DEFAULT_PARAMS, usedQuestions: 0 });
  assert.equal(perRound.send.length, 3);
  assert.equal(perRound.filtered.filter((item) => item.reason === 'budget').length, 3);

  const budget = filterCandidates(many, { round: 1, params: DEFAULT_PARAMS, usedQuestions: 4 });
  assert.equal(budget.send.length, 1);
  assert.equal(budget.stopped.length, 5);
});

test('后续轮次只接受上一轮答复带出的新疑问', () => {
  const result = filterCandidates(
    [question({ text: '旧问题' }), question({ text: '新问题', fromLastReply: true })],
    { round: 2, params: DEFAULT_PARAMS, usedQuestions: 1 },
  );
  assert.equal(result.send.length, 1);
  assert.equal(result.send[0]!.text, '新问题');
  assert.equal(result.skippedStale.length, 1);
});

test('问题格式化', () => {
  const formatted = formatQuestionMessage({
    restatement: '订单列表加一个导出 Excel 的按钮，字段和现在的 CSV 一样',
    questions: [
      question(),
      question({ text: '导出当前筛选结果还是全部？', options: ['当前筛选', '全部'], recommended: '当前筛选', reason: '' }),
    ],
    fallbackPlan: '现在 CSV 的做法',
  });
  assert.match(formatted.text, /^我理解是：/);
  assert.match(formatted.text, /1\. 金额含不含税？ A 含税 B 不含税（建议 A，和对账单一致）/);
  assert.match(formatted.text, /2\. 导出当前筛选结果还是全部？ A 当前筛选 B 全部（建议 A）/);
  assert.match(formatted.text, /回「AA」这样就行/);
  assert.deepEqual(formatted.letters, ['A', 'A']);

  const single = formatQuestionMessage({ restatement: '导出', questions: [question()] });
  assert.doesNotMatch(single.text, /1\. /);
});

test('解析简写答案', () => {
  const two = [question(), question({ text: '范围', options: ['当前筛选', '全部'], recommended: '当前筛选' })];
  assert.deepEqual(parseShorthand('AA', two)?.letters, ['A', 'A']);
  assert.deepEqual(parseShorthand('1B 2A', two)?.letters, ['B', 'A']);
  assert.deepEqual(parseShorthand('都行', two)?.letters, ['A', 'A']);
  assert.deepEqual(parseShorthand('Ｂ，Ａ', two)?.letters, ['B', 'A']);
  assert.equal(parseShorthand('随便', two), null);
  assert.equal(parseShorthand('A', two), null);
});
