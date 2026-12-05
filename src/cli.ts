import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { Analyzer } from './analyzer.js';
import { parseCaption, parseCatalog, parseGlossary } from './glossary.js';
import { DomainError, asArray, asId, asLanguage, asRecord, fail } from './model.js';
import { Store } from './store.js';
import { Workflow } from './workflow.js';
import { GroupWorkflow } from './group-workflow.js';
import { GroupSemantics } from './group-semantics.js';
import {
  reviewView, inventory, publicationIndex, exportPublications,
  groupView, groupPublicationIndex, exportGroupPublications,
} from './review-view.js';

function read(path: string): unknown {
  return JSON.parse(readFileSync(resolve(path), 'utf8'));
}

function loadAnalyzer(directory: string): Analyzer {
  const glossary = parseGlossary(read(join(directory, 'glossary.json')));
  const catalog = parseCatalog(read(join(directory, 'catalog.json')), glossary);
  return new Analyzer(glossary, catalog);
}

interface Arguments {
  command: string;
  options: Map<string, string>;
}

function parseArgs(raw: string[]): Arguments {
  const [command = 'help', ...others] = raw;
  const options = new Map<string, string>();
  for (let i = 0; i < others.length; i += 2) {
    const name = others[i];
    const value = others[i + 1];
    if (!name.startsWith('--') || value === undefined || value.startsWith('--') ||
        options.has(name.slice(2))) {
      fail('INVALID_ARGUMENT', '参数需用 --名称 值 格式且不可重复');
    }
    options.set(name.slice(2), value);
  }
  return { command, options };
}

function take(args: Arguments, name: string, fallback?: string): string {
  const value = args.options.get(name) ?? fallback;
  if (value === undefined) {
    fail('INVALID_ARGUMENT', '缺少参数 --' + name);
  }
  args.options.delete(name);
  return value;
}

function numberArg(args: Arguments, name: string): number {
  const value = take(args, name);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    fail('INVALID_ARGUMENT', '--' + name + ' 必须是正整数');
  }
  return number;
}

function checked<T>(args: Arguments, operation: () => T): T {
  if (args.options.size) {
    fail('INVALID_ARGUMENT', '未知参数: ' + [...args.options.keys()].join(', '));
  }
  return operation();
}

function help(): string {
  return [
    'market-lingo 多语种商品文案校对',
    '通用参数: --corpus samples --state work/state.json',
    'analyze --input 样例或文案 JSON',
    'create --id 编号 --input 文案 JSON',
    'show --id 编号',
    'revise --id 编号 --version 当前版本 --input 文案 JSON',
    'review --id 编号 --version 当前版本 --fingerprint 报告指纹',
    'accept-warning --id 编号 --version 当前版本 --fingerprint 报告指纹 --finding 问题编号 --reviewer 姓名 --reason 理由',
    'publish --id 编号 --version 当前版本 --fingerprint 报告指纹 --reviewer 姓名',
    'published --id 编号 [--version 历史版本]',
    'compare --id 编号 --from 旧版本 --to 新版本',
    'group-create --id 发布组编号 --members 成员 JSON（含 documentId 与 language 的数组）',
    'group-show --id 发布组编号',
    'group-update --id 发布组编号 --version 当前组版次 --members 成员 JSON',
    'group-review --id 发布组编号 --version 当前组版次 --fingerprint 组核验指纹',
    'group-accept-warning --id 发布组编号 --version 当前组版次 --fingerprint 组核验指纹 --finding 问题编号 --reviewer 姓名 --reason 理由',
    'group-publish --id 发布组编号 --version 当前组版次 --fingerprint 组核验指纹 --reviewer 姓名',
    'group-published --id 发布组编号 [--version 历史组版次]',
    'groups',
    'group-export [--product 商品编号] [--format json|csv]',
    'audit [--id 编号]',
    'inventory',
    'export [--product 商品编号] [--format json|csv]',
    'recover-lock',
    'demo',
  ].join('\n');
}

function parseMembers(raw: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    fail('INVALID_ARGUMENT', '--members 必须是 JSON 数组');
  }
  const rows = asArray(value, '发布组成员');
  return {
    members: rows.map(item => {
      const record = asRecord(item, '发布组成员');
      return {
        documentId: asId(record.documentId, '成员文案编号'),
        language: asLanguage(record.language, '成员语言'),
      };
    }),
  };
}

function demo(corpus: string): object {
  const root = mkdtempSync(join(tmpdir(), 'market-lingo-'));
  try {
    const analyzer = loadAnalyzer(corpus);
    const statePath = join(root, 'state.json');
    const service = new Workflow(new Store(statePath), analyzer);
    const broken = parseCaption(read(join(corpus, 'incorrect.json')));
    const corrected = parseCaption(read(join(corpus, 'correct.json')));
    const created = service.create('sample', broken);
    const bad = created.revision.report.findings;
    assert.ok(bad.some(finding => finding.code === 'quantity-changed'));
    assert.ok(bad.some(finding => finding.code === 'missing-term'));
    service.requestReview('sample', 1, created.revision.report.fingerprint);
    assert.throws(
      () => service.publish('sample', {
        version: 1,
        fingerprint: created.revision.report.fingerprint,
        reviewer: '示例复核人',
      }),
      (error: unknown) => error instanceof DomainError && error.code === 'UNRESOLVED_FINDINGS',
    );
    const current = service.revise('sample', 1, corrected);
    const fingerprint = current.revision.report.fingerprint;
    service.requestReview('sample', 2, fingerprint);
    for (const finding of current.revision.report.findings) {
      assert.equal(finding.severity, 'warning');
      service.acceptWarning('sample', {
        version: 2,
        fingerprint,
        findingId: finding.id,
        reviewer: '示例复核人',
        reason: '已核对译文与商品语义',
      });
    }
    const publication = service.publish('sample', {
      version: 2,
      fingerprint,
      reviewer: '示例复核人',
    });

    // 同底稿发布组：英文与西班牙文共享同一中文原文版次。
    const groupGlossary = parseGlossary(read(join(corpus, 'glossary.json')));
    const groupCatalog = parseCatalog(read(join(corpus, 'catalog.json')), groupGlossary);
    const groups = new GroupWorkflow(new Store(statePath),
      new GroupSemantics(groupGlossary, groupCatalog));
    const spanishExtra = parseCaption(read(join(corpus, 'extra-es.json')));
    const spanishClean = parseCaption(read(join(corpus, 'correct-es.json')));
    const spanishDraft = service.create('sample-es', spanishExtra);
    service.requestReview('sample-es', 1, spanishDraft.revision.report.fingerprint);
    const members = [
      { documentId: 'sample', language: 'en' },
      { documentId: 'sample-es', language: 'es' },
    ];
    const draftGroup = groups.create('launch-group', { members });
    const extraCommitment = draftGroup.revision.report.findings
      .find(item => item.code === 'group-extra-commitment' && item.language === 'es');
    assert.ok(extraCommitment, '西语额外承诺必须在组层面被拦截');
    assert.equal(extraCommitment.severity, 'blocking');
    groups.requestReview('launch-group', 1, draftGroup.revision.report.fingerprint);
    assert.throws(
      () => groups.publish('launch-group', {
        version: 1,
        fingerprint: draftGroup.revision.report.fingerprint,
        reviewer: '示例复核人',
      }),
      (error: unknown) => error instanceof DomainError
        && error.code === 'UNRESOLVED_GROUP_FINDINGS',
    );

    // 修订西语文案去掉额外承诺，重新组版。
    const revisedEs = service.revise('sample-es', 1, spanishClean);
    service.requestReview('sample-es', 2, revisedEs.revision.report.fingerprint);
    for (const finding of revisedEs.revision.report.findings) {
      assert.equal(finding.severity, 'warning');
      service.acceptWarning('sample-es', {
        version: 2,
        fingerprint: revisedEs.revision.report.fingerprint,
        findingId: finding.id,
        reviewer: '示例复核人',
        reason: '已核对西语单位等值表达',
      });
    }
    const secondGroup = groups.update('launch-group', 1, { members });
    assert.equal(secondGroup.status, 'assembling');
    assert.equal(secondGroup.history.length, 1);
    const unitEquivalent = secondGroup.revision.report.findings
      .filter(item => item.code.startsWith('group-quantity'));
    assert.deepEqual(unitEquivalent, [], '12 pares 与 24 pieces 规范数量一致，不构成冲突');
    const groupFp = secondGroup.revision.report.fingerprint;
    groups.requestReview('launch-group', 2, groupFp);
    for (const finding of secondGroup.revision.report.findings) {
      assert.equal(finding.severity, 'warning');
      groups.acceptWarning('launch-group', {
        version: 2,
        fingerprint: groupFp,
        findingId: finding.id,
        reviewer: '示例复核人',
        reason: '组内句段拆合差异已人工确认',
      });
    }
    const groupPublication = groups.publish('launch-group', {
      version: 2,
      fingerprint: groupFp,
      reviewer: '示例复核人',
    });
    assert.deepEqual(groupPublication.entries.map(entry => entry.language).sort(),
      ['en', 'es']);

    // 重启后组快照、单语言历史和导出都可回读。
    const freshGlossary = parseGlossary(read(join(corpus, 'glossary.json')));
    const freshCatalog = parseCatalog(read(join(corpus, 'catalog.json')), freshGlossary);
    const restored = new Workflow(new Store(statePath),
      new Analyzer(freshGlossary, freshCatalog));
    const reopened = new GroupWorkflow(new Store(statePath),
      new GroupSemantics(freshGlossary, freshCatalog));
    assert.deepEqual(reopened.published('launch-group'), groupPublication);
    assert.deepEqual(restored.published('sample'), publication);
    assert.equal(restored.get('sample-es').status, 'published');
    const groupRows = groupPublicationIndex(reopened.list());
    assert.equal(groupRows.length, 2);
    const groupCsv = exportGroupPublications(groupRows);
    assert.ok(groupCsv.includes(spanishClean.targetText));
    assert.ok(groupCsv.includes(corrected.targetText));

    // 旧组发布快照在部分译文修订后仍可查询，不会拼接两个组版次。
    const nextSource = {
      ...corrected,
      sourceText: '长度20厘米。冬季棉袜子，12双。',
      targetText: 'Length 200 mm. Winter cotton socks, 24 pieces.',
    };
    restored.revise('sample', 2, nextSource);
    assert.throws(
      () => reopened.update('launch-group', 2, { members }),
      (error: unknown) => error instanceof DomainError
        && error.code === 'GROUP_SOURCE_MISMATCH',
    );
    assert.deepEqual(reopened.published('launch-group', 2).entries,
      groupPublication.entries, '旧组发布快照保持原样');
    const nextEs: typeof spanishClean = {
      ...spanishClean,
      sourceText: nextSource.sourceText,
      targetText: 'Longitud 200 mm. Calcetines de algodón de invierno, 12 pares.',
    };
    restored.revise('sample-es', 2, nextEs);
    const relaunched = reopened.update('launch-group', 2, { members });
    assert.equal(relaunched.revision.version, 3);
    assert.equal(relaunched.revision.sourceDigest,
      reopened.get('launch-group').revision.sourceDigest);

    const comparison = restored.compare('sample', 1, 2);
    const csv = exportPublications(publicationIndex(restored.list()));
    assert.ok(csv.includes(corrected.targetText));
    return {
      blockedBeforeCorrection: bad.map(item => item.code),
      published: publication,
      historicalVersion: comparison.before.version,
      removedFindings: comparison.removed.map(item => item.code),
      export: csv,
      restoredInventory: inventory(restored.list()),
      groupBlockedFindings: draftGroup.revision.report.findings
        .filter(item => item.severity === 'blocking').map(item => item.code),
      groupPublication,
      groupExport: groupCsv,
      relaunchedGroupVersion: relaunched.revision.version,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function run(raw: string[]): unknown {
  const args = parseArgs(raw);
  if (args.command === 'help') {
    return checked(args, help);
  }
  const corpus = take(args, 'corpus', 'samples');
  const state = take(args, 'state', 'work/state.json');
  if (args.command === 'demo') {
    return checked(args, () => demo(corpus));
  }
  const analyzer = loadAnalyzer(corpus);
  if (args.command === 'analyze') {
    const input = take(args, 'input');
    return checked(args, () => analyzer.analyze(parseCaption(read(input))));
  }
  const store = new Store(state);
  const workflow = new Workflow(store, analyzer);
  const groupWorkflow = new GroupWorkflow(store,
    new GroupSemantics(analyzer.glossary, analyzer.catalogEntries));
  switch (args.command) {
    case 'create': {
      const id = take(args, 'id');
      const input = take(args, 'input');
      return checked(args, () => reviewView(workflow.create(id, read(input))));
    }
    case 'show': {
      const id = take(args, 'id');
      return checked(args, () => reviewView(workflow.get(id)));
    }
    case 'revise': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const input = take(args, 'input');
      return checked(args, () => reviewView(workflow.revise(id, version, read(input))));
    }
    case 'review': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      return checked(args, () => reviewView(workflow.requestReview(id, version, fingerprint)));
    }
    case 'accept-warning': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const findingId = take(args, 'finding');
      const reviewer = take(args, 'reviewer');
      const reason = take(args, 'reason');
      return checked(args, () => reviewView(workflow.acceptWarning(id, {
        version, fingerprint, findingId, reviewer, reason,
      })));
    }
    case 'publish': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const reviewer = take(args, 'reviewer');
      return checked(args, () => workflow.publish(id, { version, fingerprint, reviewer }));
    }
    case 'published': {
      const id = take(args, 'id');
      const version = args.options.has('version') ? numberArg(args, 'version') : undefined;
      return checked(args, () => workflow.published(id, version));
    }
    case 'compare': {
      const id = take(args, 'id');
      const before = numberArg(args, 'from');
      const after = numberArg(args, 'to');
      return checked(args, () => workflow.compare(id, before, after));
    }
    case 'group-create': {
      const id = take(args, 'id');
      const members = parseMembers(take(args, 'members'));
      return checked(args, () =>
        groupView(groupWorkflow.create(id, members), workflow.list()));
    }
    case 'group-show': {
      const id = take(args, 'id');
      return checked(args, () => groupView(groupWorkflow.get(id), workflow.list()));
    }
    case 'group-update': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const members = parseMembers(take(args, 'members'));
      return checked(args, () =>
        groupView(groupWorkflow.update(id, version, members), workflow.list()));
    }
    case 'group-review': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      return checked(args, () =>
        groupView(groupWorkflow.requestReview(id, version, fingerprint), workflow.list()));
    }
    case 'group-accept-warning': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const findingId = take(args, 'finding');
      const reviewer = take(args, 'reviewer');
      const reason = take(args, 'reason');
      return checked(args, () => groupView(groupWorkflow.acceptWarning(id, {
        version, fingerprint, findingId, reviewer, reason,
      }), workflow.list()));
    }
    case 'group-publish': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const reviewer = take(args, 'reviewer');
      return checked(args, () =>
        groupWorkflow.publish(id, { version, fingerprint, reviewer }));
    }
    case 'group-published': {
      const id = take(args, 'id');
      const version = args.options.has('version') ? numberArg(args, 'version') : undefined;
      return checked(args, () => groupWorkflow.published(id, version));
    }
    case 'groups':
      return checked(args, () => groupWorkflow.list()
        .map(group => groupView(group, workflow.list())));
    case 'group-export': {
      const product = take(args, 'product', '');
      const format = take(args, 'format', 'json');
      return checked(args, () => {
        const rows = groupPublicationIndex(groupWorkflow.list(), product || undefined);
        if (format === 'json') {
          return rows;
        }
        if (format === 'csv') {
          return exportGroupPublications(rows);
        }
        fail('INVALID_ARGUMENT', '导出格式必须为 JSON 或 CSV');
      });
    }
    case 'audit': {
      const id = take(args, 'id', '');
      return checked(args, () => store.audit(id || undefined));
    }
    case 'inventory':
      return checked(args, () => inventory(workflow.list()));
    case 'export': {
      const product = take(args, 'product', '');
      const format = take(args, 'format', 'json');
      return checked(args, () => {
        const rows = publicationIndex(workflow.list(), product || undefined);
        if (format === 'json') {
          return rows;
        }
        if (format === 'csv') {
          return exportPublications(rows);
        }
        fail('INVALID_ARGUMENT', '导出格式必须为 JSON 或 CSV');
      });
    }
    case 'recover-lock':
      return checked(args, () => ({ recovered: store.recoverLock() }));
    default:
      fail('INVALID_COMMAND', '未知命令: ' + args.command);
  }
}

try {
  const output = run(process.argv.slice(2));
  console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));
} catch (error) {
  if (error instanceof DomainError) {
    console.error(error.code + ': ' + error.message);
    if (error.detail !== undefined) {
      console.error(JSON.stringify(error.detail, null, 2));
    }
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 1;
}
