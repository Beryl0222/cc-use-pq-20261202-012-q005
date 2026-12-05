import {
  type CatalogEntry, type Caption, type DraftRevision, type Glossary,
  type GroupFinding, type GroupIssueCode, type GroupMemberRef,
  type GroupSemanticReport, type Language, type Mention, type Quantity,
  type Span, compareSpans, fail, flatUnique, spanOf,
} from './model.js';
import { compareQuantities } from './quantities.js';
import { digest } from './signature.js';

export interface GroupMemberInput {
  ref: GroupMemberRef;
  revision: DraftRevision;
}

function spansOf(items: { start: number; end: number }[]): Span[] {
  return items.map(spanOf).sort(compareSpans);
}

function mentionCounts(mentions: Mention[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const mention of mentions) {
    counts.set(mention.concept, (counts.get(mention.concept) ?? 0) + 1);
  }
  return counts;
}

export class GroupSemantics {
  private readonly catalog: Map<string, CatalogEntry>;
  private readonly requiredByConcept: Set<string>;
  private readonly label: Map<string, string>;

  constructor(
    private readonly glossary: Glossary,
    catalog: CatalogEntry[],
  ) {
    this.catalog = new Map(catalog.map(entry => [entry.id, entry]));
    this.requiredByConcept = new Set([
      ...glossary.concepts.filter(concept => concept.required).map(concept => concept.id),
    ]);
    this.label = new Map(glossary.concepts.map(concept => [concept.id, concept.label]));
  }

  sourceDigest(caption: Pick<Caption, 'sourceLanguage' | 'sourceText'>): string {
    return digest({
      sourceLanguage: caption.sourceLanguage,
      sourceText: caption.sourceText,
    });
  }

  glossaryVersion(): string {
    return this.glossary.version;
  }

  private add(
    bucket: Map<string, GroupFinding>,
    input: {
      code: GroupIssueCode;
      severity: GroupFinding['severity'];
      message: string;
      language: Language;
      source?: Span[];
      evidence?: Span[];
      related?: string[];
    },
  ): void {
    const source = (input.source ?? []).map(spanOf).sort(compareSpans);
    const evidence = (input.evidence ?? []).map(spanOf).sort(compareSpans);
    const related = flatUnique(input.related ?? []).sort();
    const id = digest({
      code: input.code,
      language: input.language,
      source,
      evidence,
      related,
    }).slice(0, 24);
    bucket.set(id, {
      id,
      code: input.code,
      severity: input.severity,
      message: input.message,
      language: input.language,
      source,
      evidence,
      related,
    });
  }

  private checkConcepts(
    findings: Map<string, GroupFinding>,
    language: Language,
    sourceMentions: Mention[],
    targetMentions: Mention[],
    product: CatalogEntry,
  ): void {
    const source = mentionCounts(sourceMentions);
    const target = mentionCounts(targetMentions);
    const concepts = new Set([...source.keys(), ...target.keys()]);
    const required = new Set([
      ...this.requiredByConcept,
      ...product.requiredConcepts,
    ]);
    for (const concept of concepts) {
      const sourceCount = source.get(concept) ?? 0;
      const targetCount = target.get(concept) ?? 0;
      const name = this.label.get(concept) ?? concept;
      if (targetCount < sourceCount) {
        const blocking = required.has(concept);
        this.add(findings, {
          code: 'group-missing-commitment',
          severity: blocking ? 'blocking' : 'warning',
          message: `${language} 译文遗失原文承诺“${name}”（原文 ${sourceCount} 处，译文 ${targetCount} 处）`,
          language,
          source: spansOf(sourceMentions.filter(m => m.concept === concept)),
          related: [concept],
        });
      } else if (targetCount > sourceCount || !product.allowedConcepts.includes(concept)) {
        this.add(findings, {
          code: 'group-extra-commitment',
          severity: 'blocking',
          message: `${language} 译文出现原文没有的额外承诺“${name}”（原文 ${sourceCount} 处，译文 ${targetCount} 处）`,
          language,
          evidence: spansOf(targetMentions.filter(m => m.concept === concept)),
          related: [concept],
        });
      }
    }
  }

  private checkQuantities(
    findings: Map<string, GroupFinding>,
    language: Language,
    sourceQuantities: Quantity[],
    targetQuantities: Quantity[],
  ): void {
    const comparison = compareQuantities(sourceQuantities, targetQuantities);
    for (const [left, right] of comparison.changed) {
      this.add(findings, {
        code: 'group-quantity-conflict',
        severity: 'blocking',
        message: `${language} 译文数量“${right.text}”与原文“${left.text}”规范值不一致`,
        language,
        source: [left],
        evidence: [right],
        related: [left.kind],
      });
    }
    for (const left of comparison.missing) {
      this.add(findings, {
        code: 'group-quantity-missing',
        severity: 'blocking',
        message: `${language} 译文缺少数量承诺“${left.text}”`,
        language,
        source: [left],
        related: [left.kind],
      });
    }
    for (const right of comparison.unexpected) {
      this.add(findings, {
        code: 'group-quantity-extra',
        severity: 'blocking',
        message: `${language} 译文新增数量承诺“${right.text}”`,
        language,
        evidence: [right],
        related: [right.kind],
      });
    }
  }

  build(productId: string, members: GroupMemberInput[]): GroupSemanticReport {
    const product = this.catalog.get(productId);
    if (!product) {
      fail('UNKNOWN_PRODUCT', '商品未登记: ' + productId);
    }
    if (!members.length) {
      fail('INVALID_GROUP', '发布组至少需要一个语言成员');
    }
    const first = members[0].revision;
    const sourceLanguage = first.caption.sourceLanguage;
    const sourceDigest = this.sourceDigest(first.caption);
    const glossaryVersion = this.glossary.version;
    const findings = new Map<string, GroupFinding>();

    // 原文侧歧义只登记一次：所有成员共享同一份原文版次。
    for (const ambiguity of first.report.source.ambiguities) {
      this.add(findings, {
        code: 'group-ambiguous-term',
        severity: 'blocking',
        message: `原文表达“${ambiguity.text}”对应多个术语，组内核验无法确定语义`,
        language: sourceLanguage,
        source: [ambiguity],
        related: ambiguity.concepts,
      });
    }

    for (const { ref, revision } of members) {
      if (this.sourceDigest(revision.caption) !== sourceDigest ||
          revision.caption.sourceLanguage !== sourceLanguage) {
        fail('GROUP_SOURCE_MISMATCH',
          '发布组成员必须基于同一原文版次: ' + ref.documentId);
      }
      const report = revision.report;
      for (const ambiguity of report.target.ambiguities) {
        this.add(findings, {
          code: 'group-ambiguous-term',
          severity: 'blocking',
          message: `${ref.language} 译文表达“${ambiguity.text}”对应多个术语，需要确定实际含义`,
          language: ref.language,
          evidence: [ambiguity],
          related: ambiguity.concepts,
        });
      }
      this.checkConcepts(findings, ref.language,
        report.source.mentions, report.target.mentions, product);
      this.checkQuantities(findings, ref.language,
        report.source.quantities, report.target.quantities);
    }

    const orderedFindings = [...findings.values()].sort((a, b) =>
      Number(b.severity === 'blocking') - Number(a.severity === 'blocking')
      || a.language.localeCompare(b.language)
      || (a.source[0]?.start ?? a.evidence[0]?.start ?? Infinity)
        - (b.source[0]?.start ?? b.evidence[0]?.start ?? Infinity)
      || a.id.localeCompare(b.id));
    const refs = members.map(member => member.ref);
    const fingerprint = digest({
      sourceDigest,
      sourceLanguage,
      glossaryVersion,
      members: refs,
      findings: orderedFindings,
    });
    return {
      fingerprint,
      sourceDigest,
      sourceLanguage,
      glossaryVersion,
      members: refs,
      findings: orderedFindings,
    };
  }
}
