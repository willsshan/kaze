import { describe, expect, it } from 'vitest';
import { composerFiles } from '../src/renderer/src/composer.tsx';

describe('聊天输入框接收文件', () => {
  const doc = new File(['abc'], '研发 计划.txt', { type: 'text/plain' });
  const pdf = new File([], '附件.pdf', { type: 'application/pdf' });
  const image = new File([], '照片.png', { type: 'image/png' });
  const preview = new File([], 'image.png', { type: 'image/png' });
  const pathOf = (file: File) => file === preview ? '' : '/资料/' + file.name;

  it('复制多个本地文件时忽略剪贴板附带的文件名文本，图片仍按图片处理', () => {
    expect(composerFiles([doc, image, pdf], pathOf, doc.name)).toEqual({
      paths: ['/资料/研发 计划.txt', '/资料/附件.pdf'], images: [image], missing: false,
    });
    expect(composerFiles([image], pathOf, image.name)?.images).toEqual([image]);
  });

  it('普通文本、复制的路径和表格文本都交给原生粘贴，截图可以单独粘贴', () => {
    expect(composerFiles([], pathOf, '/资料/附件.pdf')).toBeNull();
    expect(composerFiles([preview], pathOf, 'a\tb\nc\td')).toBeNull();
    expect(composerFiles([preview], pathOf, '')?.images).toEqual([preview]);
  });

  it('拖放时保留可用的文件并标记没有本地路径的附件', () => {
    expect(composerFiles([doc, pdf, preview], (file) => file === pdf ? '' : pathOf(file))).toEqual({
      paths: ['/资料/研发 计划.txt'], images: [preview], missing: true,
    });
  });
});
