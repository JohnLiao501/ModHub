// ModHub 核心单元测试
// 覆盖契约：boot.json 版本与清单、ModLoader v2.101.1+ 兼容层、智能依赖拓扑排序、
// 单/多模组导入分流、ModLoadController 持久化、模组禁用/启用切换、模组删除、
// 拖拽重排逻辑、原生模态框状态判定、统一索引契约（网站 <-> Mod 端同源消费）。

let suiteComplete = false;
process.on('beforeExit', () => {
    if (!suiteComplete) {
        console.error('测试未完成：存在未结束的异步用例');
        process.exitCode = 1;
    }
});

(async () => {
    require('../tests/text-decoding.test')();
    require('../tests/wiki-title-core.test.cjs');
    await require('../tests/style.test')();
    await require('../tests/script-isolation.test')();
    await require('../tests/i18n.test')();
    await require('../tests/storage-compat.test')();
    await require('../tests/manager.test')();
    await require('../tests/restore.test')();
    await require('../tests/restore-panel.test')();
    await require('../tests/restore-startup.test')();
    await require('../tests/market-catalog.test')();
    await require('../tests/market-content-language.test')();
    await require('../tests/market-card-i18n.test')();
    await require('../tests/market-performance.test')();
    await require('../tests/market-startup.test')();
    await require('../tests/market-search.test')();
    await require('../tests/market-pagination.test')();
    await require('../tests/market-spell-apply.test')();
    await require('../tests/market-spell-copy.test')();
    await require('../tests/market-variants.test')();
    await require('../tests/market-language-cards.test')();
    await require('../tests/diagnostics-conflicts.test')();
    await require('../tests/compatibility.test')();
    await require('../tests/compat-panel.test')();
    await require('../tests/market-compat.test')();
    await require('../tests/ai-package.test')();
    await require('../tests/ai-manager.test')();
    await require('../tests/ai-repair.test')();
    await require('../tests/help.test')();
    await require('../tests/help-i18n.test')();
    await require('../tests/help-ai.test')();
    await require('../tests/remote-help.test')();
    await require('../tests/game-command.test')();
    await require('../tests/remote-assist.test')();
    await require('../tests/market-install.test')();
    await require('../tests/market-download.test')();
    await require('../tests/market-versions.test')();
    await require('../tests/market-preparation.test')();
    await require('../tests/market-required-dependencies.test')();
    await require('../tests/market-description-dependencies.test')();
    await require('../tests/market-version-install.test')();
    await require('../tests/market-batch-progress.test')();
    await require('../tests/migration-install.test')();
    await require('../tests/migration.test')();
    await require('../tests/migration-integration.test')();
    await require('../tests/interaction.test')();

    suiteComplete = true;
    console.log('ModHub v2.0.4 全部测试通过');
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
