import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Ledger } from '../src/archive/receipts.mjs';
import { SwapBook } from '../src/archive/swaps.mjs';
import { runSwap, checkSwap, buildReport } from '../src/qualify/swap.mjs';
import { runOne } from '../src/qualify/service.mjs';
import { fingerprint, canonical } from '../src/common.mjs';
import { folder, full, oldOnly, cli } from './support.mjs';

const leftPlan = {
    schema: 1, name: 'left-station', target: 'coexist',
    cases: [
        { id: 'quiet', count: 0, spread: 12, gain: 100 },
        { id: 'morning', count: 55, spread: 3, gain: 100 },
        { id: 'boost', count: 93, spread: 1, gain: 100 },
        { id: 'edge', count: 4000, spread: 8, gain: 120 },
        { id: 'over', count: 4001, spread: 8, gain: 120 },
    ],
};

const rightPlan = {
    schema: 1, name: 'right-station', target: 'coexist',
    cases: [
        { id: 'quiet', count: 0, spread: 12, gain: 100 },
        { id: 'morning', count: 55, spread: 3, gain: 100 },
        { id: 'boost', count: 75, spread: 1, gain: 120 },
        { id: 'edge', count: 4000, spread: 8, gain: 120 },
        { id: 'over', count: 4001, spread: 8, gain: 120 },
    ],
};

const retunedPlan = {
    schema: 1, name: 'retuned-station', target: 'coexist',
    cases: [
        { id: 'quiet', count: 0, spread: 12, gain: 100 },
        { id: 'morning', count: 60, spread: 3, gain: 100 },
        { id: 'boost', count: 511, spread: 7, gain: 130 },
        { id: 'edge', count: 4000, spread: 8, gain: 125 },
        { id: 'over', count: 4001, spread: 8, gain: 120 },
    ],
};

function gear(report, id) {
    return report.gears.find((item) => item.id === id);
}

test('同值但原条件不同的档位被判定为抵消而不是可互换', async (t) => {
    const store = new Ledger(await folder(t));
    const book = new SwapBook(store.root);
    const left = (await runOne(store, 'candidate', leftPlan)).receipt;
    const right = (await runOne(store, 'drift', rightPlan)).receipt;
    assert.equal(left.decision.verdict, 'qualified');
    assert.equal(right.decision.verdict, 'rejected');
    const record = await runSwap(store, book, left.id, right.id);
    assert.equal(record.probe.budget, 12);
    assert.equal(record.probe.used, 10);
    const boost = gear(record.report, 'boost');
    assert.equal(boost.sameReadingAsIs, true);
    assert.equal(boost.outcome, 'cancelled');
    const values = boost.versions.default.values;
    assert.equal(values.baseline.reading, 93);
    assert.equal(values.bothChanged.reading, 93);
    assert.equal(values.calibrationChanged.reading, 90);
    assert.equal(values.componentChanged.reading, 93);
    assert.equal(boost.versions.default.componentEffect, true);
    assert.equal(boost.versions['HEAT_1.0'].outcome, 'calibration');
    assert.equal(record.report.directions.leftRunsRightPlan.fieldRelease, true);
    assert.equal(record.report.directions.rightRunsLeftPlan.fieldRelease, false);
    assert.ok(record.report.directions.rightRunsLeftPlan.reasons.includes('cross-not-qualified'));
    assert.deepEqual(record.report.commonCoverage, []);
    assert.equal(record.report.verdict, 'diagnostic-only');
    assert.ok(record.report.excluded.some((item) => item.gear === 'boost' && item.version === 'default'
        && item.reasons.includes('component-effect')));
    const cross = await store.read(record.cells.componentChanged);
    assert.equal(cross.receipt.decision.verdict, 'rejected');
    const again = await checkSwap(store, book, record.id);
    assert.equal(again.verified, true);
    assert.equal(again.verdict, 'diagnostic-only');
});

test('构件与标定效应同时存在且未抵消时归为两者一起改变', async (t) => {
    const store = new Ledger(await folder(t));
    const book = new SwapBook(store.root);
    const divergedPlan = {
        schema: 1, name: 'diverged-station', target: 'coexist',
        cases: rightPlan.cases.map((item) =>
            item.id === 'boost' ? { id: 'boost', count: 70, spread: 1, gain: 120 } : item),
    };
    const left = (await runOne(store, 'candidate', leftPlan)).receipt;
    const right = (await runOne(store, 'drift', divergedPlan)).receipt;
    const record = await runSwap(store, book, left.id, right.id);
    const boost = gear(record.report, 'boost').versions.default;
    assert.equal(boost.outcome, 'both');
    assert.equal(boost.asIsEqual, false);
    assert.equal(boost.componentEffect, true);
    assert.equal(boost.calibrationEffect, true);
    assert.equal(boost.values.baseline.reading, 93);
    assert.equal(boost.values.bothChanged.reading, 87);
    assert.equal(boost.values.calibrationChanged.reading, 84);
    assert.equal(boost.values.componentChanged.reading, 93);
});

test('共同条件下的实际偏差被归为构件差异且复用本站回执', async (t) => {
    const store = new Ledger(await folder(t));
    const book = new SwapBook(store.root);
    const left = (await runOne(store, 'candidate', full)).receipt;
    const right = (await runOne(store, 'drift', full)).receipt;
    const record = await runSwap(store, book, left.id, right.id);
    assert.equal(record.probe.used, 0);
    assert.equal(record.cells.componentChanged, right.id);
    assert.equal(record.cells.calibrationChanged, left.id);
    const boost = gear(record.report, 'boost');
    assert.equal(boost.outcome, 'component');
    assert.equal(boost.sameReadingAsIs, false);
    assert.equal(boost.versions.default.values.baseline.reading, 4471);
    assert.equal(boost.versions.default.values.bothChanged.reading, 4474);
    assert.equal(boost.versions.default.calibrationEffect, false);
    assert.equal(gear(record.report, 'quiet').outcome, 'interchangeable');
    assert.equal(record.report.verdict, 'diagnostic-only');
});

test('同构件不同标定的互换取得现场放行资格', async (t) => {
    const store = new Ledger(await folder(t));
    const book = new SwapBook(store.root);
    const left = (await runOne(store, 'candidate', full)).receipt;
    const right = (await runOne(store, 'candidate', retunedPlan)).receipt;
    const record = await runSwap(store, book, left.id, right.id);
    assert.equal(record.probe.used, 0);
    assert.equal(record.report.verdict, 'exchangeable');
    assert.deepEqual(record.report.commonCoverage, ['quiet', 'morning', 'boost', 'edge', 'over']);
    assert.deepEqual(record.report.excluded, []);
    assert.equal(gear(record.report, 'boost').outcome, 'calibration');
    assert.equal(gear(record.report, 'quiet').outcome, 'interchangeable');
    assert.equal(record.report.directions.leftRunsRightPlan.fieldRelease, true);
    assert.equal(record.report.directions.rightRunsLeftPlan.fieldRelease, true);
});

test('版本契约不一致的组合只保留台架诊断资格且缺报不连坐', async (t) => {
    const store = new Ledger(await folder(t));
    const book = new SwapBook(store.root);
    const left = (await runOne(store, 'candidate', full)).receipt;
    const right = (await runOne(store, 'legacy', oldOnly)).receipt;
    const record = await runSwap(store, book, left.id, right.id);
    assert.equal(record.probe.used, 7);
    assert.deepEqual(record.report.sharedGears, ['quiet', 'morning']);
    assert.deepEqual(record.report.unpaired.leftOnly, ['boost', 'edge', 'over']);
    assert.deepEqual(record.report.unpaired.rightOnly, []);
    assert.equal(record.report.directions.leftRunsRightPlan.fieldRelease, false);
    assert.ok(record.report.directions.leftRunsRightPlan.reasons.includes('version-fidelity'));
    assert.equal(record.report.directions.rightRunsLeftPlan.fieldRelease, false);
    assert.ok(record.report.directions.rightRunsLeftPlan.reasons.includes('version-fidelity'));
    const morning = gear(record.report, 'morning');
    assert.equal(morning.outcome, 'indeterminate');
    assert.deepEqual(morning.versions.default.missing, ['componentChanged', 'bothChanged']);
    assert.equal(morning.versions['HEAT_2.0'].outcome, 'indeterminate');
    assert.ok(morning.versions['HEAT_2.0'].missing.includes('bothChanged'));
    assert.equal(morning.versions['HEAT_1.0'].outcome, 'interchangeable');
    assert.equal(record.report.verdict, 'diagnostic-only');
});

test('某一格缺报时另一格仍按其明确来源复核', async (t) => {
    const store = new Ledger(await folder(t));
    const left = (await runOne(store, 'candidate', full)).receipt;
    const right = (await runOne(store, 'drift', full)).receipt;
    const report = buildReport({ left, right, componentChanged: null, calibrationChanged: left });
    const boost = gear(report, 'boost');
    assert.equal(boost.versions.default.outcome, 'indeterminate');
    assert.deepEqual(boost.versions.default.missing, ['componentChanged']);
    assert.equal(boost.versions.default.values.baseline.reading, 4471);
    assert.equal(boost.versions.default.values.bothChanged.reading, 4474);
    assert.equal(report.directions.rightRunsLeftPlan.fieldRelease, false);
    assert.deepEqual(report.directions.rightRunsLeftPlan.reasons, ['cell-unavailable']);
    assert.equal(report.directions.leftRunsRightPlan.fieldRelease, true);
});

test('超过六笔合成输入或没有共同档位的互换被拒绝', async (t) => {
    const store = new Ledger(await folder(t));
    const book = new SwapBook(store.root);
    const seven = {
        schema: 1, name: 'too-many', target: 'coexist',
        cases: [
            ...full.cases,
            { id: 'extra-a', count: 10, spread: 2, gain: 100 },
            { id: 'extra-b', count: 20, spread: 2, gain: 100 },
        ],
    };
    const bulky = (await runOne(store, 'candidate', seven)).receipt;
    const normal = (await runOne(store, 'candidate', full)).receipt;
    await assert.rejects(runSwap(store, book, bulky.id, normal.id), { code: 'input' });
    await assert.rejects(runSwap(store, book, normal.id, bulky.id), { code: 'input' });
    await assert.rejects(runSwap(store, book, normal.id, normal.id), { code: 'input' });
    const alien = {
        schema: 1, name: 'alien', target: 'coexist',
        cases: [{ id: 'solo', count: 10, spread: 2, gain: 100 }],
    };
    const other = (await runOne(store, 'candidate', alien)).receipt;
    await assert.rejects(runSwap(store, book, normal.id, other.id), { code: 'input' });
});

test('重新办理从固定的两站条件和原件复算归因并识破篡改', async (t) => {
    const store = new Ledger(await folder(t));
    const book = new SwapBook(store.root);
    const left = (await runOne(store, 'candidate', full)).receipt;
    const right = (await runOne(store, 'drift', full)).receipt;
    const record = await runSwap(store, book, left.id, right.id);
    const again = await checkSwap(store, book, record.id);
    assert.equal(again.verified, true);
    assert.equal(again.verdict, record.report.verdict);
    const file = join(store.root, 'exchange-1', record.id + '.json');
    const stored = JSON.parse(await readFile(file, 'utf8'));
    stored.report.verdict = 'exchangeable';
    const { id, ...body } = stored;
    stored.id = fingerprint(body);
    assert.notEqual(stored.id, record.id);
    await writeFile(file, canonical(stored) + '\n');
    await assert.rejects(checkSwap(store, book, record.id), { code: 'integrity' });
});

test('命令行完成两站互换交叉核验并重新办理', async (t) => {
    const dir = await folder(t);
    const left = cli('run', 'candidate', '--plan', 'fixtures/full.json', '--store', dir);
    assert.equal(left.code, 0, JSON.stringify(left.error));
    const right = cli('run', 'drift', '--plan', 'fixtures/full.json', '--store', dir);
    assert.equal(right.code, 0, JSON.stringify(right.error));
    const swapped = cli('swap', left.result.id, right.result.id, '--store', dir);
    assert.equal(swapped.code, 0, JSON.stringify(swapped.error));
    assert.equal(swapped.result.report.verdict, 'diagnostic-only');
    assert.equal(swapped.result.probe.used, 0);
    const checked = cli('swapcheck', swapped.result.id, '--store', dir);
    assert.equal(checked.code, 0, JSON.stringify(checked.error));
    assert.equal(checked.result.verified, true);
    assert.equal(checked.result.verdict, 'diagnostic-only');
    const same = cli('swap', left.result.id, left.result.id, '--store', dir);
    assert.equal(same.code, 2);
    assert.equal(same.error.code, 'input');
});
