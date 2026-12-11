import { constants } from 'node:fs';
import { lstat, mkdir, open, link, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { GateError, need, isDigest, int, canonical, parseJSON, record, fingerprint } from '../common.mjs';

const noLink = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
export const swapLimit = 96 * 1024;
const budgetCap = 12;
const cellNames = Object.freeze(['componentChanged', 'calibrationChanged']);

async function dir(path, create) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    try {
        const stat = await lstat(path);
        need(stat.isDirectory() && !stat.isSymbolicLink(), 'archive', '档案目录必须为普通目录。');
    } catch (error) {
        if (error.code === 'ENOENT') throw new GateError('not-found', '档案位置不存在。');
        throw error;
    }
}

async function bounded(path, max) {
    let fd;
    try {
        fd = await open(path, noLink);
    } catch (error) {
        if (error.code === 'ENOENT') throw new GateError('not-found', '对应档案对象不存在。');
        if (error.code === 'ELOOP') throw new GateError('integrity', '档案对象不能是符号链接。');
        throw error;
    }
    try {
        const info = await fd.stat();
        need(info.isFile() && info.size <= max && info.size > 0, 'integrity',
            '档案对象文件类型或长度异常。');
        const data = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < data.length) {
            const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        need(offset === info.size, 'integrity', '档案读取中长度变化。');
        return data.subarray(0, offset);
    } finally {
        await fd.close();
    }
}

async function addOnce(directory, filename, bytes, max) {
    const file = join(directory, filename);
    const work = join(directory, '.pending-' + randomUUID());
    try {
        const handle = await open(work, 'wx', 0o600);
        try {
            await handle.writeFile(bytes);
            await handle.sync();
        } finally {
            await handle.close();
        }
        try {
            await link(work, file);
            const parent = await open(directory, constants.O_RDONLY);
            try {
                await parent.sync();
            } finally {
                await parent.close();
            }
            return false;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            need((await bounded(file, max)).equals(bytes), 'integrity',
                '同编号对象内容冲突，保持现有对象。', { filename });
            return true;
        }
    } finally {
        await unlink(work).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
        });
    }
}

export function validateSwap(value) {
    record(value, ['id', 'schema', 'stations', 'cells', 'probe', 'report'], '互换核验记录', 'integrity');
    need(value.schema === 1 && isDigest(value.id), 'integrity', '互换记录头无效。');
    const { id, ...body } = value;
    need(fingerprint(body) === id, 'integrity', '互换记录摘要和内容不符。');
    record(value.stations, ['left', 'right'], '两站来件', 'integrity');
    need(isDigest(value.stations.left) && isDigest(value.stations.right)
        && value.stations.left !== value.stations.right, 'integrity', '两站来件编号无效。');
    record(value.cells, [...cellNames], '交叉格', 'integrity');
    need(cellNames.every((role) => value.cells[role] === null || isDigest(value.cells[role])),
        'integrity', '交叉格回执编号无效。');
    record(value.probe, ['budget', 'used', 'failures'], '探针预算', 'integrity');
    int(value.probe.budget, 1, budgetCap, '探针预算', 'integrity');
    int(value.probe.used, 0, value.probe.budget, '交叉探针调用', 'integrity');
    record(value.probe.failures, Object.keys(value.probe.failures), '探针故障', 'integrity');
    for (const [role, failure] of Object.entries(value.probe.failures)) {
        need(cellNames.includes(role), 'integrity', '未知交叉格故障。');
        record(failure, ['code', 'message'], '探针故障', 'integrity');
        need(typeof failure.code === 'string' && typeof failure.message === 'string',
            'integrity', '探针故障内容无效。');
    }
    need(value.report !== null && typeof value.report === 'object' && !Array.isArray(value.report),
        'integrity', '互换结论无效。');
    need(Buffer.byteLength(canonical(value)) <= swapLimit, 'archive-budget', '互换记录超过封存预算。');
    return value;
}

export class SwapBook {
    constructor(root) {
        need(typeof root === 'string' && root.length && !root.includes('\0'), 'input', '缺少存档目录。');
        this.root = resolve(root);
        this.records = join(this.root, 'exchange-1');
    }

    async prepare(create) {
        await dir(this.root, create);
        await dir(this.records, create);
    }

    async put(value) {
        const validated = validateSwap(value);
        const bytes = Buffer.from(canonical(validated) + '\n', 'utf8');
        await this.prepare(true);
        const reused = await addOnce(this.records, validated.id + '.json', bytes, swapLimit + 1);
        return { reused, record: validated };
    }

    async read(id) {
        need(isDigest(id), 'input', '编号须为小写完整 SHA‑256。');
        await this.prepare(false);
        const wrapped = parseJSON((await bounded(join(this.records, id + '.json'), swapLimit + 1)).toString('utf8'),
            '互换记录');
        need(wrapped?.id === id, 'integrity', '互换记录编号与档案路径不符。');
        return validateSwap(wrapped);
    }
}
