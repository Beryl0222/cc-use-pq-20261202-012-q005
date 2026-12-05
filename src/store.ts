import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  type AuditEntry, type CaptionDocument, type CaptionGroup, type State,
  type DraftRevision, type GroupRevision, fail,
} from './model.js';
import { digest } from './signature.js';

interface Journal {
  state: State;
  events: AuditEntry[];
}

interface Envelope {
  payload: Journal;
  checksum: string;
}

interface LockOwner {
  pid: number;
  token: string;
  createdAt: string;
}

export interface Mutation<T> {
  output: T;
  action: string;
  documentId: string;
  version: number;
  time: string;
  kind?: 'document' | 'group';
}

function empty(): Journal {
  return {
    state: { schemaVersion: 1, sequence: 0, documents: [], groups: [] },
    events: [],
  };
}

function errno(error: unknown): string {
  return (error as NodeJS.ErrnoException).code || '';
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (errno(error)) {
      throw error;
    }
    fail('CORRUPT_STATE', '持久化文件不是有效 JSON: ' + path);
  }
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function assertRevision(revision: DraftRevision): void {
  if (!revision || !isInteger(revision.version) || revision.version === 0 ||
    !revision.caption || !revision.report || !Array.isArray(revision.decisions) ||
    typeof revision.report.fingerprint !== 'string' || !Array.isArray(revision.report.findings)) {
    fail('CORRUPT_STATE', '保存的文案版本结构无效');
  }
  const findings = new Set(revision.report.findings.map(finding => finding.id));
  const decisions = new Set<string>();
  for (const decision of revision.decisions) {
    if (!findings.has(decision.findingId) || decisions.has(decision.findingId)) {
      fail('CORRUPT_STATE', '复核记录未对应唯一问题');
    }
    decisions.add(decision.findingId);
  }
}

function assertDocument(doc: CaptionDocument): void {
  if (!doc || typeof doc.id !== 'string' || !Array.isArray(doc.history) ||
      !Array.isArray(doc.publications) || !['editing', 'review', 'published'].includes(doc.status)) {
    fail('CORRUPT_STATE', '文案记录结构无效');
  }
  const versions = [...doc.history, doc.revision];
  for (const [i, version] of versions.entries()) {
    assertRevision(version);
    if (version.version !== i + 1) {
      fail('CORRUPT_STATE', '保存的文案版本不连续');
    }
  }
  let previous = 0;
  for (const published of doc.publications) {
    const version = versions[published.version - 1];
    if (!version || published.version <= previous || published.documentId !== doc.id ||
        published.reportFingerprint !== version.report.fingerprint ||
        published.text !== version.caption.targetText ||
        published.language !== version.caption.targetLanguage ||
        published.productId !== version.caption.productId) {
      fail('CORRUPT_STATE', '已发布记录与历史文案版本不一致');
    }
    previous = published.version;
  }
  if (doc.status === 'published' && previous !== doc.revision.version) {
    fail('CORRUPT_STATE', '当前已发布状态缺少对应发布记录');
  }
}

function assertGroupRevision(revision: GroupRevision, documentIds: Map<string, CaptionDocument>): void {
  if (!revision || !isInteger(revision.version) || revision.version === 0 ||
      !revision.report || typeof revision.report.fingerprint !== 'string' ||
      !Array.isArray(revision.report.findings) || !Array.isArray(revision.members) ||
      !Array.isArray(revision.decisions) || typeof revision.sourceDigest !== 'string') {
    fail('CORRUPT_STATE', '保存的发布组版次结构无效');
  }
  if (revision.report.fingerprint !== digest({
    sourceDigest: revision.report.sourceDigest,
    sourceLanguage: revision.report.sourceLanguage,
    glossaryVersion: revision.report.glossaryVersion,
    members: revision.report.members,
    findings: revision.report.findings,
  })) {
    fail('CORRUPT_STATE', '组级语义核验摘要与核验内容不一致');
  }
  const findingIds = new Set(revision.report.findings.map(finding => finding.id));
  const decisions = new Set<string>();
  for (const decision of revision.decisions) {
    if (!findingIds.has(decision.findingId) || decisions.has(decision.findingId)) {
      fail('CORRUPT_STATE', '组级复核记录未对应唯一问题');
    }
    const finding = revision.report.findings.find(item => item.id === decision.findingId);
    if (finding && finding.severity === 'blocking') {
      fail('CORRUPT_STATE', '组级阻断问题不能被人工接受');
    }
    decisions.add(decision.findingId);
  }
  for (const ref of revision.members) {
    const doc = documentIds.get(ref.documentId);
    if (!doc) {
      fail('CORRUPT_STATE', '发布组成员引用了不存在的文案');
    }
    const versions = [...doc.history, doc.revision];
    const memberRevision = versions.find(item => item.version === ref.version);
    if (!memberRevision || memberRevision.report.fingerprint !== ref.reportFingerprint ||
        thisSourceDigest(memberRevision) !== ref.sourceDigest) {
      fail('CORRUPT_STATE', '发布组成员与文案历史版次不一致');
    }
  }
}

function thisSourceDigest(revision: DraftRevision): string {
  return digest({
    sourceLanguage: revision.caption.sourceLanguage,
    sourceText: revision.caption.sourceText,
  });
}

function assertGroup(group: CaptionGroup, documentIds: Map<string, CaptionDocument>): void {
  if (!group || typeof group.id !== 'string' || !Array.isArray(group.history) ||
      !Array.isArray(group.publications) ||
      !['assembling', 'in-review', 'published'].includes(group.status) ||
      !Array.isArray(group.languages) || !group.languages.length) {
    fail('CORRUPT_STATE', '发布组记录结构无效');
  }
  const revisions = [...group.history, group.revision];
  for (const [i, revision] of revisions.entries()) {
    assertGroupRevision(revision, documentIds);
    if (revision.version !== i + 1) {
      fail('CORRUPT_STATE', '发布组版次不连续');
    }
  }
  let previous = 0;
  for (const publication of group.publications) {
    if (publication.groupVersion <= previous || publication.groupId !== group.id ||
        !Array.isArray(publication.entries) ||
        publication.entries.length !== group.revision.members.length) {
      fail('CORRUPT_STATE', '发布组快照结构无效');
    }
    const revision = revisions.find(item => item.version === publication.groupVersion);
    if (!revision || publication.semanticFingerprint !== revision.report.fingerprint ||
        publication.sourceDigest !== revision.sourceDigest) {
      fail('CORRUPT_STATE', '发布组快照与组版次核验不一致');
    }
    const refs = new Map(revision.members.map(ref => [ref.documentId, ref]));
    for (const entry of publication.entries) {
      const ref = refs.get(entry.documentId);
      if (!ref || entry.language !== ref.language
        || entry.documentVersion !== ref.version
        || entry.reportFingerprint !== ref.reportFingerprint) {
        fail('CORRUPT_STATE', '发布组快照成员与组版次不一致');
      }
    }
    previous = publication.groupVersion;
  }
  if (group.status === 'published' && previous !== group.revision.version) {
    fail('CORRUPT_STATE', '发布组当前状态缺少对应快照');
  }
}

function validate(journal: Journal): void {
  if (!journal || !journal.state || journal.state.schemaVersion !== 1 ||
      !Array.isArray(journal.state.documents) || !Array.isArray(journal.events) ||
      !isInteger(journal.state.sequence) || journal.state.sequence !== journal.events.length) {
    fail('CORRUPT_STATE', '持久化版本、序号或记录清单无效');
  }
  const ids = new Set<string>();
  const documentIds = new Map<string, CaptionDocument>();
  for (const doc of journal.state.documents) {
    assertDocument(doc);
    if (ids.has(doc.id)) {
      fail('CORRUPT_STATE', '出现重复文案编号');
    }
    ids.add(doc.id);
    documentIds.set(doc.id, doc);
  }
  const groupIds = new Set<string>();
  const groupedDocuments = new Set<string>();
  for (const group of journal.state.groups ?? []) {
    assertGroup(group, documentIds);
    if (groupIds.has(group.id)) {
      fail('CORRUPT_STATE', '出现重复发布组编号');
    }
    groupIds.add(group.id);
    for (const ref of group.revision.members) {
      if (groupedDocuments.has(ref.documentId)) {
        fail('CORRUPT_STATE', '同一文案同时属于多个发布组');
      }
      groupedDocuments.add(ref.documentId);
    }
  }
  for (let i = 0; i < journal.events.length; i++) {
    const event = journal.events[i];
    const known = event.kind === 'group'
      ? groupIds.has(event.documentId)
      : ids.has(event.documentId);
    if (event.sequence !== i + 1 || !known || !isInteger(event.version)) {
      fail('CORRUPT_STATE', '审计流水不连续或引用未知记录');
    }
  }
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errno(error) === 'ESRCH') {
      return false;
    }
    return true;
  }
}

export class Store {
  readonly path: string;
  private readonly lockPath: string;

  constructor(path: string) {
    this.path = resolve(path);
    this.lockPath = this.path + '.lock';
    mkdirSync(dirname(this.path), { recursive: true });
  }

  private readJournal(): Journal {
    if (!existsSync(this.path)) {
      return empty();
    }
    const value = readJson(this.path) as Envelope;
    if (!value || typeof value.checksum !== 'string' || !value.payload ||
        digest(value.payload) !== value.checksum) {
      fail('CORRUPT_STATE', '状态摘要校验失败，避免继续覆盖');
    }
    validate(value.payload);
    return value.payload;
  }

  private persist(payload: Journal): void {
    validate(payload);
    const envelope: Envelope = {
      payload,
      checksum: digest(payload),
    };
    const temp = this.path + '.' + randomUUID() + '.tmp';
    let fd: number | undefined;
    try {
      fd = openSync(temp, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify(envelope), 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temp, this.path);
      const parent = openSync(dirname(this.path), 'r');
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
      }
      if (existsSync(temp)) {
        unlinkSync(temp);
      }
    }
  }

  private lock(): LockOwner {
    const owner: LockOwner = {
      pid: process.pid,
      token: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    let fd: number;
    try {
      fd = openSync(this.lockPath, 'wx', 0o600);
    } catch (error) {
      if (errno(error) === 'EEXIST') {
        fail('STATE_BUSY', '另一个文案操作正在占用状态文件');
      }
      throw error;
    }
    try {
      writeFileSync(fd, JSON.stringify(owner));
      fsyncSync(fd);
    } catch (error) {
      unlinkSync(this.lockPath);
      throw error;
    } finally {
      closeSync(fd);
    }
    return owner;
  }

  private unlock(owner: LockOwner): void {
    const current = readJson(this.lockPath) as LockOwner;
    if (current.token !== owner.token) {
      fail('LOCK_CHANGED', '状态锁所有者已变化');
    }
    unlinkSync(this.lockPath);
  }

  recoverLock(): boolean {
    // Recovery is an explicit operator action. Normal writers never remove a lock.
    if (!existsSync(this.lockPath)) {
      return false;
    }
    const original = statSync(this.lockPath);
    const owner = readJson(this.lockPath) as LockOwner;
    if (!owner || typeof owner.token !== 'string' || !Number.isSafeInteger(owner.pid)) {
      fail('INVALID_LOCK', '状态锁内容不完整，需要核对原文件');
    }
    if (alive(owner.pid)) {
      fail('STATE_BUSY', '锁所有者进程仍存在');
    }
    const current = statSync(this.lockPath);
    if (current.ino !== original.ino || current.dev !== original.dev) {
      fail('LOCK_CHANGED', '状态锁已变化，请重新核对');
    }
    this.readJournal();
    unlinkSync(this.lockPath);
    return true;
  }

  read(): State {
    return structuredClone(this.readJournal().state);
  }

  audit(documentId?: string): AuditEntry[] {
    const events = this.readJournal().events;
    return structuredClone(documentId ? events.filter(e => e.documentId === documentId) : events);
  }

  transact<T>(operation: (state: State) => Mutation<T>): T {
    const owner = this.lock();
    try {
      const journal = this.readJournal();
      const result = operation(journal.state);
      journal.state.sequence++;
      journal.events.push({
        sequence: journal.state.sequence,
        action: result.action,
        documentId: result.documentId,
        version: result.version,
        time: result.time,
        kind: result.kind ?? 'document',
      });
      this.persist(journal);
      return structuredClone(result.output);
    } finally {
      this.unlock(owner);
    }
  }
}
