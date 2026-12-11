import { captureBytes } from '../probe/session.mjs';
import { requestNames } from '../probe/inputs.mjs';
import { attest, fingerprintPlan } from '../archive/contract.mjs';
import { GateError, need, int, canonical, fingerprint } from '../common.mjs';

export const stationCaseLimit = 6;
export const probeCallBudget = 12;

const roles = Object.freeze(['baseline', 'componentChanged', 'calibrationChanged', 'bothChanged']);
const passing = new Set(['qualified', 'expected-denial']);
const componentDriven = new Set(['component', 'both', 'cancelled']);

function sharedGears(leftPlan, rightPlan) {
    const right = new Set(rightPlan.cases.map((item) => item.id));
    return leftPlan.cases.filter((item) => right.has(item.id)).map((item) => item.id);
}

function conditions(plan, gear) {
    const found = plan.cases.find((item) => item.id === gear);
    return { count: found.count, spread: found.spread, gain: found.gain };
}

function rowAt(receipt, gear, version) {
    return receipt?.decision.rows.find((row) => row.scenario === gear && row.request === version) ?? null;
}

function cellValue(receipt, gear, version) {
    const row = rowAt(receipt, gear, version);
    if (row === null) return { state: 'absent', value: null, status: null, resolved: null };
    if (row.output === null) return { state: 'unbound', value: null, status: row.status, resolved: row.resolved };
    return { state: 'bound', value: row.output, status: row.status, resolved: row.resolved };
}

function attribute(cells) {
    const missing = roles.filter((role) => cells[role].state !== 'bound');
    if (missing.length > 0) {
        return { outcome: 'indeterminate', missing: [...missing], componentEffect: null, calibrationEffect: null, asIsEqual: null };
    }
    const same = (left, right) => canonical(left) === canonical(right);
    const componentEffect = !same(cells.componentChanged.value, cells.baseline.value)
        || !same(cells.bothChanged.value, cells.calibrationChanged.value);
    const calibrationEffect = !same(cells.calibrationChanged.value, cells.baseline.value)
        || !same(cells.bothChanged.value, cells.componentChanged.value);
    const asIsEqual = same(cells.baseline.value, cells.bothChanged.value);
    let outcome = 'interchangeable';
    if (componentEffect && calibrationEffect) outcome = asIsEqual ? 'cancelled' : 'both';
    else if (componentEffect) outcome = 'component';
    else if (calibrationEffect) outcome = 'calibration';
    return { outcome, missing: [], componentEffect, calibrationEffect, asIsEqual };
}

function evaluateDirection(cross, reference, gears) {
    if (cross === null) {
        return {
            fieldRelease: false, use: 'diagnostic-only',
            reasons: ['cell-unavailable'], crossVerdict: null, fidelityGears: [],
        };
    }
    const reasons = [];
    const crossVerdict = cross.decision.verdict;
    if (crossVerdict !== 'qualified') reasons.push('cross-not-qualified');
    const fidelityGears = gears.filter((gear) => {
        const resolved = cellValue(cross, gear, 'default').resolved;
        return resolved === null || resolved !== cellValue(reference, gear, 'default').resolved;
    });
    if (fidelityGears.length > 0) reasons.push('version-fidelity');
    const fieldRelease = reasons.length === 0;
    return {
        fieldRelease,
        use: fieldRelease ? 'field' : 'diagnostic-only',
        reasons,
        crossVerdict,
        fidelityGears,
    };
}

function versionCell(receipts, directions, gear, version) {
    const cells = {
        baseline: cellValue(receipts.left, gear, version),
        componentChanged: cellValue(receipts.componentChanged, gear, version),
        calibrationChanged: cellValue(receipts.calibrationChanged, gear, version),
        bothChanged: cellValue(receipts.right, gear, version),
    };
    const attribution = attribute(cells);
    const reasons = [];
    if (attribution.outcome === 'indeterminate') reasons.push('evidence-missing');
    if (componentDriven.has(attribution.outcome)) reasons.push('component-effect');
    for (const [name, direction] of Object.entries(directions)) {
        if (!direction.fieldRelease) reasons.push('direction-not-released:' + name);
    }
    for (const role of ['componentChanged', 'calibrationChanged']) {
        const row = rowAt(receipts[role], gear, version);
        if (row === null || !passing.has(row.status)) reasons.push('cross-row-not-passing:' + role);
    }
    return {
        values: Object.fromEntries(roles.map((role) => [role, cells[role].value])),
        ...attribution,
        release: { covered: reasons.length === 0, reasons },
    };
}

function stationSummary(receipt) {
    return {
        receipt: receipt.id,
        name: receipt.name,
        image: receipt.image.sha256,
        plan: receipt.planFingerprint,
        verdict: receipt.decision.verdict,
        cases: receipt.plan.cases.length,
    };
}

export function buildReport({ left, right, componentChanged, calibrationChanged }) {
    const receipts = { left, right, componentChanged, calibrationChanged };
    const gears = sharedGears(left.plan, right.plan);
    need(gears.length > 0, 'input', '两站工况没有共同档位。');
    const directions = {
        leftRunsRightPlan: evaluateDirection(calibrationChanged, right, gears),
        rightRunsLeftPlan: evaluateDirection(componentChanged, left, gears),
    };
    const excluded = [];
    const commonCoverage = [];
    const gearReports = gears.map((gear) => {
        const versions = Object.fromEntries(requestNames.map((version) =>
            [version, versionCell(receipts, directions, gear, version)]));
        for (const version of requestNames) {
            const release = versions[version].release;
            if (!release.covered) excluded.push({ gear, version, reasons: release.reasons });
        }
        const covered = versions.default.release.covered;
        if (covered) commonCoverage.push(gear);
        return {
            id: gear,
            conditions: { left: conditions(left.plan, gear), right: conditions(right.plan, gear) },
            sameReadingAsIs: versions.default.asIsEqual === true,
            outcome: versions.default.outcome,
            covered,
            versions,
        };
    });
    const verdict = commonCoverage.length === gears.length ? 'exchangeable'
        : commonCoverage.length > 0 ? 'conditional' : 'diagnostic-only';
    return {
        stations: { left: stationSummary(left), right: stationSummary(right) },
        sharedGears: gears,
        unpaired: {
            leftOnly: left.plan.cases.map((item) => item.id).filter((id) => !gears.includes(id)),
            rightOnly: right.plan.cases.map((item) => item.id).filter((id) => !gears.includes(id)),
        },
        directions,
        gears: gearReports,
        commonCoverage,
        excluded,
        verdict,
    };
}

export async function runSwap(ledger, book, leftId, rightId, settings = {}) {
    need(leftId !== rightId, 'input', '两站须为不同来件。');
    const left = await ledger.read(leftId);
    const right = await ledger.read(rightId);
    int(left.receipt.plan.cases.length, 1, stationCaseLimit, '左站合成输入', 'input');
    int(right.receipt.plan.cases.length, 1, stationCaseLimit, '右站合成输入', 'input');
    need(sharedGears(left.receipt.plan, right.receipt.plan).length > 0, 'input', '两站工况没有共同档位。');
    const owns = [left.receipt, right.receipt];
    const cells = { componentChanged: null, calibrationChanged: null };
    const failures = {};
    let used = 0;
    const crosses = [
        ['componentChanged', right, left.receipt.plan],
        ['calibrationChanged', left, right.receipt.plan],
    ];
    for (const [role, source, plan] of crosses) {
        const image = source.receipt.image.sha256;
        const planFingerprint = fingerprintPlan(plan);
        const reused = owns.find((receipt) =>
            receipt.image.sha256 === image && receipt.planFingerprint === planFingerprint) ?? null;
        if (reused !== null) {
            cells[role] = reused;
            continue;
        }
        used = int(used + plan.cases.length, 1, probeCallBudget, '交叉探针调用', 'input');
        try {
            const { bytes, capture } = await captureBytes({ bytes: source.bytes, plan, ...settings });
            const receipt = attest({ name: source.receipt.name, plan, bytes, capture });
            await ledger.put(receipt, bytes);
            cells[role] = receipt;
        } catch (error) {
            if (!(error instanceof GateError)) throw error;
            failures[role] = { code: error.code, message: error.message };
        }
    }
    const report = buildReport({
        left: left.receipt,
        right: right.receipt,
        componentChanged: cells.componentChanged,
        calibrationChanged: cells.calibrationChanged,
    });
    const body = {
        schema: 1,
        stations: { left: leftId, right: rightId },
        cells: {
            componentChanged: cells.componentChanged?.id ?? null,
            calibrationChanged: cells.calibrationChanged?.id ?? null,
        },
        probe: { budget: probeCallBudget, used, failures },
        report,
    };
    const record = { id: fingerprint(body), ...body };
    await book.put(record);
    return record;
}

export async function checkSwap(ledger, book, id) {
    const record = await book.read(id);
    const left = (await ledger.read(record.stations.left)).receipt;
    const right = (await ledger.read(record.stations.right)).receipt;
    const componentChanged = record.cells.componentChanged === null ? null
        : (await ledger.read(record.cells.componentChanged)).receipt;
    const calibrationChanged = record.cells.calibrationChanged === null ? null
        : (await ledger.read(record.cells.calibrationChanged)).receipt;
    const report = buildReport({ left, right, componentChanged, calibrationChanged });
    need(canonical(report) === canonical(record.report), 'integrity',
        '交叉核验结论无法从固定的两站条件和原件复算。');
    return {
        verified: true,
        id: record.id,
        verdict: report.verdict,
        commonCoverage: report.commonCoverage,
        excluded: report.excluded,
        directions: report.directions,
    };
}
