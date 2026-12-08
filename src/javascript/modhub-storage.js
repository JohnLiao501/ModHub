/**
 * ModHub 存储兼容层：识别 ModLoader 2.x 的两种仓库结构，统一读写模组包体与启禁记录。
 *
 * - 旧结构：包体以 Base64 字符串存放在 `calcModNameKey(name)`，启禁列表由静态字段登记。
 * - 分块结构（DoL-Thalia 等分支）：包体按 1 MiB 分块存放，包体头记录分块信息，
 *   `:metadata` 保存长度与修订号，另含只读、覆盖锁定与内置哈希三份清单。
 *
 * 本模块只提供与具体调用无关的解析、比较和行构造，事务边界仍由调用方掌握。
 */
(function () {
    'use strict';
    if (window.modHubStorage) return;

    const fail = message => { throw new Error(message); };
    const isString = value => typeof value === 'string';
    const isPlainObject = value => Object.prototype.toString.call(value) === '[object Object]';
    const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
    const CHUNK_KEYS = ['dbName', 'storeName', 'list', 'hidden', 'readonly', 'pinned', 'bundledHash', 'prefix'];

    // 解析加载器当前使用的存储结构；结构不完整时返回 null，由调用方按不支持处理。
    function resolve(loader) {
        const schema = loader?.constructor;
        if (!loader || typeof loader.customStore !== 'function' || typeof schema?.calcModNameKey !== 'function') return null;
        const raw = schema.K;
        const chunked = isPlainObject(raw) && CHUNK_KEYS.every(key => isString(raw[key]) && raw[key].length > 0)
            && Number.isSafeInteger(raw.partSize) && raw.partSize > 0;
        const enabledKey = chunked ? raw.list : schema.modDataIndexDBZipList;
        const disabledKey = chunked ? raw.hidden : schema.modDataIndexDBZipListHidden;
        const dbName = chunked ? raw.dbName : schema.dbName;
        const storeName = chunked ? raw.storeName : schema.storeName;
        let prefix;
        try { prefix = schema.calcModNameKey(''); } catch (_) { return null; }
        if (![enabledKey, disabledKey, dbName, storeName, prefix].every(value => isString(value) && value.length > 0)) return null;
        if (enabledKey === disabledKey || prefix.length <= 0) return null;
        if (chunked) {
            // 原生加载器的数据库名与仓库名本来就相同，只要求各存储键互不冲突。
            const identity = [enabledKey, disabledKey, raw.readonly, raw.pinned, raw.bundledHash, prefix];
            if (new Set(identity).size !== identity.length) return null;
            if (!prefix.startsWith(raw.prefix) || prefix.length <= raw.prefix.length) return null;
        }
        const env = {
            loader, schema, chunked, dbName, storeName, enabledKey, disabledKey, prefix,
            partSize: chunked ? raw.partSize : 0,
            extraKeys: chunked ? [raw.readonly, raw.pinned, raw.bundledHash] : [],
            listKeys: chunked ? { readonly: raw.readonly, pinned: raw.pinned, bundledHash: raw.bundledHash } : null,
        };
        // 绑定为实例方法，调用方无需重复传入结构描述。
        Object.assign(env, {
            headKey: name => headKey(env, name),
            metadataKey: name => metadataKey(env, name),
            partKey: (name, revision, index) => partKey(env, name, revision, index),
            rowKind: (key, names) => rowKind(env, key, names),
            equalRow,
            listsFromRows: rows => listsFromRows(env, rows),
            providedNames: lists => providedNames(env, lists),
            packageBytes: (rows, name) => packageBytes(env, rows, name),
            oldKeys: (name, head, metadata) => oldKeys(env, name, head, metadata),
            buildRows: (name, bytes, options) => buildRows(env, name, bytes, options),
            writePackage: (store, name, bytes, options) => writePackage(env, store, name, bytes, options),
            normalizeList,
            normalizeRecord,
            isPartsRecord,
        });
        return env;
    }

    // 从当前页面解析存储结构；供没有加载器实参的读取入口使用。
    function current() {
        const utils = window.modHubGetGui?.()?.gModUtils || window.modUtils;
        return resolve(utils?.getModLoader?.()?.getIndexDBLoader?.());
    }

    function headKey(env, name) {
        if (!isString(name) || !name) fail('模组技术名为空');
        const key = env.schema.calcModNameKey(name);
        if (!isString(key) || !key.startsWith(env.prefix)) fail('模组包体存储键格式未知，已停止读写');
        return key;
    }

    function metadataKey(env, name) {
        return headKey(env, name) + ':metadata';
    }

    function partKey(env, name, revision, index) {
        return `${headKey(env, name)}:part:${revision}:${index}`;
    }

    function makeRevision() {
        return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    }

    // 分块头： [分块大小, 分块数, 总字节数, 修订号]
    function isPartsRecord(value) {
        return Array.isArray(value) && value.length === 4
            && value.slice(0, 3).every(item => Number.isSafeInteger(item) && item > 0)
            && isString(value[3]) && value[3].length > 0
            && Math.ceil(value[2] / value[0]) === value[1];
    }

    // 判断仓库键所属的行；分块结构的附属行不作为独立模组。
    function rowKind(env, key, names) {
        if (!isString(key) || !key.startsWith(env.prefix)) return null;
        const rest = key.slice(env.prefix.length);
        if (!rest) return null;
        if (!env.chunked) return { kind: 'head', name: rest, key };
        if (names?.has?.(rest)) return { kind: 'head', name: rest, key };
        if (rest.endsWith(':metadata')) return { kind: 'metadata', name: rest.slice(0, -9), key };
        const match = /^(.*):part:([0-9a-z-]+):(0|[1-9]\d*)$/.exec(rest);
        if (match) return { kind: 'part', name: match[1], revision: match[2], index: Number(match[3]), key };
        return { kind: 'head', name: rest, key };
    }

    // 把字符串、类型化数组和 ArrayBuffer 统一成字节；只用于包体与二进制比较。
    function valueBytes(value) {
        if (isString(value)) {
            const encoded = value.replace(/[\t\n\f\r ]/g, '');
            if (!encoded.length || encoded.length % 4 === 1) fail('模组包体的 Base64 编码无效');
            let binary;
            try { binary = window.atob(encoded); }
            catch (_) { fail('模组包体的 Base64 编码无效'); }
            const data = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index++) data[index] = binary.charCodeAt(index);
            return data;
        }
        if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') return new Uint8Array(value);
        fail('模组包体类型未知');
    }

    // 比较两行存储值：对象按 JSON 结构比较，二进制与 Base64 按解码后的字节比较。
    function equalRow(left, right) {
        if (left === right) return true;
        if (left === undefined || right === undefined || left === null || right === null) return false;
        const leftObject = isPlainObject(left) || Array.isArray(left);
        const rightObject = isPlainObject(right) || Array.isArray(right);
        if (leftObject || rightObject) {
            if (!leftObject || !rightObject) return false;
            return JSON.stringify(left) === JSON.stringify(right);
        }
        let a, b;
        try { a = valueBytes(left); b = valueBytes(right); }
        catch (_) { return false; }
        if (a.byteLength !== b.byteLength) return false;
        let index = 0;
        if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0) {
            const length = Math.floor(a.byteLength / 4);
            const leftWords = new Uint32Array(a.buffer, a.byteOffset, length);
            const rightWords = new Uint32Array(b.buffer, b.byteOffset, length);
            for (let word = 0; word < length; word++) if (leftWords[word] !== rightWords[word]) return false;
            index = length * 4;
        }
        for (; index < a.byteLength; index++) if (a[index] !== b[index]) return false;
        return true;
    }

    function normalizeList(raw, label) {
        if (raw === undefined || raw === null) return [];
        let value = raw;
        if (isString(value)) {
            try { value = JSON.parse(value); }
            catch (_) { fail(`${label}格式未知`); }
        }
        if (!Array.isArray(value) || value.some(name => !isString(name) || !name.length)) fail(`${label}格式未知`);
        return [...value];
    }

    function normalizeRecord(raw, label) {
        if (raw === undefined || raw === null) return {};
        let value = raw;
        if (isString(value)) {
            try { value = JSON.parse(value); }
            catch (_) { fail(`${label}格式未知`); }
        }
        if (!isPlainObject(value) || Object.values(value).some(item => !isString(item))) fail(`${label}格式未知`);
        return { ...value };
    }

    function listsFromRows(env, rows) {
        if (!env.chunked) return { readonly: [], pinned: [], bundledHash: {} };
        return {
            readonly: normalizeList(rows.get(env.listKeys.readonly), '内置模组只读清单'),
            pinned: normalizeList(rows.get(env.listKeys.pinned), '内置模组覆盖锁定清单'),
            bundledHash: normalizeRecord(rows.get(env.listKeys.bundledHash), '内置模组哈希清单'),
        };
    }

    // 只读且未被覆盖锁定的模组由整合包提供，属于运行环境而不是可恢复的用户包体。
    function providedNames(env, lists) {
        const pinned = new Set(lists?.pinned || []);
        return new Set((lists?.readonly || []).filter(name => !pinned.has(name)));
    }

    // 读取单个模组的完整包体；分块结构返回 Uint8Array，旧结构保持原始存储值。
    function readPackage(name, env) {
        const descriptor = env || current();
        if (!descriptor) return Promise.reject(new Error('当前 ModLoader 存储结构未知'));
        return new Promise((resolve, reject) => {
            const done = (error, value) => { if (error) reject(error); else resolve(value); };
            try {
                descriptor.loader.customStore('readonly', store => new Promise((finish, abort) => {
                    const request = store.get(headKey(descriptor, name));
                    request.onerror = () => abort(request.error || new Error('读取模组包体失败'));
                    request.onsuccess = () => {
                        try { finish(readHead(descriptor, store, name, request.result)); }
                        catch (error) { abort(error); }
                    };
                })).then(value => done(null, value), done);
            } catch (error) { done(error); }
        });
    }

    function readHead(env, store, name, head) {
        if (head === undefined) return undefined;
        if (!env.chunked || !isPartsRecord(head)) return head;
        const [partSize, partCount, byteLength, revision] = head;
        const data = new Uint8Array(byteLength);
        const parts = new Array(partCount);
        return new Promise((resolve, reject) => {
            let left = partCount;
            const finish = () => {
                if (left) return;
                for (let index = 0; index < parts.length; index++) {
                    const part = parts[index];
                    if (!(part instanceof Uint8Array) || part.byteLength !== Math.min(partSize, byteLength - index * partSize)) {
                        reject(new Error(`模组包体分块缺失或损坏：${name}`));
                        return;
                    }
                    data.set(part, index * partSize);
                }
                resolve(data);
            };
            for (let index = 0; index < partCount; index++) {
                const request = store.get(partKey(env, name, revision, index));
                request.onerror = () => reject(request.error || new Error('读取模组包体分块失败'));
                request.onsuccess = () => { parts[index] = request.result; left--; finish(); };
            }
        });
    }

    function hasPackage(name, env) {
        const descriptor = env || current();
        if (!descriptor) return Promise.reject(new Error('当前 ModLoader 存储结构未知'));
        return new Promise((resolve, reject) => {
            descriptor.loader.customStore('readonly', store => new Promise((finish, abort) => {
                const request = store.get(headKey(descriptor, name));
                request.onerror = () => abort(request.error || new Error('读取模组包体失败'));
                request.onsuccess = () => finish(request.result !== undefined);
            })).then(resolve, reject);
        });
    }

    // 删除一个包体及其全部分块和元数据；旧结构只删除包体键。
    function removePackage(name, env) {
        const descriptor = env || current();
        if (!descriptor) return Promise.reject(new Error('当前 ModLoader 存储结构未知'));
        return new Promise((resolve, reject) => {
            descriptor.loader.customStore('readwrite', store => new Promise((finish, abort) => {
                const key = headKey(descriptor, name);
                let head, metadata;
                let left = descriptor.chunked ? 2 : 1;
                const done = () => {
                    if (--left) return;
                    try {
                        for (const item of oldKeys(descriptor, name, head, metadata)) store.delete(item);
                        finish();
                    } catch (error) { abort(error); }
                };
                const headRequest = store.get(key);
                headRequest.onerror = () => abort(headRequest.error || new Error('读取模组包体失败'));
                headRequest.onsuccess = () => { head = headRequest.result; done(); };
                if (!descriptor.chunked) return;
                const metadataRequest = store.get(metadataKey(descriptor, name));
                metadataRequest.onerror = () => abort(metadataRequest.error || new Error('读取模组包体记录失败'));
                metadataRequest.onsuccess = () => { metadata = metadataRequest.result; done(); };
            })).then(resolve, reject);
        });
    }

    // 读取内置模组的三份清单；旧结构没有这些记录，返回空清单。
    function readLists(env) {
        const descriptor = env || current();
        if (!descriptor) return Promise.reject(new Error('当前 ModLoader 存储结构未知'));
        if (!descriptor.chunked) return Promise.resolve({ readonly: [], pinned: [], bundledHash: {} });
        return new Promise((resolve, reject) => {
            descriptor.loader.customStore('readonly', store => new Promise((finish, abort) => {
                const rows = new Map();
                const keys = descriptor.extraKeys;
                let left = keys.length;
                for (const key of keys) {
                    const request = store.get(key);
                    request.onerror = () => abort(request.error || new Error('读取内置模组清单失败'));
                    request.onsuccess = () => {
                        rows.set(key, request.result);
                        if (--left) return;
                        try { finish(listsFromRows(descriptor, rows)); }
                        catch (error) { abort(error); }
                    };
                }
            })).then(resolve, reject);
        });
    }

    // 从已读出的行集组装包体；分块缺失、长度不符或包体头未知都会直接失败。
    function packageBytes(env, rows, name) {
        const head = rows.get(headKey(env, name));
        if (head === undefined) return undefined;
        let data;
        if (env.chunked && isPartsRecord(head)) {
            const [partSize, partCount, byteLength, revision] = head;
            try { data = new Uint8Array(byteLength); }
            catch (_) { fail(`模组包体过大，无法完成核对：${name}`); }
            for (let index = 0; index < partCount; index++) {
                const part = rows.get(partKey(env, name, revision, index));
                if (!(part instanceof Uint8Array) || part.byteLength !== Math.min(partSize, byteLength - index * partSize)) {
                    fail(`模组包体分块缺失或损坏：${name}`);
                }
                data.set(part, index * partSize);
            }
        } else {
            data = valueBytes(head);
        }
        if (env.chunked) {
            const metadata = rows.get(metadataKey(env, name));
            if (metadata !== undefined && metadata !== null) {
                if (!isPlainObject(metadata) || !Number.isSafeInteger(metadata.byteLength) || metadata.byteLength !== data.byteLength) {
                    fail(`模组包体长度记录不一致：${name}`);
                }
                if (metadata.parts !== undefined && !isPartsRecord(metadata.parts)) fail(`模组包体分块记录不一致：${name}`);
            }
        }
        return data;
    }

    // 旧包体占用的键；分块迁移、替换与删除时据此清理残留。
    function oldKeys(env, name, head, metadata) {
        const keys = [headKey(env, name)];
        if (!env.chunked) return keys;
        keys.push(metadataKey(env, name));
        if (isPartsRecord(head)) {
            for (let index = 0; index < head[1]; index++) keys.push(partKey(env, name, head[3], index));
        }
        if (isPartsRecord(metadata?.parts) && metadata.parts[3] !== head?.[3]) {
            for (let index = 0; index < metadata.parts[1]; index++) keys.push(partKey(env, name, metadata.parts[3], index));
        }
        return [...new Set(keys)];
    }

    // 构造包体写入行；分块结构与原生 IndexDBLoader 保持一致的数据形状。
    function buildRows(env, name, bytes, options = {}) {
        if (!(bytes instanceof Uint8Array)) fail('模组包体字节格式未知，已停止写入');
        if (!bytes.byteLength) fail('模组包体为空，已停止写入');
        const key = headKey(env, name);
        if (!env.chunked) return { values: [[key, bytes]], deletes: [] };
        const revision = makeRevision();
        const metadata = { byteLength: bytes.byteLength, revision };
        if (isString(options.bundledHash) && options.bundledHash) metadata.bundledHash = options.bundledHash;
        const values = [];
        if (bytes.byteLength <= env.partSize) {
            values.push([key, bytes]);
        } else {
            const partCount = Math.ceil(bytes.byteLength / env.partSize);
            for (let index = 0; index < partCount; index++) {
                values.push([partKey(env, name, revision, index), bytes.subarray(index * env.partSize, Math.min((index + 1) * env.partSize, bytes.byteLength))]);
            }
            values.push([key, [env.partSize, partCount, bytes.byteLength, revision]]);
        }
        values.push([metadataKey(env, name), metadata]);
        return { values, deletes: [] };
    }

    // 在已打开的事务中写入一个包体；旧分块与元数据先行清理。
    function writePackage(env, store, name, bytes, options = {}) {
        const rows = buildRows(env, name, bytes, options);
        for (const key of oldKeys(env, name, options.head, options.metadata)) store.delete(key);
        for (const [key, value] of rows.values) store.put(value, key);
        return rows;
    }

    window.modHubStorage = {
        resolve, current, headKey, metadataKey, partKey, makeRevision, isPartsRecord, rowKind, valueBytes, equalRow,
        normalizeList, normalizeRecord, listsFromRows, providedNames, readPackage, hasPackage, removePackage, readLists,
        packageBytes, oldKeys, buildRows, writePackage,
    };
})();
