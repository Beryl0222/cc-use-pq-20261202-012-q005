import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Analyzer } from '../src/analyzer.js';
import { parseCaption, parseGlossary, parseCatalog } from '../src/glossary.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { GroupWorkflow, summarizeGroup } from '../src/group-workflow.js';
import { GroupSemantics } from '../src/group-semantics.js';
import { groupView, groupPublicationIndex, exportGroupPublications } from '../src/review-view.js';
import { DomainError } from '../src/model.js';
import { digest } from '../src/signature.js';
import type { Caption, Glossary } from '../src/model.js';

function sample(name: string): any {
  return JSON.parse(readFileSync('samples/' + name + '.json', 'utf8'));
}

const glossary = parseGlossary(sample('glossary'));
const catalog = parseCatalog(sample('catalog'), glossary);
const analyzer = new Analyzer(glossary, catalog);
const time = '2026-12-03T09:00:00.000Z';

interface Harness {
  store: Store;
  workflow: Workflow;
  groups: GroupWorkflow;
  path: string;
  engine: Analyzer;
}

function setup(t: TestContext, engine: Analyzer = analyzer): Harness {
  const path = mkdtempSync(join(tmpdir(), 'market-lingo-group-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const store = new Store(join(path, 'state.json'));
  return {
    store,
    path: store.path,
    engine,
    workflow: new Workflow(store, engine, () => time),
    groups: new GroupWorkflow(store,
      new GroupSemantics(engine.glossary, engine.catalogEntries), () => time),
  };
}

function caption(targetLanguage: 'en' | 'es', targetText: string,
                sourceText = '冬季棉袜子，12双。长度20厘米。'): Caption {
  return {
    productId: 'sock-winter',
    sourceLanguage: 'zh',
    sourceText,
    targetLanguage,
    targetText,
  };
}

const cleanEn = caption('en', 'Winter cotton socks, 24 pieces. Length 200 mm.');
const cleanEs = caption('es',
  'Calcetines de algodón de invierno, 12 pares. Longitud 200 mm.');

function createReadyDoc(h: Harness, id: string, value: Caption) {
  const doc = h.workflow.create(id, value);
  const { version, report } = doc.revision;
  const hasBlocking = report.findings.some(f => f.severity === 'blocking');
  if (!hasBlocking) {
    h.workflow.requestReview(id, version, report.fingerprint);
    for (const finding of report.findings) {
      h.workflow.acceptWarning(id, {
        version, fingerprint: report.fingerprint, findingId: finding.id,
        reviewer: '测试复核人', reason: '确认语义一致',
      });
    }
  }
  return h.workflow.get(id);
}

// 组发布要求每个成员完成自身单语复核：有阻断项的文案先修订干净。
function createReviewedDoc(h: Harness, id: string, value: Caption) {
  const doc = h.workflow.create(id, value);
  const { version, report } = doc.revision;
  if (report.findings.some(f => f.severity === 'blocking')) {
    return { doc, ready: false as const };
  }
  h.workflow.requestReview(id, version, report.fingerprint);
  for (const finding of report.findings) {
    h.workflow.acceptWarning(id, {
      version, fingerprint: report.fingerprint, findingId: finding.id,
      reviewer: '测试复核人', reason: '确认语义一致',
    });
  }
  return { doc: h.workflow.get(id), ready: true as const };
}

function createGroup(h: Harness, id = 'team', en = cleanEn, es = cleanEs) {
  createReadyDoc(h, id + '-en', en);
  createReadyDoc(h, id + '-es', es);
  return h.groups.create(id, {
    members: [
      { documentId: id + '-en', language: 'en' },
      { documentId: id + '-es', language: 'es' },
    ],
  });
}

function publishGroup(h: Harness, id: string, version: number, fp: string) {
  h.groups.requestReview(id, version, fp);
  const revision = h.groups.get(id).revision;
  for (const finding of revision.report.findings) {
    assert.equal(finding.severity, 'warning');
    h.groups.acceptWarning(id, {
      version, fingerprint: fp, findingId: finding.id,
      reviewer: '测试复核人', reason: '组内拆句差异已确认',
    });
  }
  return h.groups.publish(id, {
    version, fingerprint: fp, reviewer: '测试复核人',
  });
}

test('同组不同单位与词形不产生冲突，组视图按语言展示共同承诺', t => {
  const h = setup(t);
  const group = createGroup(h);
  const view = groupView(group, h.workflow.list());
  assert.equal(view.summary.ready, true);
  assert.deepEqual(view.members.map(m => m.language), ['en', 'es']);
  assert.equal(view.findings.filter(f => f.finding.code.startsWith('group-quantity')).length, 0);
  const weak = view.findings.filter(f => f.finding.code === 'group-missing-commitment');
  assert.ok(weak.every(f => f.finding.severity === 'warning') || weak.length === 0);
  assert.equal(group.revision.members[0].sourceDigest, group.revision.members[1].sourceDigest);
});

test('一份译文新增原文没有的承诺时组层面阻断，且不影响另一份已通过语言', t => {
  const h = setup(t);
  const extraEs = caption('es',
    'Calcetines de algodón de invierno, 12 pares. En caja de regalo. Longitud 200 mm.');
  createReadyDoc(h, 'team-en', cleanEn);
  h.workflow.create('team-es', extraEs);
  const group = h.groups.create('team', {
    members: [
      { documentId: 'team-en', language: 'en' },
      { documentId: 'team-es', language: 'es' },
    ],
  });
  const finding = group.revision.report.findings.find(
    f => f.code === 'group-extra-commitment' && f.language === 'es'
      && f.related.includes('gift-box'));
  assert.ok(finding);
  assert.equal(finding.severity, 'blocking');
  const enFindings = group.revision.report.findings.filter(f => f.language === 'en');
  assert.equal(enFindings.some(f => f.severity === 'blocking'), false,
    '英文报告本身无变化，不应被误判为冲突');
  assert.equal(summarizeGroup(group.revision).ready, false);
});

test('重复数量按出现次数配对，单语言缺一个承诺不会因另一份正确而放行', t => {
  const h = setup(t);
  const source = '棉袜子2双，另备2双替换。长度20厘米。';
  const en = caption('en', 'Cotton socks 2 pairs and another 2 pairs to swap. Length 20 cm.', source);
  const es = caption('es',
    'Calcetines 2 pares y otro par de repuesto. Longitud 20 cm.', source);
  h.workflow.create('repeat-en', en);
  h.workflow.create('repeat-es', es);
  const group = h.groups.create('repeat', {
    members: [
      { documentId: 'repeat-en', language: 'en' },
      { documentId: 'repeat-es', language: 'es' },
    ],
  });
  const missing = group.revision.report.findings.filter(
    f => f.code === 'group-quantity-missing' && f.language === 'es');
  assert.equal(missing.length, 1, '西语只表达一次双数量，必须报缺失而非与英文两份正确配对');
  const conflict = group.revision.report.findings.filter(
    f => f.code === 'group-quantity-conflict');
  assert.equal(conflict.length, 0);
  assert.equal(summarizeGroup(group.revision).ready, false);
});

test('同组数量矛盾按规范值识别，等值单位不算矛盾', t => {
  const h = setup(t);
  const wrongEn = caption('en', 'Winter cotton socks, 12 pieces. Length 200 mm.');
  h.workflow.create('qty-en', wrongEn);
  createReadyDoc(h, 'qty-es', cleanEs);
  const group = h.groups.create('qty', {
    members: [
      { documentId: 'qty-en', language: 'en' },
      { documentId: 'qty-es', language: 'es' },
    ],
  });
  const conflict = group.revision.report.findings.find(
    f => f.code === 'group-quantity-conflict' && f.language === 'en');
  assert.ok(conflict);
  assert.deepEqual(conflict.related, ['count']);
});

test('重复术语歧义在某语言仍有歧义时阻断整组，不能因其他语言已通过而一致', t => {
  const ambiguousGlossary: Glossary = structuredClone(glossary);
  ambiguousGlossary.version = '2026-12-amb';
  ambiguousGlossary.concepts.find(c => c.id === 'wool')!.phrases.push(
    { language: 'en', text: 'cotton' });
  const engine = new Analyzer(ambiguousGlossary,
    parseCatalog(sample('catalog'), ambiguousGlossary));
  const h = setup(t, engine);
  h.workflow.create('amb-en', cleanEn);
  createReadyDoc(h, 'amb-es', cleanEs);
  const group = h.groups.create('amb', {
    members: [
      { documentId: 'amb-en', language: 'en' },
      { documentId: 'amb-es', language: 'es' },
    ],
  });
  const ambiguity = group.revision.report.findings.find(
    f => f.code === 'group-ambiguous-term' && f.language === 'en');
  assert.ok(ambiguity, '英文 cotton 同时指向两个概念，组核验必须保留歧义');
  assert.equal(ambiguity.severity, 'blocking');
  assert.equal(summarizeGroup(group.revision).ready, false);
  const enReport = h.workflow.get('amb-en').revision.report;
  assert.ok(enReport.findings.some(f => f.code === 'ambiguous-term'));
});

test('术语歧义进入组报告后只能修改文案，不能人工接受阻断项', t => {
  const ambiguousGlossary: Glossary = structuredClone(glossary);
  ambiguousGlossary.version = '2026-12-amb2';
  ambiguousGlossary.concepts.find(c => c.id === 'wool')!.phrases.push(
    { language: 'es', text: 'algodón' });
  const engine = new Analyzer(ambiguousGlossary,
    parseCatalog(sample('catalog'), ambiguousGlossary));
  const h = setup(t, engine);
  h.workflow.create('amb2-en', cleanEn);
  h.workflow.create('amb2-es', cleanEs);
  const group = h.groups.create('amb2', {
    members: [
      { documentId: 'amb2-en', language: 'en' },
      { documentId: 'amb2-es', language: 'es' },
    ],
  });
  const ambiguity = group.revision.report.findings.find(
    f => f.code === 'group-ambiguous-term');
  assert.ok(ambiguity);
  assert.equal(ambiguity.severity, 'blocking');
  h.groups.requestReview('amb2', 1, group.revision.report.fingerprint);
  assert.throws(() => h.groups.acceptWarning('amb2', {
    version: 1,
    fingerprint: group.revision.report.fingerprint,
    findingId: ambiguity.id,
    reviewer: '复核人',
    reason: '试图接受歧义',
  }), /阻断问题必须修正/);
});

test('组创建校验商品、原文版次、语言集合与重复成员', t => {
  const h = setup(t);
  createReadyDoc(h, 'v-en', cleanEn);
  createReadyDoc(h, 'v-es', cleanEs);
  const scarf = parseCaption(sample('scarf'));
  h.workflow.create('v-other', scarf);
  assert.throws(() => h.groups.create('bad1', {
    members: [
      { documentId: 'v-en', language: 'en' },
      { documentId: 'v-other', language: 'es' },
    ],
  }), /同一商品/);
  assert.throws(() => h.groups.create('bad2', {
    members: [
      { documentId: 'v-en', language: 'en' },
      { documentId: 'v-es', language: 'en' },
    ],
  }), /语言不能重复/);
  const drifted = caption('es', cleanEs.targetText,
    '冬季棉袜子，6双。长度20厘米。');
  h.workflow.create('v-drift', drifted);
  assert.throws(() => h.groups.create('bad3', {
    members: [
      { documentId: 'v-en', language: 'en' },
      { documentId: 'v-drift', language: 'es' },
    ],
  }), /同一原文版次/);
  h.groups.create('ok', {
    members: [
      { documentId: 'v-en', language: 'en' },
      { documentId: 'v-es', language: 'es' },
    ],
  });
  assert.throws(() => h.groups.create('again', {
    members: [{ documentId: 'v-en', language: 'en' }],
  }), /已经属于另一个发布组/);
});

test('部分译文修订时旧发布组继续可查，禁止拼接两个组版次', t => {
  const h = setup(t);
  const group = createGroup(h);
  const fp = group.revision.report.fingerprint;
  const publication = publishGroup(h, 'team', 1, fp);
  const nextEn = caption('en', 'Winter cotton socks, 12 pieces. Length 200 mm.',
    '冬季棉袜子，6双。长度20厘米。');
  h.workflow.revise('team-en', 1, nextEn);
  assert.throws(() => h.groups.update('team', 1, {
    members: [
      { documentId: 'team-en', language: 'en' },
      { documentId: 'team-es', language: 'es' },
    ],
  }), /同一原文版次/);
  assert.deepEqual(h.groups.published('team'), publication);
  assert.equal(h.groups.get('team').status, 'published');
});

test('两份译文同步到新底稿后形成新组版次并再次整组发布', t => {
  const h = setup(t);
  createGroup(h);
  publishGroup(h, 'team', 1, h.groups.get('team').revision.report.fingerprint);
  const newSource = '长度20厘米。冬季棉袜子，12双。';
  const newEn = caption('en', 'Length 200 mm. Winter cotton socks, 24 pieces.', newSource);
  const newEs = caption('es',
    'Longitud 200 mm. Calcetines de algodón de invierno, 12 pares.', newSource);
  const enRev = h.workflow.revise('team-en', 1, newEn);
  const esRev = h.workflow.revise('team-es', 1, newEs);
  assert.equal(enRev.revision.version, 2);
  assert.equal(esRev.revision.version, 2);
  for (const [id, rev] of [['team-en', enRev], ['team-es', esRev]] as const) {
    h.workflow.requestReview(id, 2, rev.revision.report.fingerprint);
    for (const finding of rev.revision.report.findings) {
      assert.equal(finding.severity, 'warning');
      h.workflow.acceptWarning(id, {
        version: 2,
        fingerprint: rev.revision.report.fingerprint,
        findingId: finding.id,
        reviewer: '测试复核人',
        reason: '新底稿语义已核对',
      });
    }
  }
  const group = h.groups.update('team', 1, {
    members: [
      { documentId: 'team-en', language: 'en' },
      { documentId: 'team-es', language: 'es' },
    ],
  });
  assert.equal(group.revision.version, 2);
  assert.equal(group.history.length, 1);
  assert.equal(group.status, 'assembling');
  const second = publishGroup(h, 'team', 2, group.revision.report.fingerprint);
  assert.deepEqual(second.entries.map(e => e.documentVersion), [2, 2]);
  assert.deepEqual(h.groups.published('team', 1).entries.map(e => e.language), ['en', 'es']);
  assert.equal(h.groups.published('team', 2).groupVersion, 2);
});

test('整组发布在单次操作内原子生效，逐语言写入发布记录', t => {
  const h = setup(t);
  const group = createGroup(h);
  const publication = publishGroup(h, 'team', 1, group.revision.report.fingerprint);
  for (const entry of publication.entries) {
    const doc = h.workflow.get(entry.documentId);
    assert.equal(doc.status, 'published');
    assert.equal(doc.publications.at(-1)?.version, entry.documentVersion);
    assert.equal(doc.publications.at(-1)?.reportFingerprint, entry.reportFingerprint);
  }
  const rows = groupPublicationIndex(h.groups.list());
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => r.language).sort(), ['en', 'es']);
  const csv = exportGroupPublications(rows);
  assert.ok(csv.includes(cleanEn.targetText));
  assert.ok(csv.includes(cleanEs.targetText));
});

test('提交整组时词表变更返回涉及语言和必要复核范围', t => {
  const h = setup(t);
  const group = createGroup(h);
  h.groups.requestReview('team', 1, group.revision.report.fingerprint);
  const nextGlossary: Glossary = structuredClone(glossary);
  nextGlossary.version = '2026-12-c';
  const nextEngine = new Analyzer(nextGlossary,
    parseCatalog(sample('catalog'), nextGlossary));
  const drifted = new GroupWorkflow(h.store,
    new GroupSemantics(nextGlossary, nextEngine.catalogEntries), () => time);
  let caught: DomainError | undefined;
  try {
    drifted.publish('team', {
      version: 1,
      fingerprint: group.revision.report.fingerprint,
      reviewer: '复核人',
    });
  } catch (error) {
    caught = error as DomainError;
  }
  assert.ok(caught);
  assert.equal(caught.code, 'GROUP_PUBLISH_DRIFT');
  const detail = caught.detail as {
    affectedLanguages: { language: string; reasons: string[]; recheckScope: string[] }[];
  };
  assert.deepEqual(detail.affectedLanguages.map(x => x.language).sort(), ['en', 'es']);
  assert.ok(detail.affectedLanguages.every(x =>
    x.reasons.includes('词表或商品约束已变更')));
  assert.ok(detail.affectedLanguages.every(x =>
    x.recheckScope.includes('术语承诺')));
  assert.equal(h.groups.get('team').status, 'in-review', '漂移时不得改动原组状态');
});

test('成员仍在编辑或已换版时整组发布按语言给出复核范围', t => {
  const h = setup(t);
  const group = createGroup(h);
  h.groups.requestReview('team', 1, group.revision.report.fingerprint);
  h.workflow.revise('team-es', 1, cleanEs);
  let caught: DomainError | undefined;
  try {
    h.groups.publish('team', {
      version: 1,
      fingerprint: group.revision.report.fingerprint,
      reviewer: '复核人',
    });
  } catch (error) {
    caught = error as DomainError;
  }
  assert.ok(caught);
  assert.equal(caught.code, 'GROUP_PUBLISH_DRIFT');
  const affected = (caught.detail as {
    affectedLanguages: { language: string }[];
  }).affectedLanguages;
  assert.deepEqual(affected.map(x => x.language), ['es']);
});

test('发布后重启进程，组快照、组版历史与单语言历史均可回读', t => {
  const h = setup(t);
  createGroup(h);
  const publication = publishGroup(h, 'team', 1,
    h.groups.get('team').revision.report.fingerprint);
  const reopenedGroups = new GroupWorkflow(new Store(h.path),
    new GroupSemantics(glossary, catalog), () => time);
  const reopenedDocs = new Workflow(new Store(h.path), analyzer, () => time);
  assert.deepEqual(reopenedGroups.published('team'), publication);
  assert.equal(reopenedGroups.get('team').revision.version, 1);
  assert.equal(reopenedDocs.get('team-en').publications.length, 1);
  assert.equal(reopenedDocs.published('team-es').text, cleanEs.targetText);
  const view = groupView(reopenedGroups.get('team'), reopenedDocs.list());
  assert.equal(view.members.length, 2);
  assert.equal(view.summary.ready, true);
});

test('组级状态机拒绝越级操作，过时版次与指纹被拒绝', t => {
  const h = setup(t);
  const group = createGroup(h);
  const fp = group.revision.report.fingerprint;
  assert.throws(() => h.groups.publish('team', {
    version: 1, fingerprint: fp, reviewer: '复核人',
  }), /组复核中/);
  assert.throws(() => h.groups.requestReview('team', 1, 'wrong-fp'), /核验报告已经变化/);
  h.groups.requestReview('team', 1, fp);
  assert.throws(() => h.groups.requestReview('team', 1, fp), /组版中/);
  const next = h.groups.update('team', 1, {
    members: [
      { documentId: 'team-en', language: 'en' },
      { documentId: 'team-es', language: 'es' },
    ],
  });
  assert.throws(() => h.groups.requestReview('team', 1, fp), /已经更新/);
  assert.equal(next.revision.version, 2);
});

test('组审计流水带组类型并与单文案流水统一编号', t => {
  const h = setup(t);
  createGroup(h);
  const events = h.store.audit();
  const groupEvents = events.filter(e => e.kind === 'group');
  assert.equal(groupEvents[0].action, 'group-create');
  assert.equal(events.length, new Set(events.map(e => e.sequence)).size);
  assert.deepEqual(h.store.audit('team').map(e => e.action), ['group-create']);
});

test('篡改组成员版次引用后状态摘要校验失败', t => {
  const h = setup(t);
  createGroup(h);
  publishGroup(h, 'team', 1, h.groups.get('team').revision.report.fingerprint);
  const raw = JSON.parse(readFileSync(h.path, 'utf8'));
  raw.payload.state.groups[0].revision.members[0].version = 99;
  raw.checksum = digest(raw.payload);
  writeFileSync(h.path, JSON.stringify(raw));
  assert.throws(() => h.store.read(), /文案历史版次不一致/);
});

test('组级核验指纹与核验内容不符时拒绝加载', t => {
  const h = setup(t);
  createGroup(h);
  const raw = JSON.parse(readFileSync(h.path, 'utf8'));
  raw.payload.state.groups[0].revision.report.glossaryVersion = 'tampered';
  raw.checksum = digest(raw.payload);
  writeFileSync(h.path, JSON.stringify(raw));
  assert.throws(() => h.store.read(), /组级语义核验摘要/);
});

test('单份文案的历史查询、导出与库存能力在引入发布组后保持不变', t => {
  const h = setup(t);
  createGroup(h);
  publishGroup(h, 'team', 1, h.groups.get('team').revision.report.fingerprint);
  const doc = h.workflow.get('team-en');
  assert.equal(doc.history.length, 0);
  assert.equal(doc.revision.version, 1);
  assert.equal(h.workflow.published('team-en').text, cleanEn.targetText);
  const rows = groupPublicationIndex(h.groups.list(), 'silk-scarf');
  assert.deepEqual(rows, []);
});
