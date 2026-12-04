# 单元测试模板与反例演示

正式回归测试使用 Node 原生 `node:test`（位于 `tests/` 与 `verification/durable-mvp/`），由 `scripts/check.ts` 自动发现执行；进程与纯函数写法可参考 [current-time.test.ts](../../../../verification/durable-mvp/current-time.test.ts)。

每个测试用例应写明：**规则来源、固定输入、实际调用和预期**。直接写出期望值，按规则覆盖正常、边界和拒绝用例；拒绝输入涉及写入时，再用进程测试断言持久化状态未变。

## 一次性 `node:test` 反例验证演示

以下是 [CONTEXT.md](../../../../CONTEXT.md) 中「日程重叠」的一次性演示，可在仓库根目录通过 `node --input-type=module` 从标准输入运行（仅用于演示断言与反例校验，不属于 `scripts/check.ts` 检查流程）：

```js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inRange } from './durable_mvp/calendar.ts';

const start = '2030-06-15T15:00:00+08:00';
const end = '2030-06-15T16:00:00+08:00';
const events = [{ id: 'review', start, end }];

test('相交一分钟返回该日程', () => {
  const result = inRange(events, '2030-06-15T15:59:00+08:00',
    '2030-06-15T17:00:00+08:00');
  assert.deepEqual(result.map(event => event.id), ['review']);
});

test('首尾相接不重叠', () => {
  const result = inRange(events, end, '2030-06-15T17:00:00+08:00');
  assert.deepEqual(result, []);
});

test('拒绝零长度区间', () => {
  assert.throws(() => inRange(events, start, start), /结束时间必须晚于开始时间/);
});
```

验证测试有效性时，可先在临时副本中将「首尾相接」的预期改为 `events`，确认仅该用例失败、其余两个用例通过且命令返回非零，再恢复原预期复跑并确认三个用例全部通过。交付时记录每轮通过数、失败数及失败用例名称。
