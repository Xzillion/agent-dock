import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, degrees } from 'pdf-lib';
import { displayRectToPdfBox, exportAnnotatedPdf } from './pdf-export.js';
import type { PaperAnnotation } from './types.js';

const SAMPLE_RECT = { x: 0.1, y: 0.2, w: 0.5, h: 0.04 };

describe('displayRectToPdfBox', () => {
  it('offsets all corners by a non-zero CropBox origin', () => {
    const mapped = displayRectToPdfBox(SAMPLE_RECT, 612, 792, 40, 60, 0)!;
    const expected = [
      40 + 0.1 * 612, 60 + (1 - 0.2) * 792,
      40 + 0.6 * 612, 60 + (1 - 0.2) * 792,
      40 + 0.1 * 612, 60 + (1 - 0.24) * 792,
      40 + 0.6 * 612, 60 + (1 - 0.24) * 792
    ];
    expect(mapped.quads).toHaveLength(8);
    for (let i = 0; i < 8; i++) {
      expect(mapped.quads[i]).toBeCloseTo(expected[i]!, 5);
    }
  });

  it('uses fixed expected coordinates for 0°/90°/180°/270°', () => {
    const cases: Array<{ rot: number; quads: number[] }> = [
      {
        rot: 0,
        // TL TR BL BR in PDF space (origin bottom-left)
        quads: [
          0.1 * 612, (1 - 0.2) * 792,
          0.6 * 612, (1 - 0.2) * 792,
          0.1 * 612, (1 - 0.24) * 792,
          0.6 * 612, (1 - 0.24) * 792
        ]
      },
      {
        rot: 90,
        quads: [
          0.2 * 612, 0.1 * 792,
          0.2 * 612, 0.6 * 792,
          0.24 * 612, 0.1 * 792,
          0.24 * 612, 0.6 * 792
        ]
      },
      {
        rot: 180,
        quads: [
          (1 - 0.1) * 612, 0.2 * 792,
          (1 - 0.6) * 612, 0.2 * 792,
          (1 - 0.1) * 612, 0.24 * 792,
          (1 - 0.6) * 612, 0.24 * 792
        ]
      },
      {
        rot: 270,
        quads: [
          (1 - 0.2) * 612, (1 - 0.1) * 792,
          (1 - 0.2) * 612, (1 - 0.6) * 792,
          (1 - 0.24) * 612, (1 - 0.1) * 792,
          (1 - 0.24) * 612, (1 - 0.6) * 792
        ]
      }
    ];

    for (const { rot, quads: expected } of cases) {
      const mapped = displayRectToPdfBox(SAMPLE_RECT, 612, 792, 0, 0, rot)!;
      expect(mapped.quads).toHaveLength(8);
      for (let i = 0; i < 8; i++) {
        expect(mapped.quads[i]).toBeCloseTo(expected[i]!, 5);
      }
      expect(mapped.minX).toBeLessThan(mapped.maxX);
      expect(mapped.minY).toBeLessThan(mapped.maxY);
      expect(mapped.minX).toBeGreaterThanOrEqual(0);
      expect(mapped.minY).toBeGreaterThanOrEqual(0);
      expect(mapped.maxX).toBeLessThanOrEqual(612);
      expect(mapped.maxY).toBeLessThanOrEqual(792);
    }
  });
});

describe('exportAnnotatedPdf rotation', () => {
  async function exportQuads(rotation: 0 | 90 | 180 | 270): Promise<number[]> {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    if (rotation !== 0) page.setRotation(degrees(rotation));
    const bytes = await doc.save();
    const ann: PaperAnnotation = {
      id: `ann_rot${rotation}`,
      kind: 'highlight',
      color: 'yellow',
      page: 1,
      quote: 'rotated',
      comment: '',
      tags: [],
      rects: [SAMPLE_RECT],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    };
    const out = await exportAnnotatedPdf(bytes, [ann]);
    const reloaded = await PDFDocument.load(out);
    const annots = reloaded.getPages()[0]!.node.lookup(PDFName.of('Annots'), PDFArray);
    expect(annots.size()).toBe(1);
    const a0 = reloaded.context.lookup(annots.get(0), PDFDict);
    const quads = a0.lookup(PDFName.of('QuadPoints'), PDFArray);
    expect(quads.size()).toBe(8);
    return Array.from({ length: 8 }, (_, i) => Number(quads.get(i)));
  }

  it('writes all eight QuadPoints for 0°/90°/180°/270° without using the helper as oracle', async () => {
    const expectedByRot: Record<number, number[]> = {
      0: [
        0.1 * 612, (1 - 0.2) * 792,
        0.6 * 612, (1 - 0.2) * 792,
        0.1 * 612, (1 - 0.24) * 792,
        0.6 * 612, (1 - 0.24) * 792
      ],
      90: [
        0.2 * 612, 0.1 * 792,
        0.2 * 612, 0.6 * 792,
        0.24 * 612, 0.1 * 792,
        0.24 * 612, 0.6 * 792
      ],
      180: [
        (1 - 0.1) * 612, 0.2 * 792,
        (1 - 0.6) * 612, 0.2 * 792,
        (1 - 0.1) * 612, 0.24 * 792,
        (1 - 0.6) * 612, 0.24 * 792
      ],
      270: [
        (1 - 0.2) * 612, (1 - 0.1) * 792,
        (1 - 0.2) * 612, (1 - 0.6) * 792,
        (1 - 0.24) * 612, (1 - 0.1) * 792,
        (1 - 0.24) * 612, (1 - 0.6) * 792
      ]
    };

    for (const rot of [0, 90, 180, 270] as const) {
      const quads = await exportQuads(rot);
      const expected = expectedByRot[rot]!;
      for (let i = 0; i < 8; i++) {
        expect(quads[i]).toBeCloseTo(expected[i]!, 1);
      }
    }
  });
});
