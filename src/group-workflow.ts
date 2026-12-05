import {
  type CaptionDocument, type CaptionGroup,
  type DraftRevision, type GroupDecision, type GroupFinding,
  type GroupMemberRef, type GroupPublication, type GroupRevision,
  type GroupSemanticReport, type Language, type State,
  asArray, asId, asLanguage, asRecord, asText, fail, failDetail,
} from './model.js';
import { GroupSemantics, type GroupMemberInput } from './group-semantics.js';
import { Store, type Mutation } from './store.js';

type Clock = () => string;

interface MemberRequest {
  documentId: string;
  language: Language;
}

interface GroupReviewAction {
  version: number;
  fingerprint: string;
  reviewer: string;
  reason: string;
  findingId: string;
}

interface GroupPublishAction {
  version: number;
  fingerprint: string;
  reviewer: string;
}

export interface GroupIssueSummary {
  resolutionRequired: string[];
  accepted: string[];
  ready: boolean;
}

function getGroup(state: State, id: string): CaptionGroup {
  const found = (state.groups ?? []).find(group => group.id === id);
  if (!found) {
    fail('UNKNOWN_GROUP', '未找到发布组 ' + id);
  }
  return found;
}

function checkGroupVersion(group: CaptionGroup, version: number): void {
  if (!Number.isSafeInteger(version) || version !== group.revision.version) {
    fail('STALE_GROUP_VERSION', '发布组已经更新，请重新读取当前组版次');
  }
}

function checkGroupFingerprint(revision: GroupRevision, fingerprint: string): void {
  if (fingerprint !== revision.report.fingerprint) {
    fail('STALE_GROUP_ANALYSIS', '组级语义核验报告已经变化');
  }
}

function validateTimestamp(time: string): string {
  if (!Number.isFinite(Date.parse(time))) {
    fail('INVALID_TIME', '操作时间无效');
  }
  return new Date(time).toISOString();
}

function parseMemberRequests(input: unknown): MemberRequest[] {
  const raw = asRecord(input, '发布组');
  const rows = asArray(raw.members, '发布组成员');
  const members: MemberRequest[] = rows.map(item => {
    const record = asRecord(item, '发布组成员');
    return {
      documentId: asId(record.documentId, '成员文案编号'),
      language: asLanguage(record.language, '成员语言'),
    };
  });
  if (!members.length) {
    fail('INVALID_GROUP', '发布组至少需要一个语言成员');
  }
  const languages = new Set<Language>();
  const documents = new Set<string>();
  for (const member of members) {
    if (languages.has(member.language)) {
      fail('INVALID_GROUP', '发布组内语言不能重复: ' + member.language);
    }
    if (documents.has(member.documentId)) {
      fail('INVALID_GROUP', '发布组内文案编号不能重复: ' + member.documentId);
    }
    languages.add(member.language);
    documents.add(member.documentId);
  }
  return members;
}

export function summarizeGroup(revision: GroupRevision): GroupIssueSummary {
  const accepted: string[] = [];
  const resolutionRequired: string[] = [];
  for (const finding of revision.report.findings) {
    const decision = revision.decisions.find(d => d.findingId === finding.id);
    if (finding.severity === 'blocking' || !decision || decision.disposition !== 'accepted') {
      resolutionRequired.push(finding.id);
    } else {
      accepted.push(finding.id);
    }
  }
  return {
    resolutionRequired,
    accepted,
    ready: resolutionRequired.length === 0,
  };
}

function groupFinding(revision: GroupRevision, id: string): GroupFinding {
  const finding = revision.report.findings.find(item => item.id === id);
  if (!finding) {
    fail('UNKNOWN_GROUP_FINDING', '组级核验报告中不存在该问题');
  }
  return finding;
}

interface LoadedMember {
  ref: GroupMemberRef;
  doc: CaptionDocument;
  revision: DraftRevision;
}

export class GroupWorkflow {
  constructor(
    private readonly store: Store,
    private readonly semantics: GroupSemantics,
    private readonly clock: Clock = () => new Date().toISOString(),
  ) {}

  private now(): string {
    return validateTimestamp(this.clock());
  }

  private loadMembers(state: State, productId: string, requests: MemberRequest[]): LoadedMember[] {
    const loaded: LoadedMember[] = [];
    let sourceLanguage: Language | undefined;
    let sourceDigest: string | undefined;
    for (const request of requests) {
      const doc = state.documents.find(item => item.id === request.documentId);
      if (!doc) {
        fail('UNKNOWN_DOCUMENT', '发布组成员文案不存在: ' + request.documentId);
      }
      if (doc.revision.caption.targetLanguage !== request.language) {
        fail('GROUP_MEMBER_LANGUAGE',
          `成员 ${request.documentId} 的译文语言不是 ${request.language}`);
      }
      if (doc.revision.caption.productId !== productId) {
        fail('GROUP_PRODUCT_MISMATCH', '发布组成员必须属于同一商品');
      }
      const caption = doc.revision.caption;
      if (sourceLanguage === undefined) {
        sourceLanguage = caption.sourceLanguage;
        sourceDigest = this.semantics.sourceDigest(caption);
      } else if (caption.sourceLanguage !== sourceLanguage
        || this.semantics.sourceDigest(caption) !== sourceDigest) {
        fail('GROUP_SOURCE_MISMATCH',
          '发布组成员必须基于同一原文版次: ' + request.documentId);
      }
      loaded.push({
        doc,
        revision: doc.revision,
        ref: {
          documentId: request.documentId,
          language: request.language,
          version: doc.revision.version,
          sourceDigest: sourceDigest!,
          reportFingerprint: doc.revision.report.fingerprint,
        },
      });
    }
    return loaded;
  }

  private buildReport(productId: string, loaded: LoadedMember[]): GroupSemanticReport {
    const input: GroupMemberInput[] = loaded.map(member => ({
      ref: member.ref,
      revision: member.revision,
    }));
    return this.semantics.build(productId, input);
  }

  private groupMutation<T>(output: T, action: string, groupId: string,
                          version: number, time: string): Mutation<T> {
    return { output, action, documentId: groupId, version, time, kind: 'group' };
  }

  create(id: string, input: unknown): CaptionGroup {
    const groupId = asId(id, '发布组编号');
    const requests = parseMemberRequests(input);
    const time = this.now();
    return this.store.transact(state => {
      const groups = state.groups ?? (state.groups = []);
      if (groups.some(group => group.id === groupId)) {
        fail('DUPLICATE_GROUP', '发布组编号已存在');
      }
      const productId = this.productOf(state, requests);
      const referenced = new Set(requests.map(member => member.documentId));
      if (groups.some(group =>
        group.revision.members.some(ref => referenced.has(ref.documentId)))) {
        fail('MEMBER_ALREADY_GROUPED', '成员文案已经属于另一个发布组');
      }
      const loaded = this.loadMembers(state, productId, requests);
      const report = this.buildReport(productId, loaded);
      const revision: GroupRevision = {
        version: 1,
        sourceDigest: report.sourceDigest,
        sourceLanguage: report.sourceLanguage,
        members: report.members,
        report,
        decisions: [],
        createdAt: time,
      };
      const group: CaptionGroup = {
        id: groupId,
        productId,
        languages: loaded.map(member => member.ref.language),
        revision,
        history: [],
        status: 'assembling',
        publications: [],
        updatedAt: time,
      };
      groups.push(group);
      return this.groupMutation(group, 'group-create', groupId, 1, time);
    });
  }

  private productOf(state: State, requests: MemberRequest[]): string {
    const first = state.documents.find(doc => doc.id === requests[0].documentId);
    if (!first) {
      fail('UNKNOWN_DOCUMENT', '发布组成员文案不存在: ' + requests[0].documentId);
    }
    return first.revision.caption.productId;
  }

  get(id: string): CaptionGroup {
    return getGroup(this.store.read(), id);
  }

  list(): CaptionGroup[] {
    return this.store.read().groups ?? [];
  }

  update(id: string, version: number, input: unknown): CaptionGroup {
    const requests = parseMemberRequests(input);
    const time = this.now();
    return this.store.transact(state => {
      const group = getGroup(state, id);
      checkGroupVersion(group, version);
      const languages = new Set(group.languages);
      for (const request of requests) {
        if (!languages.has(request.language)) {
          fail('GROUP_LANGUAGE_CHANGED',
            '发布组的语言集合不能修改，请新建发布组');
        }
      }
      if (requests.length !== group.languages.length) {
        fail('GROUP_LANGUAGE_CHANGED', '发布组的语言集合不能修改');
      }
      const loaded = this.loadMembers(state, group.productId, requests);
      const report = this.buildReport(group.productId, loaded);
      const previous = group.revision;
      const next: GroupRevision = {
        version: previous.version + 1,
        sourceDigest: report.sourceDigest,
        sourceLanguage: report.sourceLanguage,
        members: report.members,
        report,
        decisions: [],
        createdAt: time,
      };
      group.history.push(previous);
      group.revision = next;
      group.status = 'assembling';
      group.updatedAt = time;
      return this.groupMutation(group, 'group-update', id, next.version, time);
    });
  }

  requestReview(id: string, version: number, fingerprint: string): CaptionGroup {
    const time = this.now();
    return this.store.transact(state => {
      const group = getGroup(state, id);
      checkGroupVersion(group, version);
      checkGroupFingerprint(group.revision, fingerprint);
      if (group.status !== 'assembling') {
        fail('INVALID_GROUP_TRANSITION', '只有组版中的发布组可以进入组复核');
      }
      group.status = 'in-review';
      group.updatedAt = time;
      return this.groupMutation(group, 'group-request-review', id, version, time);
    });
  }

  acceptWarning(id: string, action: GroupReviewAction): CaptionGroup {
    const reviewer = asText(action.reviewer, '复核人', 100);
    const reason = asText(action.reason, '复核依据', 1000);
    const time = this.now();
    return this.store.transact(state => {
      const group = getGroup(state, id);
      checkGroupVersion(group, action.version);
      checkGroupFingerprint(group.revision, action.fingerprint);
      if (group.status !== 'in-review') {
        fail('INVALID_GROUP_TRANSITION', '当前发布组未进入组复核状态');
      }
      const finding = groupFinding(group.revision, action.findingId);
      if (finding.severity === 'blocking') {
        fail('BLOCKING_GROUP_FINDING', '组级阻断问题必须修正文案后重新核验');
      }
      if (group.revision.decisions.some(item => item.findingId === finding.id)) {
        fail('DUPLICATE_GROUP_DECISION', '此组级问题已经复核');
      }
      const decision: GroupDecision = {
        findingId: finding.id,
        disposition: 'accepted',
        reviewer,
        reason,
        at: time,
      };
      group.revision.decisions.push(decision);
      group.updatedAt = time;
      return this.groupMutation(group, 'group-accept-warning', id, action.version, time);
    });
  }

  publish(id: string, action: GroupPublishAction): GroupPublication {
    const reviewer = asText(action.reviewer, '发布复核人', 100);
    const time = this.now();
    return this.store.transact(state => {
      const group = getGroup(state, id);
      checkGroupVersion(group, action.version);
      checkGroupFingerprint(group.revision, action.fingerprint);
      if (group.status !== 'in-review') {
        fail('INVALID_GROUP_TRANSITION', '只有组复核中的发布组可以整组发布');
      }
      const drift: {
        language: Language;
        documentId: string;
        reasons: string[];
        recheckScope: string[];
      }[] = [];
      const currentGlossaryVersion = this.semantics.glossaryVersion();
      const loaded: LoadedMember[] = [];
      for (const ref of group.revision.members) {
        const doc = state.documents.find(item => item.id === ref.documentId);
        if (!doc) {
          fail('UNKNOWN_DOCUMENT', '发布组成员文案不存在: ' + ref.documentId);
        }
        const reasons: string[] = [];
        const scope = new Set<string>();
        if (doc.revision.version !== ref.version) {
          reasons.push('文案已修订到新版次');
          scope.add('全部承诺');
        }
        if (doc.revision.version === ref.version
          && doc.revision.report.fingerprint !== ref.reportFingerprint) {
          reasons.push('词表或商品约束已变更');
          for (const finding of doc.revision.report.findings) {
            scope.add(finding.code);
          }
        }
        if (doc.revision.report.glossaryVersion !== currentGlossaryVersion) {
          if (!reasons.includes('词表或商品约束已变更')) {
            reasons.push('词表或商品约束已变更');
          }
          scope.add('术语承诺');
        }
        if (this.semantics.sourceDigest(doc.revision.caption) !== ref.sourceDigest) {
          reasons.push('原文版次已变化');
          scope.add('全部承诺');
        }
        if (doc.status === 'editing') {
          reasons.push('文案仍在编辑，尚未完成单语言复核');
          scope.add('全部承诺');
        }
        if (reasons.length) {
          drift.push({
            language: ref.language,
            documentId: ref.documentId,
            reasons,
            recheckScope: [...scope],
          });
          continue;
        }
        loaded.push({ doc, revision: doc.revision, ref });
      }
      if (drift.length) {
        failDetail('GROUP_PUBLISH_DRIFT',
          '提交整组时词表、原文或文案发生变更，需要按涉及语言重新复核',
          { groupVersion: group.revision.version, affectedLanguages: drift });
      }
      const summary = summarizeGroup(group.revision);
      if (!summary.ready) {
        fail('UNRESOLVED_GROUP_FINDINGS', '仍有未解决或未接受的组级核验问题: '
          + summary.resolutionRequired.join(', '));
      }
      const entries = group.revision.members.map(ref => {
        const member = loaded.find(item => item.ref.documentId === ref.documentId)!;
        return {
          documentId: ref.documentId,
          language: ref.language,
          documentVersion: ref.version,
          reportFingerprint: ref.reportFingerprint,
          text: member.revision.caption.targetText,
        };
      });
      const publication: GroupPublication = {
        groupId: id,
        groupVersion: group.revision.version,
        productId: group.productId,
        sourceDigest: group.revision.sourceDigest,
        semanticFingerprint: group.revision.report.fingerprint,
        entries,
        publishedAt: time,
        reviewer,
      };
      group.publications.push(publication);
      group.status = 'published';
      group.updatedAt = time;
      for (const member of loaded) {
        const { doc, revision } = member;
        const already = doc.publications.some(published =>
          published.version === revision.version
          && published.reportFingerprint === revision.report.fingerprint);
        if (!already) {
          doc.publications.push({
            documentId: doc.id,
            version: revision.version,
            productId: revision.caption.productId,
            language: revision.caption.targetLanguage,
            text: revision.caption.targetText,
            reportFingerprint: revision.report.fingerprint,
            publishedAt: time,
            reviewer,
          });
        }
        doc.status = 'published';
        doc.updatedAt = time;
      }
      return this.groupMutation(publication, 'group-publish', id,
        group.revision.version, time);
    });
  }

  published(id: string, version?: number): GroupPublication {
    const group = this.get(id);
    const result = version === undefined
      ? group.publications.at(-1)
      : group.publications.find(published => published.groupVersion === version);
    if (!result) {
      fail('GROUP_NOT_PUBLISHED', '所请求的发布组版次尚未发布');
    }
    return result;
  }
}
