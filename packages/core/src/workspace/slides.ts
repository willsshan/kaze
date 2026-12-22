import PowerPoint from 'pptxgenjs';
import type { Slide } from './office.ts';

// 原生文本框和几何图形，宽屏 16:9，所有文字均可在 PowerPoint 里继续编辑。
export async function makeSlides(title: string, slides: Slide[]) {
  const PptxGenJS = 'default' in PowerPoint ? PowerPoint.default : PowerPoint;
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.title = title;
  deck.author = 'Kaze';
  deck.theme = { headFontFace: 'Microsoft YaHei', bodyFontFace: 'Microsoft YaHei' };
  slides.forEach(({ title: heading, points }, index) => {
    const page = deck.addSlide();
    const cover = index === 0;
    const ink = cover ? 'FFFFFF' : '142E40';
    const accent = cover ? '67E5CC' : '007968';
    page.background = { color: cover ? '142E40' : 'F6F9FA' };
    const rect = (x: number, y: number, w: number, h: number, color: string) =>
      page.addShape(deck.ShapeType.rect, { x, y, w, h, line: { transparency: 100 }, fill: { color } });
    const text = (s: string, x: number, y: number, w: number, h: number, size: number, color: string, bold = false) =>
      page.addText(s, { x, y, w, h, fontSize: size, color, bold, margin: 0, valign: 'middle', fit: 'shrink', breakLine: false, lang: 'zh-CN' });
    rect(.76, .56, .86, .08, accent);
    text(String(index + 1).padStart(2, '0') + ' / ' + String(slides.length).padStart(2, '0'), 11.55, .33, 1.3, .48, 14, accent, true);
    const hero = cover && points.length <= 2;
    const y = hero ? 1.7 : .82;
    text(heading, .76, y, 11.8, hero ? 1.8 : 1.04, heading.length > 26 ? 25 : hero ? 37 : 31, ink, true);
    const step = Math.min(1.18, 5.1 / Math.max(1, points.length));
    points.forEach((point, j) => {
      const top = (hero ? 3.72 : 2.02) + j * step;
      rect(.78, top + step * .42, .115, .115, accent);
      text(point, 1.1, top, 11.4, step * .95, point.length > 40 || points.length > 5 ? 16 : 21, ink);
    });
  });
  return await deck.write({ outputType: 'nodebuffer', compression: true }) as Uint8Array;
}
