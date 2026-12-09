'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { parseJsonLoose } = require('../dist/src/llm');

test('JSON 修复保留 Windows 路径、Markdown 与非法 unicode 转义', () => {
  const cases = [
    String.raw`C:\Models\weights`,
    String.raw`Use \*bold\* and \_emphasis\_`,
    String.raw`\u`,
    String.raw`\u12`,
    String.raw`\u12xz`,
    String.raw`\u１２３４`,
  ];
  for (const text of cases) {
    // 故意手工拼接，不能用 JSON.stringify 把待测非法转义预先修掉。
    const response = `{"summary":"Keep ${text}","key_facts":["Fact remains intact"]}`;
    assert.throws(() => JSON.parse(response), `夹具应是非法 JSON: ${text}`);
    assert.deepEqual(parseJsonLoose(response), {
      summary: `Keep ${text}`,
      key_facts: ['Fact remains intact'],
    });
  }
});

test('JSON 修复不改变合法转义，且支持围栏与前后散文', () => {
  const legal = String.raw`\"\\\/\b\f\n\r\t\u4E2d\uD83D\uDE00\\u12`;
  const legalValue = JSON.parse(`{"summary":"${legal}"}`).summary;
  const response = `前缀\n\`\`\`json\n{"summary":"${legal}${String.raw`\_`}"}\n\`\`\`\n后缀`;
  assert.equal(parseJsonLoose(response).summary, legalValue + String.raw`\_`);

  const loose = String.raw`前缀 {"path":"C:\Models\weights","text":"\*bold\*"} 后缀`;
  assert.deepEqual(parseJsonLoose(loose), {
    path: String.raw`C:\Models\weights`,
    text: String.raw`\*bold\*`,
  });
});

test('JSON 修复不会把未转义引号造成的截断残片修成记忆', () => {
  assert.throws(
    () => parseJsonLoose('{"summary":"小明说"hello"然后就断了","key_facts":[]}'),
    (error) => error?.code === 'bad_json',
  );
});
