import { describe, expect, it } from 'vitest';
import {
  buildNotesSummaryPrompt,
  buildPaperActionPrompt,
  cleanSelectedPdfText,
  convertPdfJsAnnotationsToNative,
  countSearchMatches,
  exportAnnotationsMarkdown,
  extractPdfReferencePaths,
  extractTurnPaperRef,
  joinPdfTextForSearch,
  nearestZoteroColor,
  isMissingPaperPlaceholder,
  paperTitleContainedIn,
  paperTitleExactMatch,
  paperTitleMatches,
  pickByPaperTitle,
  parsePageCitation,
  parsePaperReadingMessageHeader,
  stripLegacyPaperCitationRule,
  stripPdfReferenceLines,
  type PaperDocumentRecord
} from './paper-utils';

describe('joinPdfTextForSearch', () => {
  it('joins and collapses whitespace so cross-span phrases share one index with the page highlighter', () => {
    expect(joinPdfTextForSearch(['Hello', 'world'])).toBe('hello world');
    expect(joinPdfTextForSearch(['Map', 'Reduce', 'is'])).toBe('map reduce is');
    expect(countSearchMatches(joinPdfTextForSearch(['foo', 'bar', 'foo']), 'foo')).toBe(2);
  });

  it('keeps haystack and charMap aligned when toLowerCase expands to multiple code units', () => {
    // 与 PdfPageCanvas 逐字符索引一致：İ.toLowerCase() 可能产生两个 unit
    const parts: string[] = [];
    const charMap: number[] = [];
    const source = ['İ', 'A'];
    source.forEach((ch, offset) => {
      const lowered = ch.toLowerCase();
      for (let j = 0; j < lowered.length; j++) {
        parts.push(lowered[j]!);
        charMap.push(offset);
      }
    });
    expect(parts.join('').length).toBe(charMap.length);
    expect(parts.join('').includes('a')).toBe(true);
    expect('İ'.toLowerCase().length).toBeGreaterThanOrEqual(1);
  });
});

describe('paper-utils', () => {
  it('cleans hyphenated line breaks and preserves paragraphs in academic PDF selections', () => {
    const raw = 'MapReduce is a program-\nming model for dis-\ntributed clusters.\n\nSecond para-\ngraph here.';
    expect(cleanSelectedPdfText(raw)).toBe('MapReduce is a programming model for distributed clusters.\n\nSecond paragraph here.');
  });

  it('builds structured prompts with paperId and page number without exposing absolute file paths', () => {
    const translate = buildPaperActionPrompt({
      action: 'translate',
      title: 'MapReduce (2004)',
      paperId: 'abcdef1234567890abcdef12',
      filePath: 'C:\\Users\\Alice\\secret\\mapreduce.pdf',
      page: 3,
      quote: 'Users specify a map function.'
    });
    expect(translate).toContain('[阅读模式] 文档：MapReduce (2004)（第 3 页） [paper:abcdef1234567890abcdef12]');
    expect(translate).not.toContain('C:\\Users\\Alice');
    expect(translate).toContain('> Users specify a map function.');
    expect(translate).toContain('翻译');

    const explain = buildPaperActionPrompt({
      action: 'explain',
      title: 'MapReduce (2004)',
      paperId: 'abcdef1234567890abcdef12',
      page: 5,
      quote: 'Fault tolerance is achieved by re-execution.'
    });
    expect(explain).toContain('第 5 页');
    expect(explain).toContain('翻译');
    expect(explain).toContain('解释');

    const parsed = parsePaperReadingMessageHeader(explain);
    expect(parsed).toMatchObject({
      title: 'MapReduce (2004)',
      page: 5,
      paperId: 'abcdef1234567890abcdef12',
      anchorText: 'Fault tolerance is achieved by re-execution.'
    });
    expect(parsed?.body).toContain('> Fault tolerance is achieved by re-execution.');
    expect(parsed?.body).not.toContain('[阅读模式]');

    const askCustom = buildPaperActionPrompt({
      action: 'ask',
      title: 'MapReduce (2004)',
      paperId: 'abcdef1234567890abcdef12',
      page: 5,
      quote: 'Fault tolerance is achieved by re-execution.',
      customQuestion: '和 Spark 的血统容错有何区别？'
    });
    expect(askCustom).toContain('和 Spark 的血统容错有何区别？');
    expect(askCustom).not.toContain('引用规范：');

    const stripped = stripLegacyPaperCitationRule(
      '请解释这一段\n（引用规范：禁止在句子中间或括号内穿插页码引用；整条回答不超过 3–5 处。）'
    );
    expect(stripped.text).toBe('请解释这一段');
    expect(stripped.citationRule).toContain('引用规范：');

    const legacy = parsePaperReadingMessageHeader(
      '[阅读模式] 文档：Attention Is All You Need（第 3 页）\n文件：C:\\Users\\Admin\\a.pdf\n\n> quoted\n\n解释一下'
    );
    expect(legacy).toMatchObject({
      title: 'Attention Is All You Need',
      page: 3,
      legacyPath: 'C:\\Users\\Admin\\a.pdf'
    });
    expect(legacy?.body).toBe('> quoted\n\n解释一下');
  });

  it('extracts and strips uploaded PDF reference lines cleanly', () => {
    const msg = '[文件] /home/user/.agentdock/uploads/ses-1/mapreduce.pdf\n\n帮我总结这篇论文';
    const pdfs = extractPdfReferencePaths(msg);
    expect(pdfs).toEqual([
      { path: '/home/user/.agentdock/uploads/ses-1/mapreduce.pdf', label: 'mapreduce.pdf' }
    ]);
    expect(stripPdfReferenceLines(msg)).toBe('帮我总结这篇论文');
  });

  it('parses Chinese and English page citations', () => {
    expect(parsePageCitation('第 3 页')).toBe(3);
    expect(parsePageCitation('第12页')).toBe(12);
    expect(parsePageCitation('Page 7')).toBe(7);
    expect(parsePageCitation('P.4')).toBe(4);
    expect(parsePageCitation('hello')).toBeUndefined();
  });

  it('extracts turn paper references and matches cross-paper citation titles', () => {
    const fromHeader = extractTurnPaperRef('[阅读模式] 文档：Attention Is All You Need（第 3 页） [paper:bdfaa68d8984f0dc02beaca5]\n\n> Scaled Dot-Product');
    expect(fromHeader).toEqual({
      paperId: 'bdfaa68d8984f0dc02beaca5',
      paperTitle: 'Attention Is All You Need'
    });

    const fromExpanded = extractTurnPaperRef('[文件] C:\\Users\\Admin\\.agentdock\\paper-reading\\files\\bdfaa68d8984f0dc02beaca5.pdf\n\n帮我总结');
    expect(fromExpanded).toMatchObject({
      paperId: 'bdfaa68d8984f0dc02beaca5',
      paperPath: 'C:\\Users\\Admin\\.agentdock\\paper-reading\\files\\bdfaa68d8984f0dc02beaca5.pdf'
    });

    const fromUpload = extractTurnPaperRef('[文件] /tmp/mapreduce.pdf\n\n看看第 4 页');
    expect(fromUpload).toEqual({
      paperPath: '/tmp/mapreduce.pdf',
      paperTitle: 'mapreduce'
    });

    expect(paperTitleMatches('Attention', 'Attention Is All You Need')).toBe(true);
    expect(paperTitleMatches('MapReduce.pdf', 'MapReduce')).toBe(true);
    expect(paperTitleMatches('MapReduce', 'Attention Is All You Need')).toBe(false);
    expect(paperTitleExactMatch('MapReduce', 'MapReduce')).toBe(true);
    expect(paperTitleExactMatch('MapReduce', 'MapReduce Revisited')).toBe(false);
    expect(paperTitleContainedIn('Attention', 'Attention Is All You Need')).toBe(true);
    expect(paperTitleContainedIn('MapReduce Revisited', 'MapReduce')).toBe(false);

    const papers = [
      { id: 'short', title: 'MapReduce' },
      { id: 'long', title: 'MapReduce Revisited' }
    ];
    expect(pickByPaperTitle('MapReduce Revisited', papers, item => [item.title])?.id).toBe('long');
    expect(pickByPaperTitle('MapReduce', papers, item => [item.title])?.id).toBe('short');
    // 短引文同时被两篇长标题包含时不盲选
    expect(pickByPaperTitle('Map', [
      { id: 'a', title: 'MapReduce' },
      { id: 'b', title: 'MapReduce Revisited' }
    ], item => [item.title])).toBeUndefined();
    expect(pickByPaperTitle('Attention', [
      { id: 'a', title: 'Attention Is All You Need' }
    ], item => [item.title])?.id).toBe('a');
    // 同一 paperId 的两条路径在包含匹配时视为一个候选
    expect(pickByPaperTitle(
      'Map',
      [
        { id: 'dup', title: 'MapReduce', paperId: 'same' },
        { id: 'dup2', title: 'MapReduce', paperId: 'same', path: '/other/MapReduce.pdf' }
      ],
      item => [item.title],
      item => item.paperId
    )?.id).toBe('dup');
    expect(isMissingPaperPlaceholder('missing:MapReduce')).toBe(true);
    expect(isMissingPaperPlaceholder('abcdef1234567890')).toBe(false);
  });

  it('exports Zotero-style annotations grouped by page to Markdown and builds summary prompt', () => {
    const paper: PaperDocumentRecord = {
      paperId: 'abc1234567890123',
      title: 'Attention Is All You Need',
      fileName: 'attention.pdf',
      size: 1024,
      pageCount: 15,
      lastPath: '/ws/attention.pdf',
      readingState: { lastPage: 4, updatedAt: '2026-12-05T00:00:00Z' },
      annotations: [
        {
          id: 'a2',
          kind: 'highlight',
          color: 'blue',
          page: 3,
          quote: 'Multi-Head Attention',
          comment: 'Allows joint attention to different subspaces',
          tags: ['architecture'],
          rects: [{ x: 0.1, y: 0.4, w: 0.3, h: 0.03 }],
          createdAt: '2026-12-05T00:01:00Z',
          updatedAt: '2026-12-05T00:01:00Z'
        },
        {
          id: 'a1',
          kind: 'highlight',
          color: 'yellow',
          page: 1,
          quote: 'The dominant sequence transduction models',
          comment: '',
          tags: [],
          rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.03 }],
          createdAt: '2026-12-05T00:00:00Z',
          updatedAt: '2026-12-05T00:00:00Z'
        }
      ],
      createdAt: '2026-12-05T00:00:00Z',
      updatedAt: '2026-12-05T00:01:00Z'
    };

    const md = exportAnnotationsMarkdown(paper);
    expect(md).toContain('# Attention Is All You Need');
    expect(md.indexOf('## Page 1')).toBeLessThan(md.indexOf('## Page 3'));
    expect(md).toContain('> Multi-Head Attention');
    expect(md).toContain('#architecture');

    const prompt = buildNotesSummaryPrompt(paper);
    expect(prompt).toContain('2 条高亮内容');
    expect(prompt).toContain('[paper:abc1234567890123]');
    expect(prompt).not.toContain('/ws/attention.pdf');
  });

  it('maps native PDF RGB colors and pdf.js annotations into normalized Zotero overlays', () => {
    expect(nearestZoteroColor([255, 212, 0])).toBe('yellow');
    expect(nearestZoteroColor([95, 178, 54])).toBe('green');
    expect(nearestZoteroColor([46, 168, 229])).toBe('blue');
    expect(nearestZoteroColor([255, 102, 102])).toBe('pink');
    expect(nearestZoteroColor([162, 138, 229])).toBe('purple');

    const viewport = {
      width: 600,
      height: 800,
      convertToViewportRectangle: (r: number[]) => [r[0]!, 800 - r[3]!, r[2]!, 800 - r[1]!]
    };
    const native = convertPdfJsAnnotationsToNative(
      [
        {
          id: 'zot-1',
          subtype: 'Highlight',
          color: new Uint8ClampedArray([95, 178, 54]),
          quadPoints: new Float32Array([60, 640, 360, 640, 60, 600, 360, 600]),
          contentsObj: { str: 'From Zotero' },
          titleObj: { str: 'Zotero' }
        },
        {
          id: 'link-ignore',
          subtype: 'Link',
          rect: [0, 0, 100, 20]
        }
      ],
      2,
      viewport
    );
    expect(native).toHaveLength(1);
    expect(native[0]).toMatchObject({
      id: 'zot-1',
      kind: 'highlight',
      color: 'green',
      page: 2,
      comment: 'From Zotero',
      author: 'Zotero',
      native: true,
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.05 }]
    });
  });
});
